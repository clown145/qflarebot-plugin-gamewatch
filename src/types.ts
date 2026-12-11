import type { JsonSchema, Scene } from '@qqbot/sdk'

export type SteamCountry = 'CN' | 'HK' | 'TW' | 'US' | 'JP'
export type SteamSubMode = 'any_sale' | 'hist_low' | 'target_price'
export type ServerType = 'mc_java' | 'mc_bedrock' | 'steam' | 'http' | 'probe'
export type ServerEventFlag = 'status' | 'join' | 'empty'
export type ChatScene = 'group' | 'c2c' | 'guild' | 'guild_dm'

export interface Config {
  steam_country: SteamCountry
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
  idempotencyKey: string | null
  createdAt: number
}

export interface SteamSearchSession {
  id: string
  country: SteamCountry
  query: string
  ownerId: string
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
  serverName: string | null
  latencyMs: number | null
  httpStatus: number | null
  note?: string
  error?: string
  source?: string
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
  eventsMask: string
  lastAnnouncedOnline: boolean | null
  lastAnnouncedOccupied: boolean | null
  failCount: number
  paused: boolean
  createdBy: string
  idempotencyKey: string | null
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
 * 为 Workers 免费版 50 子请求硬上限预留充足框架余量（默认软预算 32，主动推送上限 8）。
 */
export class SubrequestBudget {
  private used: number
  readonly limit: number
  private sends = 0
  readonly maxSends: number

  constructor(limit = MAX_SUBREQUESTS_PER_TICK, maxSends = MAX_PROACTIVE_SENDS_PER_TICK, initialUsed = 0) {
    this.limit = limit
    this.maxSends = maxSends
    this.used = initialUsed
  }

  get spent(): number {
    return this.used
  }

  get sendsUsed(): number {
    return this.sends
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used)
  }

  canSpend(cost = 1): boolean {
    return this.used + cost <= this.limit
  }

  spend(cost = 1): boolean {
    if (this.used + cost > this.limit) return false
    this.used += cost
    return true
  }

  canSendMessage(totalCost = 3): boolean {
    return this.sends < this.maxSends && this.used + totalCost <= this.limit
  }

  recordSendMessage(totalCost = 3): void {
    this.sends += 1
    this.used += totalCost
  }
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name !== 'AbortError') {
      const wrapped = new Error(reason.message || '请求已取消')
      wrapped.name = 'AbortError'
      return wrapped
    }
    return reason
  }
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason : '请求已取消或超时')
  err.name = 'AbortError'
  return err
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }
}

const VALID_COUNTRIES: readonly SteamCountry[] = ['CN', 'HK', 'TW', 'US', 'JP']

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(num)))
}

export function normalizeCountry(value: unknown, fallback: SteamCountry = 'CN'): SteamCountry {
  const up = String(value ?? '')
    .trim()
    .toUpperCase()
  return (VALID_COUNTRIES as readonly string[]).includes(up) ? (up as SteamCountry) : fallback
}

export function countryCurrency(country: SteamCountry): string {
  switch (country) {
    case 'CN':
      return 'CNY'
    case 'HK':
      return 'HKD'
    case 'TW':
      return 'TWD'
    case 'US':
      return 'USD'
    case 'JP':
      return 'JPY'
  }
}

export function formatPriceCents(cents: number | null, currency = 'CNY'): string {
  if (cents === null) return '暂无定价'
  if (cents <= 0) return '免费'
  const code = currency.toUpperCase()
  const amount = cents / 100
  const formatted = Number.isInteger(amount) || code === 'JPY' ? String(Math.round(amount)) : amount.toFixed(2)
  switch (code) {
    case 'CNY':
      return `¥${formatted}`
    case 'HKD':
      return `HK$${formatted}`
    case 'TWD':
      return `NT$${formatted}`
    case 'USD':
      return `$${formatted}`
    case 'JPY':
      return `JP¥${formatted}`
    default:
      return `${code} ${formatted}`
  }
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

export function parseServerType(raw: string | undefined): ServerType | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  switch (normalized) {
    case 'mc':
    case 'java':
    case 'je':
    case 'mc_java':
    case 'mcje':
      return 'mc_java'
    case 'be':
    case 'bedrock':
    case 'mc_bedrock':
    case 'mcbe':
      return 'mc_bedrock'
    case 'steam':
    case 'source':
    case 'a2s':
      return 'steam'
    case 'http':
    case 'https':
    case 'web':
      return 'http'
    case 'probe':
    case 'gamedig':
      return 'probe'
    default:
      return null
  }
}

export function serverTypeLabel(type: ServerType): string {
  switch (type) {
    case 'mc_java':
      return 'MC Java'
    case 'mc_bedrock':
      return 'MC Bedrock'
    case 'steam':
      return 'Steam'
    case 'http':
      return 'HTTP'
    case 'probe':
      return 'Probe'
  }
}

const VALID_EVENTS: readonly ServerEventFlag[] = ['status', 'join', 'empty']

export function normalizeEvents(events: readonly string[] | string | undefined): {
  ok: true
  events: ServerEventFlag[]
  mask: string
} | { ok: false; invalid: string[] } {
  const rawList =
    events === undefined
      ? ['status', 'join']
      : typeof events === 'string'
        ? events
            .split(/[,，\s]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : events.map((s) => s.trim().toLowerCase()).filter(Boolean)

  if (rawList.length === 0) {
    return { ok: true, events: ['status', 'join'], mask: 'status,join' }
  }

  const invalid: string[] = []
  const picked = new Set<ServerEventFlag>()
  for (const item of rawList) {
    if (item === 'status' || item === '状态' || item === '上下线') {
      picked.add('status')
    } else if (item === 'join' || item === '上线' || item === '有人') {
      picked.add('join')
    } else if (item === 'empty' || item === '空服' || item === '下线') {
      picked.add('empty')
    } else if (item === 'all' || item === '全部') {
      picked.add('status')
      picked.add('join')
      picked.add('empty')
    } else {
      invalid.push(item)
    }
  }

  if (invalid.length > 0) return { ok: false, invalid }
  const ordered = VALID_EVENTS.filter((flag) => picked.has(flag))
  return { ok: true, events: ordered, mask: ordered.join(',') }
}

export function parseEventsMask(mask: string): ServerEventFlag[] {
  const res = normalizeEvents(mask)
  return res.ok ? res.events : ['status', 'join']
}

export function makeProbeKey(serverType: ServerType, normalizedAddress: string): string {
  if (serverType === 'http') {
    return `${serverType}:${normalizedAddress}`
  }
  return `${serverType}:${normalizedAddress.toLowerCase()}`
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
  for (const byte of bytes) {
    out += ID_ALPHABET[byte % ID_ALPHABET.length]
  }
  return out
}

/** 带超时的 fetch 封装，同时传播外部 AbortSignal（如 Agent 工具取消/超时） */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  throwIfAborted(externalSignal)

  const safeTimeout = clampInt(timeoutMs, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`请求超时（>${safeTimeout}ms）`))
  }, safeTimeout)

  const onExternalAbort = () => {
    controller.abort(createAbortError(externalSignal?.reason))
  }
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err) {
    if (externalSignal?.aborted) {
      throw createAbortError(externalSignal.reason)
    }
    if (timedOut) {
      throw new Error(`请求超时（>${safeTimeout}ms）`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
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
