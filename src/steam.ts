import type { PluginContext } from '@qqbot/sdk'
import { formatSteamAlertMessage } from './cards.js'
import { fetchJson, sendAlertBatch } from './http.js'
import { validateHttpUrl } from './ssrf.js'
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

const STEAM_SUGGEST_URL = 'https://api.steampowered.com/IStoreQueryService/SearchSuggestions/v1/'
const STEAM_BROWSE_ITEMS_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/'
const STEAM_STORE_SEARCH_URL = 'https://store.steampowered.com/api/storesearch/'
const STEAM_APP_DETAILS_URL = 'https://store.steampowered.com/api/appdetails'

const ITAD_SEARCH_URL = 'https://api.isthereanydeal.com/games/search/v1'
const ITAD_LOOKUP_URL = 'https://api.isthereanydeal.com/lookup/id/shop/61/v1'
const ITAD_REVERSE_LOOKUP_URL = 'https://api.isthereanydeal.com/lookup/shop/61/id/v1'
const ITAD_STORELOW_URL = 'https://api.isthereanydeal.com/games/storelow/v2'
const ITAD_PRICES_URL = 'https://api.isthereanydeal.com/games/prices/v3'
const STEAM_SHOP_ID = 61

const MAX_OVERALL_DEADLINE_MS = 10_500
const MIN_OVERALL_DEADLINE_MS = 3_000
const TIER1_FALLBACK_CAP_MS = 4_000
const TIER2_FALLBACK_CAP_MS = 3_500

interface DeadlineClock {
  readonly totalMs: number
  remaining(): number
  cap(maxMs: number): number
}

function createDeadline(timeoutMs: number, existing?: DeadlineClock): DeadlineClock {
  if (existing) return existing
  const totalMs = Math.min(MAX_OVERALL_DEADLINE_MS, Math.max(timeoutMs, MIN_OVERALL_DEADLINE_MS))
  const deadline = Date.now() + totalMs
  return {
    totalMs,
    remaining: () => deadline - Date.now(),
    cap: (maxMs: number) => Math.min(deadline - Date.now(), maxMs),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const STEAM_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

interface RawStoreBrowseItem {
  id?: unknown
  appid?: unknown
  success?: unknown
  name?: unknown
  is_free?: unknown
  best_purchase_option?: {
    final_price_in_cents?: unknown
    original_price_in_cents?: unknown
    discount_pct?: unknown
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
  data?: { name?: unknown; is_free?: unknown; price_overview?: RawPriceOverview } | unknown[]
}

interface SteamAppDetail {
  name: string
  isFree: boolean
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
}

interface SteamBatchPrice {
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  storeLowCents?: number | null
}

interface ItadStoreLowEntry {
  histLowCents: number
  histLowAt: number | null
  currency: string
}

interface ItadLivePriceEntry {
  priceCents: number
  originalCents: number
  discountPct: number
  currency: string
  storeLowCents: number | null
}

export type SteamErrorCode = 'UPSTREAM_ERROR' | 'NOT_FOUND' | 'SSRF_OR_INVALID_ADDRESS'

function parseCentValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  return null
}

/** 复用解析 `api.steampowered.com` 的 `SearchSuggestions/v1` 与 `GetItems/v1` 返回条目 */
function parseStoreBrowseItem(
  item: RawStoreBrowseItem,
  country: SteamCountry,
  requireName = false,
): SteamSearchHit | null {
  const appid = asInt(item.appid) ?? asInt(item.id)
  if (!appid || appid <= 0) return null
  if (item.success !== undefined && item.success !== 1) return null
  const rawName = nonEmptyStr(item.name)
  if (requireName && !rawName) return null

  const opt = item.best_purchase_option
  const finalCents = opt ? parseCentValue(opt.final_price_in_cents) : null
  const origRaw = opt ? parseCentValue(opt.original_price_in_cents) : null
  const isFree = item.is_free === true && (finalCents === null || finalCents === 0)
  const priceCents = isFree ? 0 : finalCents
  const originalCents = isFree ? 0 : (origRaw ?? finalCents)
  const rawDisc = asInt(opt?.discount_pct)
  const discountPct = isFree
    ? 0
    : rawDisc !== null && rawDisc >= 0 && rawDisc <= 100
      ? rawDisc
      : originalCents !== null && priceCents !== null && originalCents > 0 && priceCents < originalCents
        ? Math.round(((originalCents - priceCents) / originalCents) * 100)
        : 0

  return {
    appid,
    name: rawName ?? `App ${appid}`,
    priceCents,
    originalCents,
    discountPct,
    currency: countryCurrency(country),
    isFree,
  }
}

/** 校验并构造 Steam 代理地址（支持 `{url}` 占位符或自动追加 `?url=`；严格 SSRF、锚点与同源校验） */
export function applySteamProxy(
  targetUrl: string,
  proxyTemplate: string,
): { ok: true; url: string; proxied: boolean } | { ok: false; error: string } {
  const clean = proxyTemplate.trim()
  if (!clean) return { ok: true, url: targetUrl, proxied: false }
  if (clean.includes('#')) {
    return { ok: false, error: 'Steam 代理地址不能包含 # 锚点片段' }
  }

  const encoded = encodeURIComponent(targetUrl)
  if (clean.includes('{url}')) {
    const baseCheck = validateHttpUrl(clean.replace(/\{url\}/g, 'placeholder'))
    if (!baseCheck.ok) return { ok: false, error: `Steam 代理地址无效：${baseCheck.reason}` }
    const baseParsed = new URL(baseCheck.normalized)
    if (baseParsed.hash) return { ok: false, error: 'Steam 代理地址不能包含 # 锚点片段' }

    const finalCheck = validateHttpUrl(clean.replace(/\{url\}/g, encoded))
    if (!finalCheck.ok) return { ok: false, error: `Steam 代理地址无效：${finalCheck.reason}` }
    const finalParsed = new URL(finalCheck.normalized)
    if (finalParsed.hash) return { ok: false, error: 'Steam 代理地址不能包含 # 锚点片段' }
    if (finalParsed.origin !== baseParsed.origin) {
      return { ok: false, error: 'Steam 代理地址无效：{url} 占位符不能修改代理协议、主机或端口' }
    }
    return { ok: true, url: finalCheck.normalized, proxied: true }
  }

  const check = validateHttpUrl(clean)
  if (!check.ok) return { ok: false, error: `Steam 代理地址无效：${check.reason}` }
  if (new URL(check.normalized).hash) {
    return { ok: false, error: 'Steam 代理地址不能包含 # 锚点片段' }
  }
  const sep = check.normalized.includes('?') ? '&' : '?'
  return { ok: true, url: `${check.normalized}${sep}url=${encoded}`, proxied: true }
}

async function steamFetchJson<T>(
  targetUrl: string,
  options: { timeoutMs: number; steamProxyUrl?: string; signal?: AbortSignal; label: string },
): Promise<
  | { ok: true; data: T }
  | { ok: false; error: string; errorCode: 'UPSTREAM_ERROR' | 'SSRF_OR_INVALID_ADDRESS' }
> {
  const resolved = applySteamProxy(targetUrl, options.steamProxyUrl ?? '')
  if (!resolved.ok) return { ok: false, error: resolved.error, errorCode: 'SSRF_OR_INVALID_ADDRESS' }

  const res = await fetchJson<T>(resolved.url, {
    headers: STEAM_HEADERS,
    // 走自定义代理时禁用自动跟随重定向，避免代理返回 3xx 重定向至内网造成 SSRF
    ...(resolved.proxied ? { redirect: 'manual' } : {}),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    label: options.label,
  })
  if (res.ok) return { ok: true, data: res.data }
  if (resolved.proxied && res.status !== null && res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      error: `Steam 代理返回重定向（HTTP ${res.status}），已由 SSRF 防护拒绝跟随`,
      errorCode: 'SSRF_OR_INVALID_ADDRESS',
    }
  }
  return { ok: false, error: res.error, errorCode: 'UPSTREAM_ERROR' }
}

/**
 * 解析 ITAD 价格为与 Steam `appdetails` / `GetItems` 一致的「100× 主货币单位」整数：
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

function computeHistLowStatus(
  game: Pick<SteamGameRecord, 'priceCents' | 'originalCents' | 'discountPct' | 'histLowCents'>,
): HistLowStatus {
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

// ---------- ITAD Helpers (Direct to api.isthereanydeal.com, never proxied) ----------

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

/** 第三级兜底：通过 ITAD `POST /games/prices/v3?shops=61` 获取 Steam 现价与折扣（严格校验币种一致） */
async function fetchItadPrices(
  itadIds: readonly string[],
  apiKey: string,
  country: SteamCountry,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ entries: Map<string, ItadLivePriceEntry>; error?: string }> {
  const entries = new Map<string, ItadLivePriceEntry>()
  if (itadIds.length === 0 || !apiKey.trim()) return { entries }

  const expectedCur = countryCurrency(country)
  const url = `${ITAD_PRICES_URL}?key=${encodeURIComponent(apiKey.trim())}&country=${encodeURIComponent(country)}&shops=${STEAM_SHOP_ID}`
  const res = await fetchJson<unknown>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(itadIds),
    timeoutMs,
    signal,
    label: 'ITAD 现价接口返回',
  })
  if (!res.ok) return { entries, error: res.error }

  for (const rawItem of Array.isArray(res.data) ? res.data : []) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as {
      id?: unknown
      deals?: Array<{ shop?: { id?: unknown } | null; price?: unknown; regular?: unknown; cut?: unknown; storeLow?: unknown }>
    }
    const id = nonEmptyStr(item.id)
    if (!id || !Array.isArray(item.deals)) continue
    const steamDeal = item.deals.find((d) => d?.shop?.id === STEAM_SHOP_ID)
    if (!steamDeal) continue

    const cur = parseItadPriceCents(steamDeal.price)
    if (cur.cents === null || !cur.currency || cur.currency !== expectedCur) continue
    const reg = parseItadPriceCents(steamDeal.regular)
    const originalCents = reg.cents !== null && reg.currency === expectedCur ? reg.cents : cur.cents
    const low = parseItadPriceCents(steamDeal.storeLow)
    const storeLowCents = low.cents !== null && low.cents > 0 && low.currency === expectedCur ? low.cents : null
    const discountPct =
      asInt(steamDeal.cut) ??
      (originalCents > 0 && cur.cents < originalCents ? Math.round(((originalCents - cur.cents) / originalCents) * 100) : 0)

    entries.set(id, { priceCents: cur.cents, originalCents, discountPct, currency: expectedCur, storeLowCents })
  }
  return { entries }
}

async function searchViaItad(
  term: string,
  apiKey: string,
  country: SteamCountry,
  clock: DeadlineClock,
  signal?: AbortSignal,
): Promise<{ hits: SteamSearchHit[]; error?: string }> {
  throwIfAborted(signal)
  const remSearch = clock.remaining()
  if (remSearch <= 0) return { hits: [], error: `ITAD 搜索请求超时（总预算 ${clock.totalMs}ms 已耗尽）` }

  const searchUrl = `${ITAD_SEARCH_URL}?key=${encodeURIComponent(apiKey.trim())}&title=${encodeURIComponent(term)}&results=10`
  const searchRes = await fetchJson<unknown>(searchUrl, { timeoutMs: remSearch, signal, label: 'ITAD 搜索接口返回' })
  if (!searchRes.ok) return { hits: [], error: searchRes.error }

  const candidates: Array<{ id: string; title: string }> = []
  for (const raw of Array.isArray(searchRes.data) ? searchRes.data : []) {
    if (!raw || typeof raw !== 'object') continue
    const id = nonEmptyStr((raw as { id?: unknown }).id)
    const title = nonEmptyStr((raw as { title?: unknown }).title)
    if (id && title) candidates.push({ id, title })
  }
  if (candidates.length === 0) return { hits: [] }

  throwIfAborted(signal)
  const remMap = clock.remaining()
  if (remMap <= 0) return { hits: [], error: `ITAD Steam 映射超时（总预算 ${clock.totalMs}ms 已耗尽）` }

  const mapRes = await fetchJson<Record<string, unknown>>(ITAD_REVERSE_LOOKUP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(candidates.map((c) => c.id)),
    timeoutMs: remMap,
    signal,
    label: 'ITAD Steam 映射接口返回',
  })
  if (!mapRes.ok) return { hits: [], error: mapRes.error }

  const mapped: Array<{ itadId: string; appid: number; title: string }> = []
  for (const item of candidates) {
    const shopIds = mapRes.data[item.id]
    if (!Array.isArray(shopIds)) continue
    for (const sid of shopIds) {
      const m = typeof sid === 'string' ? sid.match(/^app\/(\d+)$/) : null
      if (!m) continue
      const appid = Number(m[1])
      if (Number.isSafeInteger(appid) && appid > 0) {
        mapped.push({ itadId: item.id, appid, title: item.title })
        break
      }
    }
  }
  if (mapped.length === 0) return { hits: [] }

  // 最佳努力批量补齐现价，剩余预算不足或 prices/v3 失败时仍照常返回候选列表
  throwIfAborted(signal)
  const remPrices = clock.remaining()
  const pricesRes =
    remPrices > 0
      ? await fetchItadPrices(mapped.map((m) => m.itadId), apiKey, country, remPrices, signal)
      : { entries: new Map<string, ItadLivePriceEntry>() }
  const defaultCur = countryCurrency(country)
  return {
    hits: mapped.map((m) => {
      const p = pricesRes.entries.get(m.itadId)
      return {
        appid: m.appid,
        name: m.title,
        priceCents: p?.priceCents ?? null,
        originalCents: p?.originalCents ?? null,
        discountPct: p?.discountPct ?? 0,
        currency: p?.currency ?? defaultCur,
        isFree: p !== undefined && p.priceCents === 0 && p.originalCents === 0 && p.discountPct === 0,
      }
    }),
  }
}

// ---------- Tier 1 / Tier 2 / Tier 3 Steam Search & Price Queries ----------

/** 三级容灾 Steam 搜索：1) api.steampowered.com 2) store.steampowered.com 3) ITAD（若已配置 Key），共享总截止时间 */
export async function searchSteamStore(
  term: string,
  country: SteamCountry,
  timeoutMs: number,
  options: { itadApiKey?: string; steamProxyUrl?: string; signal?: AbortSignal } = {},
): Promise<{ hits: SteamSearchHit[]; error?: string; errorCode?: SteamErrorCode }> {
  const { signal, steamProxyUrl } = options
  throwIfAborted(signal)

  const itadKey = (options.itadApiKey ?? '').trim()
  const hasItad = itadKey.length > 0
  const clock = createDeadline(timeoutMs)

  // Tier 1: 官方 Web API 网关（免 Key，绕开 store.steampowered.com 对 CF 节点的 403 拦截）
  const suggestInput = JSON.stringify({
    context: { language: 'schinese', country_code: country },
    search_term: term,
    max_results: 10,
    data_request: {},
    filters: { type_filters: { include_games: true, include_dlc: true } },
  })
  const tier1Timeout = clock.cap(Math.min(TIER1_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * (hasItad ? 0.45 : 0.6))))
  const tier1 = await steamFetchJson<{ response?: { store_items?: RawStoreBrowseItem[] } }>(
    `${STEAM_SUGGEST_URL}?input_json=${encodeURIComponent(suggestInput)}`,
    { timeoutMs: tier1Timeout, steamProxyUrl, signal, label: 'Steam 搜索网关返回' },
  )
  const tier1Resp = tier1.ok && isPlainObject(tier1.data) && isPlainObject(tier1.data.response) ? tier1.data.response : null
  if (tier1Resp && (tier1Resp.store_items === undefined || Array.isArray(tier1Resp.store_items))) {
    const items = (tier1Resp.store_items as RawStoreBrowseItem[] | undefined) ?? []
    const hits = items
      .map((item) => parseStoreBrowseItem(item, country, true))
      .filter((hit): hit is SteamSearchHit => hit !== null)
    return { hits }
  }
  if (!tier1.ok && tier1.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
    return { hits: [], error: tier1.error, errorCode: tier1.errorCode }
  }
  const tier1Err = tier1.ok ? 'Steam 搜索网关返回格式异常' : tier1.error

  // Tier 2: 传统商店搜索接口（携带标准浏览器请求头）
  throwIfAborted(signal)
  const remTier2 = clock.remaining()
  if (remTier2 <= 0) {
    return { hits: [], error: `${tier1Err}（总超时预算 ${clock.totalMs}ms 已耗尽）`, errorCode: 'UPSTREAM_ERROR' }
  }
  const tier2Timeout = hasItad ? Math.min(remTier2, TIER2_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * 0.35)) : remTier2
  const tier2 = await steamFetchJson<{ items?: Array<{ id?: unknown; name?: unknown; price?: RawPriceOverview | null }> }>(
    `${STEAM_STORE_SEARCH_URL}?term=${encodeURIComponent(term)}&l=schinese&cc=${encodeURIComponent(country)}`,
    { timeoutMs: tier2Timeout, steamProxyUrl, signal, label: 'Steam 商店搜索接口返回' },
  )
  if (tier2.ok && isPlainObject(tier2.data) && Array.isArray(tier2.data.items)) {
    const defaultCur = countryCurrency(country)
    const hits: SteamSearchHit[] = []
    for (const item of tier2.data.items) {
      const appid = asInt(item.id)
      const name = nonEmptyStr(item.name)
      if (!appid || appid <= 0 || !name) continue
      const initial = item.price ? asInt(item.price.initial) : null
      const final = item.price ? asInt(item.price.final) : null
      const currency = nonEmptyStr(item.price?.currency)?.toUpperCase() ?? defaultCur
      const discountPct =
        initial !== null && final !== null && initial > 0 && final < initial
          ? Math.round(((initial - final) / initial) * 100)
          : 0
      hits.push({ appid, name, priceCents: final, originalCents: initial, discountPct, currency, isFree: final === 0 && initial === 0 })
    }
    return { hits }
  }
  if (!tier2.ok && tier2.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
    return { hits: [], error: tier2.error, errorCode: tier2.errorCode }
  }
  const tier2Err = tier2.ok ? 'Steam 商店搜索接口返回格式异常' : tier2.error

  // Tier 3: ITAD 搜索 + Steam 映射（仅前两级均上游报错且配置了 ITAD Key 且尚有剩余预算时启用）
  if (hasItad) {
    throwIfAborted(signal)
    if (clock.remaining() > 0) {
      const tier3 = await searchViaItad(term, itadKey, country, clock, signal)
      if (!tier3.error) return { hits: tier3.hits }
    }
  }

  return { hits: [], error: `${tier1Err}；备用源：${tier2Err}`, errorCode: 'UPSTREAM_ERROR' }
}

async function fetchSteamSingleApp(
  appid: number,
  country: SteamCountry,
  timeoutMs: number,
  options: {
    steamProxyUrl?: string
    itadApiKey?: string
    cachedItadId?: string | null
    fallbackName?: string
    signal?: AbortSignal
    clock?: DeadlineClock
  } = {},
): Promise<
  | { detail: SteamAppDetail; resolvedItadId?: string; fallbackStoreLowCents?: number | null }
  | { detail: null; error: string; errorCode: SteamErrorCode }
> {
  const { signal, steamProxyUrl } = options
  throwIfAborted(signal)

  const itadKey = (options.itadApiKey ?? '').trim()
  const hasItad = itadKey.length > 0
  const clock = createDeadline(timeoutMs, options.clock)

  // Tier 1: api.steampowered.com IStoreBrowseService/GetItems/v1
  const browseInput = JSON.stringify({
    ids: [{ appid }],
    context: { language: 'schinese', country_code: country },
    data_request: {},
  })
  const tier1Timeout = clock.cap(Math.min(TIER1_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * (hasItad ? 0.45 : 0.6))))
  if (tier1Timeout <= 0) {
    return { detail: null, error: `Steam 详情查询超时（总预算 ${clock.totalMs}ms 已耗尽）`, errorCode: 'UPSTREAM_ERROR' }
  }
  const tier1 = await steamFetchJson<{ response?: { store_items?: RawStoreBrowseItem[] } }>(
    `${STEAM_BROWSE_ITEMS_URL}?input_json=${encodeURIComponent(browseInput)}`,
    { timeoutMs: tier1Timeout, steamProxyUrl, signal, label: 'Steam 详情网关返回' },
  )
  const tier1Resp = tier1.ok && isPlainObject(tier1.data) && isPlainObject(tier1.data.response) ? tier1.data.response : null
  if (tier1Resp && Array.isArray(tier1Resp.store_items)) {
    const items = tier1Resp.store_items as RawStoreBrowseItem[]
    const matched = items.find((it) => (asInt(it.appid) ?? asInt(it.id)) === appid)
    const parsed = matched ? parseStoreBrowseItem(matched, country) : null
    if (!parsed) {
      return { detail: null, error: `未找到 Steam AppID ${appid}（可能不存在或当前区域不可见）`, errorCode: 'NOT_FOUND' }
    }
    return { detail: parsed }
  }
  if (!tier1.ok && tier1.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
    return { detail: null, error: tier1.error, errorCode: tier1.errorCode }
  }
  const tier1Err = tier1.ok ? 'Steam 详情网关返回格式异常' : tier1.error

  // Tier 2: store.steampowered.com/api/appdetails
  throwIfAborted(signal)
  const remTier2 = clock.remaining()
  if (remTier2 <= 0) {
    return { detail: null, error: `${tier1Err}（总超时预算 ${clock.totalMs}ms 已耗尽）`, errorCode: 'UPSTREAM_ERROR' }
  }
  const tier2Timeout = hasItad ? Math.min(remTier2, TIER2_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * 0.35)) : remTier2
  const tier2 = await steamFetchJson<Record<string, RawAppDetailsEntry>>(
    `${STEAM_APP_DETAILS_URL}?appids=${appid}&cc=${encodeURIComponent(country)}&l=schinese`,
    { timeoutMs: tier2Timeout, steamProxyUrl, signal, label: 'Steam 详情接口返回' },
  )
  if (tier2.ok && isPlainObject(tier2.data)) {
    const entry = tier2.data[String(appid)]
    if (!entry || entry.success !== true || !entry.data || Array.isArray(entry.data)) {
      return { detail: null, error: `未找到 Steam AppID ${appid}（可能不存在或当前区域不可见）`, errorCode: 'NOT_FOUND' }
    }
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
    return {
      detail: { name, isFree, priceCents: isFree ? 0 : null, originalCents: isFree ? 0 : null, discountPct: 0, currency: defaultCur },
    }
  }
  if (!tier2.ok && tier2.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
    return { detail: null, error: tier2.error, errorCode: tier2.errorCode }
  }
  const tier2Err = tier2.ok ? 'Steam 详情接口返回格式异常' : tier2.error

  // Tier 3: ITAD prices/v3 兜底（仅前两级均上游报错且配置了 ITAD Key 且尚有剩余预算时启用）
  if (hasItad) {
    throwIfAborted(signal)
    let itadId = options.cachedItadId ?? null
    if (!itadId) {
      const remLookup = clock.remaining()
      if (remLookup > 0) {
        const lookup = await lookupItadIds([appid], remLookup, signal)
        itadId = lookup.ids.get(appid) ?? null
      }
    }
    if (itadId) {
      throwIfAborted(signal)
      const remPrices = clock.remaining()
      if (remPrices > 0) {
        const pricesRes = await fetchItadPrices([itadId], itadKey, country, remPrices, signal)
        const hit = pricesRes.entries.get(itadId)
        if (hit) {
          return {
            detail: {
              name: options.fallbackName || `App ${appid}`,
              isFree: hit.priceCents === 0 && hit.originalCents === 0 && hit.discountPct === 0,
              priceCents: hit.priceCents,
              originalCents: hit.originalCents,
              discountPct: hit.discountPct,
              currency: hit.currency,
            },
            resolvedItadId: itadId,
            fallbackStoreLowCents: hit.storeLowCents,
          }
        }
      }
    }
  }

  return { detail: null, error: `${tier1Err}；备用源：${tier2Err}`, errorCode: 'UPSTREAM_ERROR' }
}

async function fetchSteamBatchPrices(
  appids: readonly number[],
  country: SteamCountry,
  timeoutMs: number,
  options: {
    steamProxyUrl?: string
    itadApiKey?: string
    itadIdByApp: Map<number, string>
    budget: SubrequestBudget
    reserveForUpsert: number
  },
): Promise<{ prices: Map<number, SteamBatchPrice>; itadLookedUp?: boolean; error?: string; errorCode?: SteamErrorCode }> {
  const prices = new Map<number, SteamBatchPrice>()
  if (appids.length === 0) return { prices }

  const { steamProxyUrl, budget, reserveForUpsert } = options
  const itadKey = (options.itadApiKey ?? '').trim()
  const hasItad = itadKey.length > 0
  const clock = createDeadline(timeoutMs)

  // Tier 1: api.steampowered.com IStoreBrowseService/GetItems/v1（1 次批量请求查最多 50 款）
  const browseInput = JSON.stringify({
    ids: appids.map((appid) => ({ appid })),
    context: { language: 'schinese', country_code: country },
    data_request: {},
  })
  budget.charge(1)
  const tier1Timeout = clock.cap(Math.min(TIER1_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * (hasItad ? 0.45 : 0.6))))
  const tier1 = await steamFetchJson<{ response?: { store_items?: RawStoreBrowseItem[] } }>(
    `${STEAM_BROWSE_ITEMS_URL}?input_json=${encodeURIComponent(browseInput)}`,
    { timeoutMs: tier1Timeout, steamProxyUrl, label: 'Steam 批量网关返回' },
  )
  const tier1Resp = tier1.ok && isPlainObject(tier1.data) && isPlainObject(tier1.data.response) ? tier1.data.response : null
  if (tier1Resp && Array.isArray(tier1Resp.store_items)) {
    const items = tier1Resp.store_items as RawStoreBrowseItem[]
    for (const raw of items) {
      const parsed = parseStoreBrowseItem(raw, country)
      if (parsed) {
        prices.set(parsed.appid, {
          priceCents: parsed.priceCents,
          originalCents: parsed.originalCents,
          discountPct: parsed.discountPct,
          currency: parsed.currency,
        })
      }
    }
    return { prices }
  }
  if (!tier1.ok && tier1.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
    return { prices, error: tier1.error, errorCode: tier1.errorCode }
  }
  const tier1Err = tier1.ok ? 'Steam 批量网关返回格式异常' : tier1.error

  // Tier 2: store.steampowered.com/api/appdetails?filters=price_overview（受预算与剩余超时保护）
  const remTier2 = clock.remaining()
  if (remTier2 > 0 && budget.canReserve(1 + reserveForUpsert)) {
    budget.charge(1)
    const tier2Timeout = hasItad ? Math.min(remTier2, TIER2_FALLBACK_CAP_MS, Math.ceil(clock.totalMs * 0.35)) : remTier2
    const tier2 = await steamFetchJson<Record<string, RawAppDetailsEntry>>(
      `${STEAM_APP_DETAILS_URL}?appids=${appids.join(',')}&cc=${encodeURIComponent(country)}&l=schinese&filters=price_overview`,
      { timeoutMs: tier2Timeout, steamProxyUrl, label: 'Steam 批量价格接口返回' },
    )
    if (tier2.ok && isPlainObject(tier2.data)) {
      const defaultCur = countryCurrency(country)
      for (const appid of appids) {
        const entry = tier2.data[String(appid)]
        if (!entry || entry.success !== true) continue
        const po = entry.data && !Array.isArray(entry.data) ? entry.data.price_overview : undefined
        prices.set(
          appid,
          !po || typeof po !== 'object'
            ? { priceCents: null, originalCents: null, discountPct: 0, currency: defaultCur }
            : {
                priceCents: asInt(po.final),
                originalCents: asInt(po.initial),
                discountPct: asInt(po.discount_percent) ?? 0,
                currency: nonEmptyStr(po.currency)?.toUpperCase() ?? defaultCur,
              },
        )
      }
      return { prices }
    }
    if (!tier2.ok && tier2.errorCode === 'SSRF_OR_INVALID_ADDRESS') {
      return { prices, error: tier2.error, errorCode: tier2.errorCode }
    }
  }

  // Tier 3: ITAD prices/v3 兜底（受预算与剩余超时保护）
  let itadLookedUp = false
  if (hasItad && clock.remaining() > 0 && budget.canReserve(1 + reserveForUpsert)) {
    const missing = appids.filter((id) => !options.itadIdByApp.has(id))
    if (missing.length > 0 && clock.remaining() > 0 && budget.canReserve(2 + reserveForUpsert)) {
      budget.charge(1)
      itadLookedUp = true
      const lookup = await lookupItadIds(missing, clock.remaining())
      for (const [appid, itadId] of lookup.ids) options.itadIdByApp.set(appid, itadId)
    }
    const targetItadIds = appids.map((id) => options.itadIdByApp.get(id)).filter((id): id is string => Boolean(id))
    if (targetItadIds.length > 0 && clock.remaining() > 0 && budget.canReserve(1 + reserveForUpsert)) {
      budget.charge(1)
      const itadRes = await fetchItadPrices(targetItadIds, itadKey, country, clock.remaining())
      if (!itadRes.error) {
        for (const appid of appids) {
          const itadId = options.itadIdByApp.get(appid)
          const hit = itadId ? itadRes.entries.get(itadId) : undefined
          if (hit) {
            prices.set(appid, {
              priceCents: hit.priceCents,
              originalCents: hit.originalCents,
              discountPct: hit.discountPct,
              currency: hit.currency,
              storeLowCents: hit.storeLowCents,
            })
          }
        }
        return { prices, ...(itadLookedUp ? { itadLookedUp: true } : {}) }
      }
    }
  }

  return { prices, ...(itadLookedUp ? { itadLookedUp: true } : {}), error: tier1Err, errorCode: 'UPSTREAM_ERROR' }
}

/** 查询单个 Steam 游戏完整价格与史低数据，并更新 D1 缓存 */
export async function fetchSteamPriceCard(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'logger'>,
  appid: number,
  options: { country?: SteamCountry; knownName?: string; signal?: AbortSignal; now?: number } = {},
): Promise<
  | { card: SteamPriceCardData; error?: never; errorCode?: never }
  | { card: null; error: string; errorCode: SteamErrorCode }
> {
  throwIfAborted(options.signal)
  const country = options.country ?? ctx.config.steam_country ?? DEFAULT_CONFIG.steam_country
  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const now = options.now ?? Date.now()
  const itadKey = (ctx.config.itad_api_key ?? '').trim()
  const clock = createDeadline(timeoutMs)

  const cached = await getSteamGameCache(ctx.db, country, appid)
  const liveRes = await fetchSteamSingleApp(appid, country, timeoutMs, {
    steamProxyUrl: ctx.config.steam_proxy_url,
    itadApiKey: itadKey,
    cachedItadId: cached?.itadId ?? null,
    fallbackName: options.knownName || cached?.name,
    signal: options.signal,
    clock,
  })
  if (!liveRes.detail) {
    return { card: null, error: liveRes.error, errorCode: liveRes.errorCode }
  }

  const detail = liveRes.detail
  let itadId = liveRes.resolvedItadId ?? cached?.itadId ?? null
  let itadHit: ItadStoreLowEntry | undefined
  let itadError: string | undefined

  if (itadKey && !detail.isFree) {
    if (!itadId) {
      const remLookup = clock.remaining()
      if (remLookup <= 0) {
        itadError = `请求超时（总预算 ${clock.totalMs}ms 已耗尽）`
      } else {
        const lookup = await lookupItadIds([appid], remLookup, options.signal)
        if (lookup.error) {
          itadError = lookup.error
          ctx.logger.warn('ITAD ID 映射失败，降级显示 Steam 现价', { appid, error: lookup.error })
        } else {
          itadId = lookup.ids.get(appid) ?? null
        }
      }
    }
    if (itadId) {
      const remLow = clock.remaining()
      if (remLow <= 0) {
        itadError = `请求超时（总预算 ${clock.totalMs}ms 已耗尽）`
      } else {
        const storeLow = await fetchItadStoreLow([itadId], itadKey, country, remLow, options.signal)
        if (storeLow.error) {
          itadError = storeLow.error
          ctx.logger.warn('ITAD 史低查询失败，降级显示 Steam 现价', { appid, itadId, error: storeLow.error })
        } else {
          itadHit = storeLow.entries.get(itadId)
        }
      }
    }
    if (!itadHit && liveRes.fallbackStoreLowCents != null) {
      itadHit = { histLowCents: liveRes.fallbackStoreLowCents, histLowAt: null, currency: detail.currency }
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
  for (const key of allCacheKeys
    .sort((a, b) => (cachedMap.get(a)?.updatedAt ?? 0) - (cachedMap.get(b)?.updatedAt ?? 0))
    .slice(0, MAX_STEAM_POLL_GAMES)) {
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

    const itadIdByApp = new Map<number, string>()
    for (const item of group) {
      const id = cachedMap.get(item.cacheKey)?.itadId
      if (id) itadIdByApp.set(item.appid, id)
    }

    const batchRes = await fetchSteamBatchPrices(
      group.map((g) => g.appid),
      country,
      timeoutMs,
      {
        steamProxyUrl: ctx.config.steam_proxy_url,
        itadApiKey: itadKey,
        itadIdByApp,
        budget,
        reserveForUpsert: upsertCost,
      },
    )
    if (batchRes.error) {
      ctx.logger.warn('Steam 批量轮询价格失败', { country, count: group.length, error: batchRes.error })
      if (batchRes.errorCode === 'SSRF_OR_INVALID_ADDRESS') break
      continue
    }

    if (itadKey && !batchRes.itadLookedUp) {
      const missingItad = group.map((g) => g.appid).filter((id) => !itadIdByApp.has(id))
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
      const itadHit =
        (itadId ? itadStoreLow.get(itadId) : undefined) ??
        (live.storeLowCents != null ? { histLowCents: live.storeLowCents, histLowAt: null, currency: live.currency } : undefined)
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
        itadHit,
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
  const alerts: Array<{
    subKey: string
    scene: SteamSubscription['scene']
    targetId: string
    failCount: number
    message: string
    priceCents: number
    logMeta: Record<string, unknown>
  }> = []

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
