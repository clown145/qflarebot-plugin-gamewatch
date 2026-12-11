import type { PluginContext } from '@qqbot/sdk'
import {
  applySteamSubUpdates,
  getSteamGameCache,
  getSteamGamesCacheBatch,
  listActiveSteamSubs,
  upsertSteamGames,
  type SteamSubBatchUpdate,
} from './store.js'
import {
  clampInt,
  countryCurrency,
  createAbortError,
  DEFAULT_CONFIG,
  fetchWithTimeout,
  formatDateUtc8,
  formatPriceCents,
  makeSteamCacheKey,
  MAX_PUSH_FAILURES,
  MAX_STEAM_POLL_GAMES,
  steamStoreUrl,
  SubrequestBudget,
  throwIfAborted,
  type Config,
  type HistLowStatus,
  type SteamCountry,
  type SteamGameRecord,
  type SteamPriceCardData,
  type SteamSearchHit,
  type SteamSubscription,
} from './types.js'

const STEAM_STORE_SEARCH_URL = 'https://store.steampowered.com/api/storesearch/'
const STEAM_APP_DETAILS_URL = 'https://store.steampowered.com/api/appdetails'
const ITAD_LOOKUP_URL = 'https://api.isthereanydeal.com/lookup/id/shop/61/v1'
const ITAD_STORELOW_URL = 'https://api.isthereanydeal.com/games/storelow/v2'
const STEAM_SHOP_ID = 61

interface RawStoreSearchItem {
  id?: unknown
  name?: unknown
  price?: {
    currency?: unknown
    initial?: unknown
    final?: unknown
  } | null
}

interface RawPriceOverview {
  currency?: unknown
  initial?: unknown
  final?: unknown
  discount_percent?: unknown
}

interface RawAppDetailsEntry {
  success?: unknown
  data?:
    | {
        name?: unknown
        is_free?: unknown
        price_overview?: RawPriceOverview
      }
    | unknown[]
}

export interface SteamLiveAppDetail {
  appid: number
  name: string
  isFree: boolean
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
}

export interface SteamBatchPriceEntry {
  appid: number
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  isEmptyData: boolean
}

export interface ItadStoreLowEntry {
  itadId: string
  histLowCents: number
  histLowAt: number | null
  currency: string
}

function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value)
  return null
}

/**
 * 解析 ITAD 价格为与 Steam `appdetails` 一致的「100× 主货币单位」整数：
 * 优先取 `Math.round(amount * 100)`，确保 JPY 等零小数货币（如 ¥9,020 -> 902000）
 * 与 Steam 官服返回单位完全一致；仅在 `amount` 缺失时回退 `amountInt`。
 */
function parseItadPriceCents(obj: unknown): { cents: number | null; currency: string | null } {
  if (!obj || typeof obj !== 'object') return { cents: null, currency: null }
  const rec = obj as { amount?: unknown; amountInt?: unknown; currency?: unknown }
  const currency = typeof rec.currency === 'string' && rec.currency.trim() ? rec.currency.trim().toUpperCase() : null
  if (typeof rec.amount === 'number' && Number.isFinite(rec.amount)) {
    return { cents: Math.round(rec.amount * 100), currency }
  }
  if (typeof rec.amountInt === 'number' && Number.isFinite(rec.amountInt)) {
    return { cents: Math.round(rec.amountInt), currency }
  }
  return { cents: null, currency }
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {})
}

export function computeHistLowStatus(params: {
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  histLowCents: number | null
}): HistLowStatus {
  const { priceCents, originalCents, discountPct, histLowCents } = params
  if (priceCents === null || histLowCents === null || histLowCents <= 0) return 'unknown'
  if (priceCents === 0 && discountPct < 100) return 'unknown'
  if (priceCents < histLowCents) return 'new_low'
  const isDiscounted = discountPct > 0 || (originalCents !== null && priceCents < originalCents)
  if (priceCents === histLowCents && isDiscounted) return 'match_low'
  return 'above_low'
}

export async function searchSteamStore(
  term: string,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ hits: SteamSearchHit[]; error?: string }> {
  throwIfAborted(signal)
  const url = `${STEAM_STORE_SEARCH_URL}?term=${encodeURIComponent(term)}&l=schinese&cc=${encodeURIComponent(country)}`
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
    if (!res.ok) {
      await cancelBody(res)
      return { hits: [], error: `Steam 搜索接口返回 HTTP ${res.status}` }
    }
    const json = (await res.json()) as { items?: RawStoreSearchItem[] }
    const rawItems = Array.isArray(json.items) ? json.items : []
    const defaultCur = countryCurrency(country)
    const hits: SteamSearchHit[] = []
    for (const item of rawItems) {
      const appid = asInt(item.id)
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!appid || appid <= 0 || !name) continue
      const price = item.price
      const initial = price ? asInt(price.initial) : null
      const final = price ? asInt(price.final) : null
      const currency =
        price && typeof price.currency === 'string' && price.currency.trim()
          ? price.currency.trim().toUpperCase()
          : defaultCur
      const discountPct =
        initial !== null && final !== null && initial > 0 && final < initial
          ? Math.round(((initial - final) / initial) * 100)
          : 0
      hits.push({
        appid,
        name,
        priceCents: final,
        originalCents: initial,
        discountPct,
        currency,
        isFree: final === 0 && initial === 0,
      })
    }
    return { hits }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return { hits: [], error: err instanceof Error ? err.message : String(err) }
  }
}

export async function fetchSteamSingleApp(
  appid: number,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ detail: SteamLiveAppDetail | null; error?: string }> {
  throwIfAborted(signal)
  const url = `${STEAM_APP_DETAILS_URL}?appids=${appid}&cc=${encodeURIComponent(country)}&l=schinese`
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
    if (!res.ok) {
      await cancelBody(res)
      return { detail: null, error: `Steam 详情接口返回 HTTP ${res.status}` }
    }
    const json = (await res.json()) as Record<string, RawAppDetailsEntry>
    const entry = json[String(appid)]
    if (!entry || entry.success !== true || !entry.data || Array.isArray(entry.data)) {
      return { detail: null }
    }
    const name = typeof entry.data.name === 'string' ? entry.data.name.trim() : `App ${appid}`
    const isFree = entry.data.is_free === true
    const po = entry.data.price_overview
    const defaultCur = countryCurrency(country)

    if (po && typeof po === 'object') {
      const priceCents = asInt(po.final)
      const originalCents = asInt(po.initial)
      const discountPct = asInt(po.discount_percent) ?? 0
      const currency = typeof po.currency === 'string' && po.currency.trim() ? po.currency.trim().toUpperCase() : defaultCur
      return {
        detail: {
          appid,
          name,
          isFree: false,
          priceCents,
          originalCents,
          discountPct,
          currency,
        },
      }
    }

    return {
      detail: {
        appid,
        name,
        isFree,
        priceCents: isFree ? 0 : null,
        originalCents: isFree ? 0 : null,
        discountPct: 0,
        currency: defaultCur,
      },
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return { detail: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 一次 HTTP 请求批量获取多个 Steam AppID 现价与折扣 */
export async function fetchSteamBatchPrices(
  appids: readonly number[],
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ prices: Map<number, SteamBatchPriceEntry>; error?: string }> {
  const prices = new Map<number, SteamBatchPriceEntry>()
  if (appids.length === 0) return { prices }
  throwIfAborted(signal)

  const url = `${STEAM_APP_DETAILS_URL}?appids=${appids.join(',')}&cc=${encodeURIComponent(country)}&l=schinese&filters=price_overview`
  const defaultCur = countryCurrency(country)
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
    if (!res.ok) {
      await cancelBody(res)
      return { prices, error: `Steam 批量价格接口返回 HTTP ${res.status}` }
    }
    const json = (await res.json()) as Record<string, RawAppDetailsEntry>
    for (const appid of appids) {
      const entry = json[String(appid)]
      if (!entry || entry.success !== true) continue
      if (Array.isArray(entry.data) || !entry.data) {
        prices.set(appid, {
          appid,
          priceCents: null,
          originalCents: null,
          discountPct: 0,
          currency: defaultCur,
          isEmptyData: true,
        })
        continue
      }
      const po = entry.data.price_overview
      if (!po || typeof po !== 'object') {
        prices.set(appid, {
          appid,
          priceCents: null,
          originalCents: null,
          discountPct: 0,
          currency: defaultCur,
          isEmptyData: true,
        })
        continue
      }
      prices.set(appid, {
        appid,
        priceCents: asInt(po.final),
        originalCents: asInt(po.initial),
        discountPct: asInt(po.discount_percent) ?? 0,
        currency: typeof po.currency === 'string' && po.currency.trim() ? po.currency.trim().toUpperCase() : defaultCur,
        isEmptyData: false,
      })
    }
    return { prices }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return { prices, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function lookupItadIds(
  appids: readonly number[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ids: Map<number, string>; error?: string }> {
  const ids = new Map<number, string>()
  if (appids.length === 0) return { ids }
  throwIfAborted(signal)

  const payload = appids.map((id) => `app/${id}`)
  try {
    const res = await fetchWithTimeout(
      ITAD_LOOKUP_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      },
      timeoutMs,
      signal,
    )
    if (!res.ok) {
      await cancelBody(res)
      return { ids, error: `ITAD ID 映射接口返回 HTTP ${res.status}` }
    }
    const json = (await res.json()) as Record<string, unknown>
    for (const appid of appids) {
      const val = json[`app/${appid}`]
      if (typeof val === 'string' && val.trim()) {
        ids.set(appid, val.trim())
      }
    }
    return { ids }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return { ids, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 调用 ITAD `POST /games/storelow/v2?shops=61` 获取精确的 Steam 单商店历史最低价，
 * 过滤 `shop.id === 61` 并保留其货币代码供调用方与 Steam 币种严格比对。
 */
export async function fetchItadStoreLow(
  itadIds: readonly string[],
  apiKey: string,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ entries: Map<string, ItadStoreLowEntry>; error?: string }> {
  const entries = new Map<string, ItadStoreLowEntry>()
  if (itadIds.length === 0 || !apiKey.trim()) return { entries }
  throwIfAborted(signal)

  const url = `${ITAD_STORELOW_URL}?key=${encodeURIComponent(apiKey.trim())}&country=${encodeURIComponent(country)}&shops=${STEAM_SHOP_ID}`
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(itadIds),
      },
      timeoutMs,
      signal,
    )
    if (!res.ok) {
      await cancelBody(res)
      return { entries, error: `ITAD 史低接口返回 HTTP ${res.status}` }
    }
    const json = (await res.json()) as unknown
    const list = Array.isArray(json) ? json : []
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as {
        id?: unknown
        lows?: Array<{
          shop?: { id?: unknown; name?: unknown } | null
          price?: unknown
          timestamp?: unknown
        }>
      }
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      if (!id || !Array.isArray(item.lows)) continue

      const steamLow = item.lows.find((low) => low && low.shop?.id === STEAM_SHOP_ID)
      if (!steamLow) continue

      const parsedPrice = parseItadPriceCents(steamLow.price)
      if (parsedPrice.cents === null || parsedPrice.cents <= 0 || !parsedPrice.currency) continue

      entries.set(id, {
        itadId: id,
        histLowCents: parsedPrice.cents,
        histLowAt: parseTimestampMs(steamLow.timestamp),
        currency: parsedPrice.currency,
      })
    }
    return { entries }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return { entries, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 查询单个 Steam 游戏完整价格与史低数据，并更新 D1 缓存 */
export async function fetchSteamPriceCard(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'logger'>,
  appid: number,
  options: {
    country?: SteamCountry
    knownName?: string
    signal?: AbortSignal
    now?: number
  } = {},
): Promise<{ card: SteamPriceCardData | null; error?: string }> {
  throwIfAborted(options.signal)
  const country = options.country ?? ctx.config.steam_country ?? DEFAULT_CONFIG.steam_country
  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const now = options.now ?? Date.now()
  const itadKey = (ctx.config.itad_api_key ?? '').trim()
  const itadConfigured = itadKey.length > 0

  const cached = await getSteamGameCache(ctx.db, country, appid)
  const liveRes = await fetchSteamSingleApp(appid, country, timeoutMs, options.signal)
  if (!liveRes.detail) {
    if (liveRes.error) return { card: null, error: liveRes.error }
    return { card: null, error: `未找到 Steam AppID ${appid}（可能不存在或当前区域不可见）` }
  }

  const detail = liveRes.detail
  const name = detail.name || options.knownName || cached?.name || `App ${appid}`
  let itadId = cached?.itadId ?? null
  const cachedCurrencyMatches = cached !== null && cached.currency.toUpperCase() === detail.currency.toUpperCase()
  let histLowCents = cachedCurrencyMatches ? cached.histLowCents : null
  let histLowAt = cachedCurrencyMatches ? cached.histLowAt : null
  let itadError: string | undefined

  if (itadConfigured && !detail.isFree) {
    if (!itadId) {
      const lookup = await lookupItadIds([appid], timeoutMs, options.signal)
      if (lookup.error) {
        itadError = lookup.error
        ctx.logger.warn('ITAD ID 映射失败，降级显示 Steam 现价', { appid, error: lookup.error })
      } else {
        itadId = lookup.ids.get(appid) ?? null
      }
    }
    if (itadId) {
      const storeLow = await fetchItadStoreLow([itadId], itadKey, country, timeoutMs, options.signal)
      if (storeLow.error) {
        itadError = storeLow.error
        ctx.logger.warn('ITAD 史低查询失败，降级显示 Steam 现价', { appid, itadId, error: storeLow.error })
      } else {
        const hit = storeLow.entries.get(itadId)
        if (hit) {
          if (hit.currency.toUpperCase() === detail.currency.toUpperCase()) {
            histLowCents = hit.histLowCents
            histLowAt = hit.histLowAt
          } else {
            ctx.logger.warn('ITAD 返回币种与 Steam 不一致，已忽略史低并回退本地追踪价', {
              appid,
              expected: detail.currency,
              actual: hit.currency,
            })
            histLowCents = null
            histLowAt = null
          }
        }
      }
    }
  }

  const prevSeenLow = cachedCurrencyMatches ? cached.seenLowCents : null
  const nextSeenLow =
    detail.priceCents !== null && detail.priceCents > 0
      ? prevSeenLow !== null
        ? Math.min(prevSeenLow, detail.priceCents)
        : detail.priceCents
      : prevSeenLow

  throwIfAborted(options.signal)

  const record: SteamGameRecord = {
    cacheKey: makeSteamCacheKey(country, appid),
    appid,
    country,
    name,
    itadId,
    priceCents: detail.priceCents,
    originalCents: detail.originalCents,
    discountPct: detail.discountPct,
    currency: detail.currency,
    histLowCents,
    histLowAt,
    seenLowCents: nextSeenLow,
    updatedAt: now,
  }
  await upsertSteamGames(ctx.db, [record])

  const histLowStatus = computeHistLowStatus({
    priceCents: detail.priceCents,
    originalCents: detail.originalCents,
    discountPct: detail.discountPct,
    histLowCents,
  })

  return {
    card: {
      appid,
      country,
      name,
      isFree: detail.isFree,
      priceCents: detail.priceCents,
      originalCents: detail.originalCents,
      discountPct: detail.discountPct,
      currency: detail.currency,
      histLowCents,
      histLowAt,
      seenLowCents: nextSeenLow,
      histLowStatus,
      itadConfigured,
      ...(itadError ? { itadError } : {}),
      storeUrl: steamStoreUrl(appid),
    },
  }
}

export interface SteamTriggerDecision {
  trigger: boolean
  reason?: string
  /** 促销结束 / 条件不再满足时设为 true，以便清空 last_notified_cents 开启下一轮促销检测 */
  resetPrice: boolean
}

export function evaluateSteamSubscriptionTrigger(params: {
  sub: SteamSubscription
  game: SteamGameRecord
  prevSeenLowCents: number | null
  cooldownMs: number
  now: number
}): SteamTriggerDecision {
  const { sub, game, prevSeenLowCents, cooldownMs, now } = params
  const currentPrice = game.priceCents
  if (currentPrice === null) return { trigger: false, resetPrice: false }
  if (currentPrice === 0 && game.discountPct < 100) return { trigger: false, resetPrice: false }

  let matchedReason: string | null = null
  if (sub.mode === 'any_sale') {
    if (game.discountPct > 0) {
      matchedReason = `正在打折（-${game.discountPct}%）`
    }
  } else if (sub.mode === 'target_price') {
    if (sub.targetCents !== null && currentPrice <= sub.targetCents) {
      matchedReason = `已低于目标价 ${formatPriceCents(sub.targetCents, game.currency)}`
    }
  } else if (sub.mode === 'hist_low') {
    if (game.histLowCents !== null && game.histLowCents > 0) {
      const isDiscounted =
        game.discountPct > 0 || (game.originalCents !== null && currentPrice < game.originalCents)
      if (currentPrice < game.histLowCents) {
        matchedReason = `刷新史低（原史低 ${formatPriceCents(game.histLowCents, game.currency)}）`
      } else if (currentPrice === game.histLowCents && isDiscounted) {
        matchedReason = '已平史低'
      }
    } else if (game.discountPct > 0 && (prevSeenLowCents === null || currentPrice <= prevSeenLowCents)) {
      matchedReason = '达到本地追踪最低价'
    }
  }

  // 条件不再满足（如促销结束恢复原价）：若曾提醒过，则复位 last_notified_cents 等待下一轮新促销
  if (!matchedReason) {
    return { trigger: false, resetPrice: sub.lastNotifiedCents !== null }
  }

  const lastPrice = sub.lastNotifiedCents
  const lastAt = sub.lastNotifiedAt
  const cooldownElapsed = lastAt === null || now - lastAt >= cooldownMs

  // 首次触发或进入新一轮促销周期：冷却外立即提醒；冷却内屏蔽短暂接口抖动导致的重复推送
  if (lastPrice === null) {
    return cooldownElapsed ? { trigger: true, reason: matchedReason, resetPrice: false } : { trigger: false, resetPrice: false }
  }
  // 本轮促销期间继续降价：无视冷却立即提醒
  if (currentPrice < lastPrice) {
    return { trigger: true, reason: `${matchedReason}（较上次提醒再降）`, resetPrice: false }
  }
  // 本轮促销价格不变或反弹：不再每 24h 重复刷屏，等待继续降价或促销结束后下一轮再提醒
  return { trigger: false, resetPrice: false }
}

/** 主动推送文案避免裸露未加白名单的 https:// 外链，防止被 QQ 开放平台拦截 */
export function formatSteamAlertMessage(sub: SteamSubscription, game: SteamGameRecord, reason: string): string {
  const curText = formatPriceCents(game.priceCents, game.currency)
  const origText =
    game.originalCents !== null && game.originalCents > (game.priceCents ?? 0)
      ? `（原价 ${formatPriceCents(game.originalCents, game.currency)}，-${game.discountPct}%）`
      : game.discountPct > 0
        ? `（-${game.discountPct}%）`
        : ''
  const lowLine =
    game.histLowCents !== null
      ? `史低价：${formatPriceCents(game.histLowCents, game.currency)}${formatDateUtc8(game.histLowAt) ? `（${formatDateUtc8(game.histLowAt)}）` : ''}`
      : game.seenLowCents !== null
        ? `本地追踪最低：${formatPriceCents(game.seenLowCents, game.currency)}`
        : ''

  const lines = [
    `🎮 Steam 降价提醒：${game.name}`,
    `触发条件：${reason}`,
    `当前价格：${curText}${origText}`,
    ...(lowLine ? [lowLine] : []),
    `Steam AppID：${sub.appid}（发送 /steam ${sub.appid} 查看商店链接与详情）`,
  ]
  return lines.join('\n')
}

export interface SteamPollSummary {
  polledGames: number
  notified: number
  paused: number
  deferred: number
}

/** 定时任务：按 (country, appid) 去重批量轮询 Steam 订阅价格，受子请求软预算与推送上限保护 */
export async function pollSteamSubscriptions(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'api' | 'logger'>,
  now = Date.now(),
  budget = new SubrequestBudget(),
): Promise<SteamPollSummary> {
  if (!budget.spend(1)) return { polledGames: 0, notified: 0, paused: 0, deferred: 0 }
  const activeSubs = await listActiveSteamSubs(ctx.db)
  if (activeSubs.length === 0) {
    return { polledGames: 0, notified: 0, paused: 0, deferred: 0 }
  }

  // 按 (country, appid) 去重收集
  const uniqueMap = new Map<string, { country: SteamCountry; appid: number; name: string }>()
  for (const sub of activeSubs) {
    const key = makeSteamCacheKey(sub.country, sub.appid)
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, { country: sub.country, appid: sub.appid, name: sub.gameName })
    }
  }

  const allCacheKeys = [...uniqueMap.keys()]
  budget.spend(Math.ceil(allCacheKeys.length / 80))
  const cachedMap = await getSteamGamesCacheBatch(ctx.db, allCacheKeys)

  const selectedKeys = allCacheKeys
    .sort((a, b) => (cachedMap.get(a)?.updatedAt ?? 0) - (cachedMap.get(b)?.updatedAt ?? 0))
    .slice(0, MAX_STEAM_POLL_GAMES)

  const byCountry = new Map<SteamCountry, Array<{ cacheKey: string; appid: number; name: string }>>()
  for (const key of selectedKeys) {
    const item = uniqueMap.get(key)!
    const list = byCountry.get(item.country) ?? []
    list.push({ cacheKey: key, appid: item.appid, name: item.name })
    byCountry.set(item.country, list)
  }

  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const itadKey = (ctx.config.itad_api_key ?? '').trim()
  const updatedGames = new Map<string, SteamGameRecord>()
  const prevSeenLowMap = new Map<string, number | null>()

  for (const [country, group] of byCountry.entries()) {
    const estimatedUpsertStmts = Math.ceil(group.length / 7)
    if (!budget.canSpend(1 + estimatedUpsertStmts)) break

    budget.spend(1)
    const appids = group.map((g) => g.appid)
    const batchRes = await fetchSteamBatchPrices(appids, country, timeoutMs)
    if (batchRes.error) {
      ctx.logger.warn('Steam 批量轮询价格失败', { country, count: appids.length, error: batchRes.error })
      continue
    }

    const itadIdByApp = new Map<number, string>()
    const missingItadAppids: number[] = []
    if (itadKey) {
      for (const item of group) {
        const cached = cachedMap.get(item.cacheKey)
        if (cached?.itadId) {
          itadIdByApp.set(item.appid, cached.itadId)
        } else {
          missingItadAppids.push(item.appid)
        }
      }
      if (missingItadAppids.length > 0 && budget.canSpend(2 + estimatedUpsertStmts)) {
        budget.spend(1)
        const lookup = await lookupItadIds(missingItadAppids, timeoutMs)
        if (lookup.error) {
          ctx.logger.warn('Steam 轮询中 ITAD ID 映射失败，本轮跳过史低更新', { error: lookup.error })
        } else {
          for (const [appid, itadId] of lookup.ids.entries()) {
            itadIdByApp.set(appid, itadId)
          }
        }
      }
    }

    let itadStoreLow = new Map<string, ItadStoreLowEntry>()
    if (itadKey && itadIdByApp.size > 0 && budget.canSpend(1 + estimatedUpsertStmts)) {
      budget.spend(1)
      const storeLowRes = await fetchItadStoreLow([...itadIdByApp.values()], itadKey, country, timeoutMs)
      if (storeLowRes.error) {
        ctx.logger.warn('Steam 轮询中 ITAD 史低查询失败，降级使用缓存与 Steam 现价', { error: storeLowRes.error })
      } else {
        itadStoreLow = storeLowRes.entries
      }
    }

    const recordsToSave: SteamGameRecord[] = []
    for (const item of group) {
      const live = batchRes.prices.get(item.appid)
      if (!live) continue
      const cached = cachedMap.get(item.cacheKey)
      const cachedCurrencyMatches = cached !== null && cached !== undefined && cached.currency.toUpperCase() === live.currency.toUpperCase()
      const prevSeenLow = cachedCurrencyMatches ? cached.seenLowCents : null
      prevSeenLowMap.set(item.cacheKey, prevSeenLow)

      const itadId = itadIdByApp.get(item.appid) ?? cached?.itadId ?? null
      const itadHit = itadId ? itadStoreLow.get(itadId) : undefined
      const itadCurrencyMatches =
        itadHit !== undefined && itadHit.currency.toUpperCase() === live.currency.toUpperCase()

      const histLowCents = itadCurrencyMatches
        ? itadHit.histLowCents
        : cachedCurrencyMatches
          ? cached.histLowCents
          : null
      const histLowAt = itadCurrencyMatches
        ? itadHit.histLowAt
        : cachedCurrencyMatches
          ? cached.histLowAt
          : null

      const nextSeenLow =
        live.priceCents !== null && live.priceCents > 0
          ? prevSeenLow !== null
            ? Math.min(prevSeenLow, live.priceCents)
            : live.priceCents
          : prevSeenLow

      const record: SteamGameRecord = {
        cacheKey: item.cacheKey,
        appid: item.appid,
        country,
        name: cached?.name || item.name,
        itadId,
        priceCents: live.priceCents,
        originalCents: live.originalCents,
        discountPct: live.discountPct,
        currency: live.currency,
        histLowCents,
        histLowAt,
        seenLowCents: nextSeenLow,
        updatedAt: now,
      }
      recordsToSave.push(record)
      updatedGames.set(item.cacheKey, record)
    }

    const stmts = await upsertSteamGames(ctx.db, recordsToSave)
    budget.spend(stmts)
  }

  const cooldownMs = clampInt(ctx.config.notify_cooldown_hours, DEFAULT_CONFIG.notify_cooldown_hours, 1, 168) * 3600_000
  const resetPriceSubKeys: string[] = []
  const toNotify: Array<{ sub: SteamSubscription; game: SteamGameRecord; reason: string }> = []

  for (const sub of activeSubs) {
    const cacheKey = makeSteamCacheKey(sub.country, sub.appid)
    const game = updatedGames.get(cacheKey)
    if (!game) continue

    const decision = evaluateSteamSubscriptionTrigger({
      sub,
      game,
      prevSeenLowCents: prevSeenLowMap.get(cacheKey) ?? null,
      cooldownMs,
      now,
    })
    if (decision.resetPrice) {
      resetPriceSubKeys.push(sub.subKey)
      continue
    }
    if (decision.trigger && decision.reason && game.priceCents !== null) {
      toNotify.push({ sub, game, reason: decision.reason })
    }
  }

  // 先预留 1 次批量退促复位写额度（若需要）
  if (resetPriceSubKeys.length > 0) {
    budget.spend(Math.ceil(resetPriceSubKeys.length / 80))
  }

  const batchUpdates: SteamSubBatchUpdate[] = []
  let notified = 0
  let paused = 0
  let deferred = 0

  for (const item of toNotify) {
    // 每条推送消耗 2（sendMessage 含潜在 token 刷新）+ 1（D1 状态更新）= 3 子请求
    if (!budget.canSendMessage(3)) {
      deferred += 1
      continue
    }
    budget.recordSendMessage(3)

    const { sub, game, reason } = item
    const message = formatSteamAlertMessage(sub, game, reason)
    let ok = false
    let errorDetail: string | undefined
    try {
      const res = await ctx.api.sendMessage({ scene: sub.scene, id: sub.targetId }, message)
      ok = res.ok
      if (!res.ok) errorDetail = res.error ?? `HTTP ${res.status}`
    } catch (err) {
      errorDetail = err instanceof Error ? err.message : String(err)
    }

    if (ok) {
      notified += 1
      batchUpdates.push({ kind: 'notified', subKey: sub.subKey, priceCents: game.priceCents!, now })
    } else {
      const nextFail = sub.failCount + 1
      const shouldPause = nextFail >= MAX_PUSH_FAILURES
      batchUpdates.push({ kind: 'failed', subKey: sub.subKey, nextFailCount: nextFail, pause: shouldPause })
      if (shouldPause) {
        paused += 1
        ctx.logger.warn('Steam 订阅连续推送失败达到上限，已自动暂停', {
          subKey: sub.subKey,
          scene: sub.scene,
          targetId: sub.targetId,
          appid: sub.appid,
          failCount: nextFail,
          error: errorDetail,
        })
      }
    }
  }

  await applySteamSubUpdates(ctx.db, batchUpdates, resetPriceSubKeys)

  return { polledGames: updatedGames.size, notified, paused, deferred }
}
