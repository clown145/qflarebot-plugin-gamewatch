import type { PluginContext } from '@qqbot/sdk'
import { formatSteamAlertMessage } from './cards.js'
import { fetchJson, sendAlertBatch } from './http.js'
import {
  applySteamSubUpdates,
  getSteamGameCache,
  getSteamGamesCacheBatch,
  listActiveSteamSubs,
  upsertSteamGames,
  type SteamSubBatchUpdate,
} from './store.js'
import {
  asInt,
  clampInt,
  countryCurrency,
  DEFAULT_CONFIG,
  formatPriceCents,
  makeSteamCacheKey,
  MAX_STEAM_POLL_GAMES,
  nonEmptyStr,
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

interface RawPriceOverview {
  currency?: unknown
  initial?: unknown
  final?: unknown
  discount_percent?: unknown
}

interface RawAppDetailsEntry {
  success?: unknown
  data?: { name?: unknown; is_free?: unknown; price_overview?: RawPriceOverview } | unknown[]
}

interface ItadStoreLowEntry {
  histLowCents: number
  histLowAt: number | null
  currency: string
}

/**
 * 解析 ITAD 价格为与 Steam `appdetails` 一致的「100× 主货币单位」整数：
 * 优先取 `Math.round(amount * 100)`，保证 JPY 等零小数货币（¥9,020 -> 902000）与 Steam 官服单位一致。
 */
function parseItadPriceCents(obj: unknown): { cents: number | null; currency: string | null } {
  if (!obj || typeof obj !== 'object') return { cents: null, currency: null }
  const rec = obj as { amount?: unknown; amountInt?: unknown; currency?: unknown }
  const currency = nonEmptyStr(rec.currency)?.toUpperCase() ?? null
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
  const str = nonEmptyStr(value)
  if (!str) return null
  const parsed = Date.parse(str)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function computeHistLowStatus(game: Pick<SteamGameRecord, 'priceCents' | 'originalCents' | 'discountPct' | 'histLowCents'>): HistLowStatus {
  const { priceCents, originalCents, discountPct, histLowCents } = game
  if (priceCents === null || histLowCents === null || histLowCents <= 0) return 'unknown'
  if (priceCents === 0 && discountPct < 100) return 'unknown'
  if (priceCents < histLowCents) return 'new_low'
  const isDiscounted = discountPct > 0 || (originalCents !== null && priceCents < originalCents)
  return priceCents === histLowCents && isDiscounted ? 'match_low' : 'above_low'
}

/** 单游戏与批量轮询共用的 SteamGameRecord 归并器：严格校验币种一致并追踪本地最低价 */
function buildSteamGameRecord(params: {
  appid: number
  country: SteamCountry
  name: string
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  cached: SteamGameRecord | null | undefined
  itadId: string | null
  itadHit: ItadStoreLowEntry | undefined
  now: number
}): { record: SteamGameRecord; prevSeenLow: number | null; currencyMismatch?: string } {
  const curUp = params.currency.toUpperCase()
  const cachedMatch = params.cached != null && params.cached.currency.toUpperCase() === curUp
  const prevSeenLow = cachedMatch ? params.cached!.seenLowCents : null

  let histLowCents = cachedMatch ? params.cached!.histLowCents : null
  let histLowAt = cachedMatch ? params.cached!.histLowAt : null
  let currencyMismatch: string | undefined

  if (params.itadHit) {
    if (params.itadHit.currency.toUpperCase() === curUp) {
      histLowCents = params.itadHit.histLowCents
      histLowAt = params.itadHit.histLowAt
    } else {
      currencyMismatch = params.itadHit.currency
      histLowCents = null
      histLowAt = null
    }
  }

  const nextSeenLow =
    params.priceCents !== null && params.priceCents > 0
      ? prevSeenLow !== null
        ? Math.min(prevSeenLow, params.priceCents)
        : params.priceCents
      : prevSeenLow

  return {
    prevSeenLow,
    ...(currencyMismatch ? { currencyMismatch } : {}),
    record: {
      cacheKey: makeSteamCacheKey(params.country, params.appid),
      appid: params.appid,
      country: params.country,
      name: params.name,
      itadId: params.itadId ?? params.cached?.itadId ?? null,
      priceCents: params.priceCents,
      originalCents: params.originalCents,
      discountPct: params.discountPct,
      currency: curUp,
      histLowCents,
      histLowAt,
      seenLowCents: nextSeenLow,
      updatedAt: params.now,
    },
  }
}

export async function searchSteamStore(
  term: string,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ hits: SteamSearchHit[]; error?: string }> {
  const url = `${STEAM_STORE_SEARCH_URL}?term=${encodeURIComponent(term)}&l=schinese&cc=${encodeURIComponent(country)}`
  const res = await fetchJson<{ items?: Array<{ id?: unknown; name?: unknown; price?: RawPriceOverview | null }> }>(url, {
    timeoutMs,
    signal,
    label: 'Steam 搜索接口返回',
  })
  if (!res.ok) return { hits: [], error: res.error }

  const defaultCur = countryCurrency(country)
  const hits: SteamSearchHit[] = []
  for (const item of Array.isArray(res.data.items) ? res.data.items : []) {
    const appid = asInt(item.id)
    const name = nonEmptyStr(item.name)
    if (!appid || appid <= 0 || !name) continue
    const initial = item.price ? asInt(item.price.initial) : null
    const final = item.price ? asInt(item.price.final) : null
    const currency = nonEmptyStr(item.price?.currency)?.toUpperCase() ?? defaultCur
    const discountPct = initial !== null && final !== null && initial > 0 && final < initial ? Math.round(((initial - final) / initial) * 100) : 0
    hits.push({ appid, name, priceCents: final, originalCents: initial, discountPct, currency, isFree: final === 0 && initial === 0 })
  }
  return { hits }
}

async function fetchSteamSingleApp(
  appid: number,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  detail: { name: string; isFree: boolean; priceCents: number | null; originalCents: number | null; discountPct: number; currency: string } | null
  error?: string
}> {
  const url = `${STEAM_APP_DETAILS_URL}?appids=${appid}&cc=${encodeURIComponent(country)}&l=schinese`
  const res = await fetchJson<Record<string, RawAppDetailsEntry>>(url, { timeoutMs, signal, label: 'Steam 详情接口返回' })
  if (!res.ok) return { detail: null, error: res.error }

  const entry = res.data[String(appid)]
  if (!entry || entry.success !== true || !entry.data || Array.isArray(entry.data)) return { detail: null }

  const name = nonEmptyStr(entry.data.name) ?? `App ${appid}`
  const isFree = entry.data.is_free === true
  const po = entry.data.price_overview
  const defaultCur = countryCurrency(country)
  if (po && typeof po === 'object') {
    return {
      detail: {
        name,
        isFree: false,
        priceCents: asInt(po.final),
        originalCents: asInt(po.initial),
        discountPct: asInt(po.discount_percent) ?? 0,
        currency: nonEmptyStr(po.currency)?.toUpperCase() ?? defaultCur,
      },
    }
  }
  return { detail: { name, isFree, priceCents: isFree ? 0 : null, originalCents: isFree ? 0 : null, discountPct: 0, currency: defaultCur } }
}

async function fetchSteamBatchPrices(
  appids: readonly number[],
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  prices: Map<number, { priceCents: number | null; originalCents: number | null; discountPct: number; currency: string }>
  error?: string
}> {
  const prices = new Map<number, { priceCents: number | null; originalCents: number | null; discountPct: number; currency: string }>()
  if (appids.length === 0) return { prices }

  const url = `${STEAM_APP_DETAILS_URL}?appids=${appids.join(',')}&cc=${encodeURIComponent(country)}&l=schinese&filters=price_overview`
  const res = await fetchJson<Record<string, RawAppDetailsEntry>>(url, { timeoutMs, signal, label: 'Steam 批量价格接口返回' })
  if (!res.ok) return { prices, error: res.error }

  const defaultCur = countryCurrency(country)
  for (const appid of appids) {
    const entry = res.data[String(appid)]
    if (!entry || entry.success !== true) continue
    const po = entry.data && !Array.isArray(entry.data) ? entry.data.price_overview : undefined
    if (!po || typeof po !== 'object') {
      prices.set(appid, { priceCents: null, originalCents: null, discountPct: 0, currency: defaultCur })
    } else {
      prices.set(appid, {
        priceCents: asInt(po.final),
        originalCents: asInt(po.initial),
        discountPct: asInt(po.discount_percent) ?? 0,
        currency: nonEmptyStr(po.currency)?.toUpperCase() ?? defaultCur,
      })
    }
  }
  return { prices }
}

async function lookupItadIds(
  appids: readonly number[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ids: Map<number, string>; error?: string }> {
  const ids = new Map<number, string>()
  if (appids.length === 0) return { ids }
  const res = await fetchJson<Record<string, unknown>>(ITAD_LOOKUP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(appids.map((id) => `app/${id}`)),
    timeoutMs,
    signal,
    label: 'ITAD ID 映射接口返回',
  })
  if (!res.ok) return { ids, error: res.error }
  for (const appid of appids) {
    const val = nonEmptyStr(res.data[`app/${appid}`])
    if (val) ids.set(appid, val)
  }
  return { ids }
}

/** 调用 ITAD `POST /games/storelow/v2?shops=61` 获取精确的 Steam 单商店历史最低价 */
async function fetchItadStoreLow(
  itadIds: readonly string[],
  apiKey: string,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ entries: Map<string, ItadStoreLowEntry>; error?: string }> {
  const entries = new Map<string, ItadStoreLowEntry>()
  if (itadIds.length === 0 || !apiKey.trim()) return { entries }

  const url = `${ITAD_STORELOW_URL}?key=${encodeURIComponent(apiKey.trim())}&country=${encodeURIComponent(country)}&shops=${STEAM_SHOP_ID}`
  const res = await fetchJson<unknown>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(itadIds),
    timeoutMs,
    signal,
    label: 'ITAD 史低接口返回',
  })
  if (!res.ok) return { entries, error: res.error }

  for (const rawItem of Array.isArray(res.data) ? res.data : []) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as { id?: unknown; lows?: Array<{ shop?: { id?: unknown } | null; price?: unknown; timestamp?: unknown }> }
    const id = nonEmptyStr(item.id)
    if (!id || !Array.isArray(item.lows)) continue
    const steamLow = item.lows.find((low) => low?.shop?.id === STEAM_SHOP_ID)
    if (!steamLow) continue
    const parsed = parseItadPriceCents(steamLow.price)
    if (parsed.cents === null || parsed.cents <= 0 || !parsed.currency) continue
    entries.set(id, { histLowCents: parsed.cents, histLowAt: parseTimestampMs(steamLow.timestamp), currency: parsed.currency })
  }
  return { entries }
}

/** 查询单个 Steam 游戏完整价格与史低数据，并更新 D1 缓存 */
export async function fetchSteamPriceCard(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'logger'>,
  appid: number,
  options: { country?: SteamCountry; knownName?: string; signal?: AbortSignal; now?: number } = {},
): Promise<
  | { card: SteamPriceCardData; error?: never; errorCode?: never }
  | { card: null; error: string; errorCode: 'UPSTREAM_ERROR' | 'NOT_FOUND' }
> {
  throwIfAborted(options.signal)
  const country = options.country ?? ctx.config.steam_country ?? DEFAULT_CONFIG.steam_country
  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const now = options.now ?? Date.now()
  const itadKey = (ctx.config.itad_api_key ?? '').trim()

  const cached = await getSteamGameCache(ctx.db, country, appid)
  const liveRes = await fetchSteamSingleApp(appid, country, timeoutMs, options.signal)
  if (!liveRes.detail) {
    return liveRes.error
      ? { card: null, error: liveRes.error, errorCode: 'UPSTREAM_ERROR' }
      : { card: null, error: `未找到 Steam AppID ${appid}（可能不存在或当前区域不可见）`, errorCode: 'NOT_FOUND' }
  }

  const detail = liveRes.detail
  let itadId = cached?.itadId ?? null
  let itadHit: ItadStoreLowEntry | undefined
  let itadError: string | undefined

  if (itadKey && !detail.isFree) {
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
        itadHit = storeLow.entries.get(itadId)
      }
    }
  }

  const merged = buildSteamGameRecord({
    appid,
    country,
    name: detail.name || options.knownName || cached?.name || `App ${appid}`,
    priceCents: detail.priceCents,
    originalCents: detail.originalCents,
    discountPct: detail.discountPct,
    currency: detail.currency,
    cached,
    itadId,
    itadHit,
    now,
  })
  if (merged.currencyMismatch) {
    ctx.logger.warn('ITAD 返回币种与 Steam 不一致，已忽略史低并回退本地追踪价', {
      appid,
      expected: detail.currency,
      actual: merged.currencyMismatch,
    })
  }

  throwIfAborted(options.signal)
  await upsertSteamGames(ctx.db, [merged.record])

  const r = merged.record
  return {
    card: {
      appid,
      country,
      name: r.name,
      isFree: detail.isFree,
      priceCents: r.priceCents,
      originalCents: r.originalCents,
      discountPct: r.discountPct,
      currency: r.currency,
      histLowCents: r.histLowCents,
      histLowAt: r.histLowAt,
      seenLowCents: r.seenLowCents,
      histLowStatus: computeHistLowStatus(r),
      itadConfigured: itadKey.length > 0,
      ...(itadError ? { itadError } : {}),
      storeUrl: steamStoreUrl(appid),
    },
  }
}

function evaluateSteamSubscriptionTrigger(params: {
  sub: SteamSubscription
  game: SteamGameRecord
  prevSeenLowCents: number | null
  cooldownMs: number
  now: number
}): { trigger: boolean; reason?: string; resetPrice: boolean } {
  const { sub, game, prevSeenLowCents, cooldownMs, now } = params
  const currentPrice = game.priceCents
  if (currentPrice === null || (currentPrice === 0 && game.discountPct < 100)) {
    return { trigger: false, resetPrice: false }
  }

  let matchedReason: string | null = null
  if (sub.mode === 'any_sale' && game.discountPct > 0) {
    matchedReason = `正在打折（-${game.discountPct}%）`
  } else if (sub.mode === 'target_price' && sub.targetCents !== null && currentPrice <= sub.targetCents) {
    matchedReason = `已低于目标价 ${formatPriceCents(sub.targetCents, game.currency)}`
  } else if (sub.mode === 'hist_low') {
    if (game.histLowCents !== null && game.histLowCents > 0) {
      const isDiscounted = game.discountPct > 0 || (game.originalCents !== null && currentPrice < game.originalCents)
      if (currentPrice < game.histLowCents) {
        matchedReason = `刷新史低（原史低 ${formatPriceCents(game.histLowCents, game.currency)}）`
      } else if (currentPrice === game.histLowCents && isDiscounted) {
        matchedReason = '已平史低'
      }
    } else if (game.discountPct > 0 && (prevSeenLowCents === null || currentPrice <= prevSeenLowCents)) {
      matchedReason = '达到本地追踪最低价'
    }
  }

  if (!matchedReason) return { trigger: false, resetPrice: sub.lastNotifiedCents !== null }

  const cooldownElapsed = sub.lastNotifiedAt === null || now - sub.lastNotifiedAt >= cooldownMs
  if (sub.lastNotifiedCents === null) {
    return cooldownElapsed ? { trigger: true, reason: matchedReason, resetPrice: false } : { trigger: false, resetPrice: false }
  }
  if (currentPrice < sub.lastNotifiedCents) {
    return { trigger: true, reason: `${matchedReason}（较上次提醒再降）`, resetPrice: false }
  }
  return { trigger: false, resetPrice: false }
}

/** 定时任务：按 (country, appid) 去重批量轮询 Steam 订阅价格，受子请求预算与推送上限保护 */
export async function pollSteamSubscriptions(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'api' | 'logger'>,
  now = Date.now(),
  budget = new SubrequestBudget(),
): Promise<{ polledGames: number; notified: number; paused: number; deferred: number }> {
  if (!budget.tryReserve(1)) return { polledGames: 0, notified: 0, paused: 0, deferred: 0 }
  const activeSubs = await listActiveSteamSubs(ctx.db)
  if (activeSubs.length === 0) return { polledGames: 0, notified: 0, paused: 0, deferred: 0 }

  const uniqueMap = new Map<string, { country: SteamCountry; appid: number; name: string }>()
  for (const sub of activeSubs) {
    const key = makeSteamCacheKey(sub.country, sub.appid)
    if (!uniqueMap.has(key)) uniqueMap.set(key, { country: sub.country, appid: sub.appid, name: sub.gameName })
  }

  const allCacheKeys = [...uniqueMap.keys()]
  budget.charge(Math.ceil(allCacheKeys.length / 80))
  const cachedMap = await getSteamGamesCacheBatch(ctx.db, allCacheKeys)

  const byCountry = new Map<SteamCountry, Array<{ cacheKey: string; appid: number; name: string }>>()
  for (const key of allCacheKeys.sort((a, b) => (cachedMap.get(a)?.updatedAt ?? 0) - (cachedMap.get(b)?.updatedAt ?? 0)).slice(0, MAX_STEAM_POLL_GAMES)) {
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
    const upsertCost = Math.ceil(group.length / 7)
    if (!budget.canReserve(1 + upsertCost)) break
    budget.charge(1)

    const batchRes = await fetchSteamBatchPrices(group.map((g) => g.appid), country, timeoutMs)
    if (batchRes.error) {
      ctx.logger.warn('Steam 批量轮询价格失败', { country, count: group.length, error: batchRes.error })
      continue
    }

    const itadIdByApp = new Map<number, string>()
    const missingItad: number[] = []
    if (itadKey) {
      for (const item of group) {
        const id = cachedMap.get(item.cacheKey)?.itadId
        if (id) itadIdByApp.set(item.appid, id)
        else missingItad.push(item.appid)
      }
      if (missingItad.length > 0 && budget.canReserve(2 + upsertCost)) {
        budget.charge(1)
        const lookup = await lookupItadIds(missingItad, timeoutMs)
        if (lookup.error) ctx.logger.warn('Steam 轮询中 ITAD ID 映射失败，本轮跳过史低更新', { error: lookup.error })
        else for (const [appid, itadId] of lookup.ids) itadIdByApp.set(appid, itadId)
      }
    }

    let itadStoreLow = new Map<string, ItadStoreLowEntry>()
    if (itadKey && itadIdByApp.size > 0 && budget.canReserve(1 + upsertCost)) {
      budget.charge(1)
      const storeLowRes = await fetchItadStoreLow([...itadIdByApp.values()], itadKey, country, timeoutMs)
      if (storeLowRes.error) ctx.logger.warn('Steam 轮询中 ITAD 史低查询失败，降级使用缓存与 Steam 现价', { error: storeLowRes.error })
      else itadStoreLow = storeLowRes.entries
    }

    const recordsToSave: SteamGameRecord[] = []
    for (const item of group) {
      const live = batchRes.prices.get(item.appid)
      if (!live) continue
      const cached = cachedMap.get(item.cacheKey)
      const itadId = itadIdByApp.get(item.appid) ?? cached?.itadId ?? null
      const merged = buildSteamGameRecord({
        appid: item.appid,
        country,
        name: cached?.name || item.name,
        priceCents: live.priceCents,
        originalCents: live.originalCents,
        discountPct: live.discountPct,
        currency: live.currency,
        cached,
        itadId,
        itadHit: itadId ? itadStoreLow.get(itadId) : undefined,
        now,
      })
      prevSeenLowMap.set(item.cacheKey, merged.prevSeenLow)
      recordsToSave.push(merged.record)
      updatedGames.set(item.cacheKey, merged.record)
    }
    budget.charge(await upsertSteamGames(ctx.db, recordsToSave))
  }

  const cooldownMs = clampInt(ctx.config.notify_cooldown_hours, DEFAULT_CONFIG.notify_cooldown_hours, 1, 168) * 3600_000
  const resetPriceSubKeys: string[] = []
  const alerts: Array<{ subKey: string; scene: SteamSubscription['scene']; targetId: string; failCount: number; message: string; priceCents: number; logMeta: Record<string, unknown> }> = []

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
    } else if (decision.trigger && decision.reason && game.priceCents !== null) {
      alerts.push({
        subKey: sub.subKey,
        scene: sub.scene,
        targetId: sub.targetId,
        failCount: sub.failCount,
        message: formatSteamAlertMessage(sub, game, decision.reason),
        priceCents: game.priceCents,
        logMeta: { appid: sub.appid },
      })
    }
  }

  const dispatch = await sendAlertBatch(ctx, alerts, budget, 'Steam 订阅')
  const updates: SteamSubBatchUpdate[] = dispatch.outcomes.map(({ item, ok, nextFailCount, shouldPause }) =>
    ok
      ? { kind: 'notified', subKey: item.subKey, priceCents: item.priceCents, now }
      : { kind: 'failed', subKey: item.subKey, nextFailCount, pause: shouldPause },
  )
  budget.charge(await applySteamSubUpdates(ctx.db, updates, resetPriceSubKeys))

  return { polledGames: updatedGames.size, notified: dispatch.sent, paused: dispatch.paused, deferred: dispatch.deferred }
}
