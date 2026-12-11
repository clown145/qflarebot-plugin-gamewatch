import type { JsonSchema, Scene } from '@qqbot/sdk'

export type SteamCountry = 'CN' | 'HK' | 'TW' | 'US' | 'JP'
export type SteamSubMode = 'any_sale' | 'hist_low' | 'target_price'
export type ServerType = 'mc_java' | 'mc_bedrock' | 'steam' | 'http' | 'probe'
export type ServerEventFlag = 'status' | 'join' | 'empty'
export type ChatScene = 'group' | 'c2c' | 'guild' | 'guild_dm'

export interface Config {
  steam_country: SteamCountry
  steam_proxy_url: string
  itad_api_key: string
  steam_web_api_key: string
  custom_probe_url: string
  custom_probe_token: string
  steam_poll_minutes: number
  server_poll_minutes: number
  max_subs_per_target: number
  notify_cooldown_hours: number
  request_timeout_ms: number
}

export const DEFAULT_CONFIG: Config = {
  steam_country: 'CN',
  steam_proxy_url: '',
  itad_api_key: '',
  steam_web_api_key: '',
  custom_probe_url: '',
  custom_probe_token: '',
  steam_poll_minutes: 60,
  server_poll_minutes: 5,
  max_subs_per_target: 20,
  notify_cooldown_hours: 24,
  request_timeout_ms: 6000,
}

export const CONFIG_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    steam_country: {
      type: 'string',
      title: 'Steam 商店区域',
      description: '查询和订阅 Steam 价格时使用的商店国家/地区代码。',
      enum: ['CN', 'HK', 'TW', 'US', 'JP'],
      default: DEFAULT_CONFIG.steam_country,
    },
    steam_proxy_url: {
      type: 'string',
      title: 'Steam API 反向代理地址',
      description:
        '选填，留空默认直连 Steam 官方 API 网关（`api.steampowered.com`）。若特定 Cloudflare 节点仍被拦截，可填写公网 `http(s)://` 代理模板（支持 `{url}` 占位符，或自动追加 `?url=` 参数）。',
      default: DEFAULT_CONFIG.steam_proxy_url,
    },
    itad_api_key: {
      type: 'string',
      title: 'IsThereAnyDeal API Key',
      description:
        '选填，用于查询精确 Steam 历史最低价（可在 [IsThereAnyDeal](https://isthereanydeal.com/apps/my/) 免费申请）。留空则使用 Steam 官服现价与本地追踪最低价。',
      writeOnly: true,
      default: DEFAULT_CONFIG.itad_api_key,
    },
    steam_web_api_key: {
      type: 'string',
      title: 'Steam Web API Key',
      description:
        '选填，用于通过 HTTPS 查询 Steam 游戏服实时在线人数与地图（可在 [Steam Dev](https://steamcommunity.com/dev/apikey) 申请）。留空时降级为免密钥可达性查询。',
      writeOnly: true,
      default: DEFAULT_CONFIG.steam_web_api_key,
    },
    custom_probe_url: {
      type: 'string',
      title: '自定义游戏服 HTTP Probe 地址',
      description: '选填，供自建 GameDig HTTP 桥接服务查询 UDP 游戏服（需公网 http/https 地址）。',
      default: DEFAULT_CONFIG.custom_probe_url,
    },
    custom_probe_token: {
      type: 'string',
      title: 'Probe 鉴权 Token',
      description: '选填，配置了自定义 HTTP Probe 地址时，请求将附带 `Authorization: Bearer <token>` 请求头。',
      writeOnly: true,
      default: DEFAULT_CONFIG.custom_probe_token,
    },
    steam_poll_minutes: {
      type: 'integer',
      title: 'Steam 订阅轮询间隔（分钟）',
      description: '定时任务合并批量查询 Steam 订阅价格的间隔。',
      minimum: 15,
      maximum: 720,
      default: DEFAULT_CONFIG.steam_poll_minutes,
    },
    server_poll_minutes: {
      type: 'integer',
      title: '游戏服状态轮询间隔（分钟）',
      description: '定时任务轮询已订阅游戏服在线状态与人数的间隔。',
      minimum: 2,
      maximum: 60,
      default: DEFAULT_CONFIG.server_poll_minutes,
    },
    max_subs_per_target: {
      type: 'integer',
      title: '单会话最大订阅数',
      description: '每个群聊或单聊允许订阅的上限（Steam 订阅与游戏服订阅分别计数）。',
      minimum: 1,
      maximum: 100,
      default: DEFAULT_CONFIG.max_subs_per_target,
    },
    notify_cooldown_hours: {
      type: 'integer',
      title: 'Steam 新促销提醒冷却时间（小时）',
      description: '同一轮折扣只推送一次（若再降价则立即提醒）；折扣结束后的冷却期内不因短暂波动重复推送。',
      minimum: 1,
      maximum: 168,
      default: DEFAULT_CONFIG.notify_cooldown_hours,
    },
    request_timeout_ms: {
      type: 'integer',
      title: '外部 API 请求超时（毫秒）',
      description: '单次外部 HTTP 查询的超时上限。',
      minimum: 1500,
      maximum: 15000,
      default: DEFAULT_CONFIG.request_timeout_ms,
    },
  },
}

export interface SteamSearchHit {
  appid: number
  name: string
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  isFree: boolean
}

export type HistLowStatus = 'new_low' | 'match_low' | 'above_low' | 'unknown'

export interface SteamGameRecord {
  cacheKey: string
  appid: number
  country: SteamCountry
  name: string
  itadId: string | null
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  histLowCents: number | null
  histLowAt: number | null
  seenLowCents: number | null
  updatedAt: number
}

export interface SteamPriceCardData {
  appid: number
  country: SteamCountry
  name: string
  isFree: boolean
  priceCents: number | null
  originalCents: number | null
  discountPct: number
  currency: string
  histLowCents: number | null
  histLowAt: number | null
  seenLowCents: number | null
  histLowStatus: HistLowStatus
  itadConfigured: boolean
  itadError?: string
  storeUrl: string
}

export interface SteamSubscription {
  subKey: string
  scene: ChatScene
  targetId: string
  appid: number
  country: SteamCountry
  gameName: string
  mode: SteamSubMode
  targetCents: number | null
  lastNotifiedCents: number | null
  lastNotifiedAt: number | null
  failCount: number
  paused: boolean
  createdBy: string
  createdAt: number
}

export interface SteamSearchSession {
  id: string
  country: SteamCountry
  query: string
  hits: SteamSearchHit[]
  createdAt: number
}

export interface ServerProbeResult {
  serverType: ServerType
  address: string
  probeKey: string
  online: boolean
  playersOnline: number | null
  playersMax: number | null
  samplePlayers: string[]
  version: string | null
  motd: string | null
  map: string | null
  latencyMs: number | null
  httpStatus: number | null
  note?: string
  error?: string
}

export interface ServerStateRecord {
  probeKey: string
  serverType: ServerType
  address: string
  online: boolean
  failStreak: number
  playersOnline: number | null
  playersMax: number | null
  version: string | null
  motd: string | null
  samplePlayers: string[]
  lastCheckedAt: number
}

export interface ServerSubscription {
  subKey: string
  scene: ChatScene
  targetId: string
  alias: string
  serverType: ServerType
  address: string
  probeKey: string
  events: ServerEventFlag[]
  lastAnnouncedOnline: boolean | null
  lastAnnouncedOccupied: boolean | null
  failCount: number
  paused: boolean
  createdBy: string
  createdAt: number
}

export const MAX_PUSH_FAILURES = 5
export const MAX_STEAM_POLL_GAMES = 50
export const MAX_SERVER_POLL_PER_TICK = 8
export const MAX_SUBREQUESTS_PER_TICK = 32
export const MAX_PROACTIVE_SENDS_PER_TICK = 8
export const SESSION_TTL_MS = 30 * 60_000
export const CLEANUP_INTERVAL_MS = 30 * 60_000
export const IDEM_TTL_MS = 24 * 3600_000

/**
 * 单次定时任务子请求预算追踪器：
 * - `tryReserve(cost)` 在发起可选工作前检查并预留额度；
 * - `charge(cost)` 对已执行工作无条件记账，防止内部计数漂移低估实际子请求数；
 * - `tryReserveSend(cost)` 同时受推送条数上限与子请求上限双重约束。
 */
export class SubrequestBudget {
  private used: number
  private sends = 0

  constructor(
    private readonly limit = MAX_SUBREQUESTS_PER_TICK,
    private readonly maxSends = MAX_PROACTIVE_SENDS_PER_TICK,
    initialUsed = 0,
  ) {
    this.used = initialUsed
  }

  canReserve(cost = 1): boolean {
    return this.used + cost <= this.limit
  }

  tryReserve(cost = 1): boolean {
    if (this.used + cost > this.limit) return false
    this.used += cost
    return true
  }

  charge(cost = 1): void {
    if (cost > 0) this.used += cost
  }

  tryReserveSend(sendCost = 2): boolean {
    if (this.sends >= this.maxSends || this.used + sendCost > this.limit) return false
    this.sends += 1
    this.used += sendCost
    return true
  }
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason
    const wrapped = new Error(reason.message || '请求已取消')
    wrapped.name = 'AbortError'
    return wrapped
  }
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason : '请求已取消或超时')
  err.name = 'AbortError'
  return err
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal.reason)
}

export function nonEmptyStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function asInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null
}

export function asNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.trunc(num))) : fallback
}

const COUNTRY_CURRENCY: Record<SteamCountry, string> = {
  CN: 'CNY',
  HK: 'HKD',
  TW: 'TWD',
  US: 'USD',
  JP: 'JPY',
}

const CURRENCY_PREFIX: Record<string, string> = {
  CNY: '¥',
  HKD: 'HK$',
  TWD: 'NT$',
  USD: '$',
  JPY: 'JP¥',
}

export function normalizeCountry(value: unknown, fallback: SteamCountry = 'CN'): SteamCountry {
  const up = String(value ?? '').trim().toUpperCase()
  return up in COUNTRY_CURRENCY ? (up as SteamCountry) : fallback
}

export function countryCurrency(country: SteamCountry): string {
  return COUNTRY_CURRENCY[country]
}

export function formatPriceCents(cents: number | null, currency = 'CNY'): string {
  if (cents === null) return '暂无定价'
  if (cents <= 0) return '免费'
  const code = currency.toUpperCase()
  const amount = cents / 100
  const formatted = Number.isInteger(amount) || code === 'JPY' ? String(Math.round(amount)) : amount.toFixed(2)
  const prefix = CURRENCY_PREFIX[code]
  return prefix ? `${prefix}${formatted}` : `${code} ${formatted}`
}

export function formatDateUtc8(timestampMs: number | null): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs) || timestampMs <= 0) return null
  return new Date(timestampMs + 8 * 3600_000).toISOString().slice(0, 10)
}

export function steamStoreUrl(appid: number): string {
  return `https://store.steampowered.com/app/${appid}`
}

export function isValidChatScene(scene: Scene | string): scene is ChatScene {
  return scene === 'group' || scene === 'c2c' || scene === 'guild' || scene === 'guild_dm'
}

const SERVER_TYPE_ALIASES: Record<string, ServerType> = {
  mc: 'mc_java',
  java: 'mc_java',
  je: 'mc_java',
  mc_java: 'mc_java',
  mcje: 'mc_java',
  be: 'mc_bedrock',
  bedrock: 'mc_bedrock',
  mc_bedrock: 'mc_bedrock',
  mcbe: 'mc_bedrock',
  steam: 'steam',
  source: 'steam',
  a2s: 'steam',
  http: 'http',
  https: 'http',
  web: 'http',
  probe: 'probe',
  gamedig: 'probe',
}

const SERVER_TYPE_LABELS: Record<ServerType, string> = {
  mc_java: 'MC Java',
  mc_bedrock: 'MC Bedrock',
  steam: 'Steam',
  http: 'HTTP',
  probe: 'Probe',
}

export function parseServerType(raw: string | undefined): ServerType | null {
  return raw ? (SERVER_TYPE_ALIASES[raw.trim().toLowerCase()] ?? null) : null
}

export function serverTypeLabel(type: ServerType): string {
  return SERVER_TYPE_LABELS[type]
}

const VALID_EVENTS: readonly ServerEventFlag[] = ['status', 'join', 'empty']
const EVENT_ALIASES: Record<string, readonly ServerEventFlag[]> = {
  status: ['status'],
  状态: ['status'],
  上下线: ['status'],
  join: ['join'],
  上线: ['join'],
  有人: ['join'],
  empty: ['empty'],
  空服: ['empty'],
  下线: ['empty'],
  all: ['status', 'join', 'empty'],
  全部: ['status', 'join', 'empty'],
}

export function normalizeEvents(events: readonly string[] | string | undefined):
  | { ok: true; events: ServerEventFlag[] }
  | { ok: false; invalid: string[] } {
  const rawList =
    events === undefined
      ? ['status', 'join']
      : (typeof events === 'string' ? events.split(/[,，\s]+/) : events)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)

  if (rawList.length === 0) return { ok: true, events: ['status', 'join'] }

  const invalid: string[] = []
  const picked = new Set<ServerEventFlag>()
  for (const item of rawList) {
    const mapped = EVENT_ALIASES[item]
    if (!mapped) invalid.push(item)
    else for (const flag of mapped) picked.add(flag)
  }
  if (invalid.length > 0) return { ok: false, invalid }
  return { ok: true, events: VALID_EVENTS.filter((flag) => picked.has(flag)) }
}

export function parseEventsMask(mask: string): ServerEventFlag[] {
  const res = normalizeEvents(mask)
  return res.ok ? res.events : ['status', 'join']
}

export function makeProbeKey(serverType: ServerType, normalizedAddress: string): string {
  return `${serverType}:${serverType === 'http' ? normalizedAddress : normalizedAddress.toLowerCase()}`
}

export function makeSteamSubKey(scene: ChatScene, targetId: string, appid: number): string {
  return `${scene}:${targetId}:${appid}`
}

export function makeServerSubKey(scene: ChatScene, targetId: string, alias: string): string {
  return `${scene}:${targetId}:${alias.trim().toLowerCase()}`
}

export function makeSteamCacheKey(country: SteamCountry, appid: number): string {
  return `${country}:${appid}`
}

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

export function generateShortId(length = 8): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  let out = ''
  for (const byte of bytes) out += ID_ALPHABET[byte % ID_ALPHABET.length]
  return out
}

/** 限制并发执行异步任务，避免触及 Workers 同时 6 连接上限 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}
