import type { PluginContext } from '@qqbot/sdk'
import {
  formatServerEmptyAlert,
  formatServerJoinAlert,
  formatServerOfflineAlert,
  formatServerRecoveredAlert,
} from './cards.js'
import { cancelBody, fetchJson, readBoundedText, sendAlertBatch, withFetchTimeout } from './http.js'
import { validateHostPort, validateHttpUrl, type SsrfValidationResult } from './ssrf.js'
import {
  applyServerSubUpdates,
  getServerStatesBatch,
  listActiveServerSubsByProbeKeys,
  listDueServerProbes,
  upsertServerStates,
  type ServerSubAnnouncementUpdate,
} from './store.js'
import {
  asNonNegInt,
  clampInt,
  createAbortError,
  DEFAULT_CONFIG,
  makeProbeKey,
  mapWithConcurrency,
  MAX_SERVER_POLL_PER_TICK,
  nonEmptyStr,
  SubrequestBudget,
  throwIfAborted,
  type Config,
  type ServerProbeResult,
  type ServerStateRecord,
  type ServerSubscription,
  type ServerType,
} from './types.js'

const MCSTATUS_JAVA_URL = 'https://api.mcstatus.io/v2/status/java/'
const MCSTATUS_BEDROCK_URL = 'https://api.mcstatus.io/v2/status/bedrock/'
const MCSRVSTAT_JAVA_URL = 'https://api.mcsrvstat.us/3/'
const MCSRVSTAT_BEDROCK_URL = 'https://api.mcsrvstat.us/bedrock/3/'
const STEAM_GET_SERVER_LIST_URL = 'https://api.steampowered.com/IGameServersService/GetServerList/v1/'
const STEAM_SERVERS_AT_ADDR_URL = 'https://api.steampowered.com/ISteamApps/GetServersAtAddress/v1/'

const MAX_HTTP_BODY_BYTES = 64 * 1024
const MAX_REDIRECT_HOPS = 2
const PROBE_CONCURRENCY = 4

function stripMcFormatting(text: string): string {
  return text
    .replace(/§[0-9a-fk-orx]/gi, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ')
}

function extractPlayerNames(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const names: string[] = []
  for (const item of list) {
    const raw =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? nonEmptyStr((item as { name_clean?: unknown }).name_clean) ??
            nonEmptyStr((item as { name?: unknown }).name) ??
            nonEmptyStr((item as { name_raw?: unknown }).name_raw)
          : null
    const clean = raw ? stripMcFormatting(raw) : ''
    if (clean) names.push(clean)
    if (names.length >= 20) break
  }
  return names
}

function extractMotd(motd: unknown): string | null {
  if (!motd) return null
  if (typeof motd === 'string') return stripMcFormatting(motd) || null
  if (Array.isArray(motd)) {
    return motd.filter((x): x is string => typeof x === 'string').map(stripMcFormatting).filter(Boolean).join(' | ') || null
  }
  if (typeof motd === 'object') {
    const rec = motd as { clean?: unknown; raw?: unknown }
    return extractMotd(rec.clean) ?? extractMotd(rec.raw)
  }
  return null
}

function makeProbeResult(
  serverType: ServerType,
  address: string,
  patch: Partial<ServerProbeResult> = {},
): ServerProbeResult {
  return {
    serverType,
    address,
    probeKey: makeProbeKey(serverType, address),
    online: false,
    playersOnline: null,
    playersMax: null,
    samplePlayers: [],
    version: null,
    motd: null,
    map: null,
    latencyMs: null,
    httpStatus: null,
    ...patch,
  }
}

/** 按服务器类型校验并规范化用户输入地址（内置严格 SSRF 防护） */
export function validateServerAddress(serverType: ServerType, rawAddress: string): SsrfValidationResult {
  if (serverType === 'http') return validateHttpUrl(rawAddress)
  return validateHostPort(rawAddress, { requirePort: serverType === 'steam' })
}

interface ProbeOptions {
  signal?: AbortSignal
  /** 可选钩子：在发起降级/重定向等额外外部请求前申请子请求额度 */
  canSpendExtra?: () => boolean
}

interface RawMcResponse {
  online?: unknown
  version?: { name_clean?: unknown; name_raw?: unknown; name?: unknown } | string
  players?: { online?: unknown; max?: unknown; list?: unknown }
  motd?: unknown
}

function parseMcResponse(
  serverType: 'mc_java' | 'mc_bedrock',
  address: string,
  json: RawMcResponse,
  latencyMs: number,
  httpStatus: number,
): ServerProbeResult {
  if (json.online !== true) return makeProbeResult(serverType, address, { latencyMs })
  const versionRaw =
    typeof json.version === 'string'
      ? json.version
      : nonEmptyStr(json.version?.name_clean) ?? nonEmptyStr(json.version?.name) ?? nonEmptyStr(json.version?.name_raw)
  return makeProbeResult(serverType, address, {
    online: true,
    playersOnline: asNonNegInt(json.players?.online),
    playersMax: asNonNegInt(json.players?.max),
    samplePlayers: extractPlayerNames(json.players?.list),
    version: versionRaw ? stripMcFormatting(versionRaw) : null,
    motd: extractMotd(json.motd),
    latencyMs,
    httpStatus,
  })
}

async function probeMinecraft(
  serverType: 'mc_java' | 'mc_bedrock',
  address: string,
  timeoutMs: number,
  options: ProbeOptions = {},
): Promise<ServerProbeResult> {
  const encoded = encodeURIComponent(address)
  const primaryUrl = (serverType === 'mc_java' ? MCSTATUS_JAVA_URL : MCSTATUS_BEDROCK_URL) + encoded
  const primary = await fetchJson<RawMcResponse>(primaryUrl, { timeoutMs, signal: options.signal, label: 'mcstatus.io' })
  if (primary.ok) return parseMcResponse(serverType, address, primary.data, primary.latencyMs, primary.status)

  throwIfAborted(options.signal)
  if (options.canSpendExtra && !options.canSpendExtra()) {
    return makeProbeResult(serverType, address, { error: primary.error })
  }

  const fallbackUrl = (serverType === 'mc_java' ? MCSRVSTAT_JAVA_URL : MCSRVSTAT_BEDROCK_URL) + encoded
  const fallback = await fetchJson<RawMcResponse>(fallbackUrl, {
    timeoutMs,
    signal: options.signal,
    headers: { 'user-agent': 'qflarebot-plugin-gamewatch/0.1' },
    label: 'mcsrvstat.us',
  })
  if (!fallback.ok) {
    return makeProbeResult(serverType, address, { error: `${primary.error}；备用源失败：${fallback.error}` })
  }
  return parseMcResponse(serverType, address, fallback.data, fallback.latencyMs, fallback.status)
}

async function probeSteamServer(
  address: string,
  webApiKey: string,
  timeoutMs: number,
  options: ProbeOptions = {},
): Promise<ServerProbeResult> {
  const key = webApiKey.trim()
  if (key) {
    const url = `${STEAM_GET_SERVER_LIST_URL}?key=${encodeURIComponent(key)}&filter=${encodeURIComponent(`\\addr\\${address}`)}&limit=1`
    const res = await fetchJson<{
      response?: {
        servers?: Array<{ name?: unknown; map?: unknown; players?: unknown; max_players?: unknown; version?: unknown; gamedir?: unknown }>
      }
    }>(url, { timeoutMs, signal: options.signal, label: 'Steam Web API' })
    if (res.ok) {
      const srv = res.data.response?.servers?.[0]
      if (!srv) return makeProbeResult('steam', address, { latencyMs: res.latencyMs })
      return makeProbeResult('steam', address, {
        online: true,
        playersOnline: asNonNegInt(srv.players),
        playersMax: asNonNegInt(srv.max_players),
        version: nonEmptyStr(srv.version) ?? nonEmptyStr(srv.gamedir),
        motd: nonEmptyStr(srv.name),
        map: nonEmptyStr(srv.map),
        latencyMs: res.latencyMs,
        httpStatus: res.status,
      })
    }
    throwIfAborted(options.signal)
    if (options.canSpendExtra && !options.canSpendExtra()) {
      return makeProbeResult('steam', address, { error: res.error })
    }
  }

  const freeUrl = `${STEAM_SERVERS_AT_ADDR_URL}?addr=${encodeURIComponent(address)}`
  const freeRes = await fetchJson<{ response?: { success?: unknown; servers?: Array<{ appid?: unknown; gamedir?: unknown }> } }>(
    freeUrl,
    { timeoutMs, signal: options.signal, label: 'Steam 服务器接口返回' },
  )
  if (!freeRes.ok) return makeProbeResult('steam', address, { latencyMs: freeRes.latencyMs, error: freeRes.error })
  const srv = freeRes.data.response?.servers?.[0]
  if (freeRes.data.response?.success !== true || !srv) {
    return makeProbeResult('steam', address, { latencyMs: freeRes.latencyMs })
  }
  const label = [nonEmptyStr(srv.gamedir), typeof srv.appid === 'number' ? `AppID ${srv.appid}` : null].filter(Boolean).join(' / ') || null
  return makeProbeResult('steam', address, {
    online: true,
    version: label,
    latencyMs: freeRes.latencyMs,
    httpStatus: freeRes.status,
    note: '配置 Steam Web API Key 后可显示实时人数与当前地图',
  })
}

function parseJsonStatusSummary(json: Record<string, unknown>): {
  onlineOverride?: boolean
  playersOnline: number | null
  playersMax: number | null
  samplePlayers: string[]
  version: string | null
  motd: string | null
  map: string | null
} {
  let onlineOverride: boolean | undefined
  if (typeof json.online === 'boolean') {
    onlineOverride = json.online
  } else {
    const s = nonEmptyStr(json.status)?.toLowerCase()
    if (s === 'offline' || s === 'down' || s === 'error') onlineOverride = false
    else if (s === 'online' || s === 'ok' || s === 'up' || s === 'healthy') onlineOverride = true
  }

  let playersOnline = asNonNegInt(json.playersOnline) ?? asNonNegInt(json.players_online) ?? asNonNegInt(json.playerCount)
  let playersMax = asNonNegInt(json.playersMax) ?? asNonNegInt(json.max_players) ?? asNonNegInt(json.maxPlayers)
  let samplePlayers = extractPlayerNames(json.samplePlayers ?? json.playerList)

  if (typeof json.players === 'number') {
    playersOnline = playersOnline ?? asNonNegInt(json.players)
  } else if (Array.isArray(json.players)) {
    samplePlayers = extractPlayerNames(json.players)
    playersOnline = playersOnline ?? json.players.length
  } else if (json.players && typeof json.players === 'object') {
    const p = json.players as Record<string, unknown>
    playersOnline = playersOnline ?? asNonNegInt(p.online) ?? asNonNegInt(p.current) ?? asNonNegInt(p.count)
    playersMax = playersMax ?? asNonNegInt(p.max)
    if (samplePlayers.length === 0) samplePlayers = extractPlayerNames(p.list ?? p.sample)
  }

  const statusStr = nonEmptyStr(json.status)
  return {
    onlineOverride,
    playersOnline,
    playersMax,
    samplePlayers,
    version: nonEmptyStr(json.version),
    map: nonEmptyStr(json.map),
    motd: extractMotd(json.motd) ?? (statusStr ? `状态：${statusStr}` : null),
  }
}

async function probeHttpEndpoint(url: string, timeoutMs: number, options: ProbeOptions = {}): Promise<ServerProbeResult> {
  const { signal, canSpendExtra } = options
  throwIfAborted(signal)
  const start = Date.now()
  const totalTimeoutMs = Math.max(1, Math.min(15_000, Math.trunc(timeoutMs)))
  const deadline = start + totalTimeoutMs
  let currentUrl = url

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        return makeProbeResult('http', url, { latencyMs: Date.now() - start, error: `请求超时（>${totalTimeoutMs}ms）` })
      }

      const step = await withFetchTimeout(
        currentUrl,
        { method: 'GET', redirect: 'manual', headers: { accept: 'application/json, text/plain;q=0.8, */*;q=0.5' } },
        remainingMs,
        signal,
        async (res, hopSignal) => {
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location')
            await cancelBody(res)
            return { kind: 'redirect' as const, status: res.status, location }
          }

          const latencyMs = Date.now() - start
          const httpOk = res.status >= 200 && res.status < 300
          const ct = (res.headers.get('content-type') ?? '').toLowerCase()

          if (httpOk && ct.includes('application/json')) {
            const rawText = await readBoundedText(res, MAX_HTTP_BODY_BYTES, hopSignal)
            throwIfAborted(hopSignal)
            try {
              const parsed = JSON.parse(rawText) as unknown
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const summary = parseJsonStatusSummary(parsed as Record<string, unknown>)
                return {
                  kind: 'done' as const,
                  result: makeProbeResult('http', url, {
                    online: summary.onlineOverride ?? true,
                    playersOnline: summary.playersOnline,
                    playersMax: summary.playersMax,
                    samplePlayers: summary.samplePlayers,
                    version: summary.version,
                    motd: summary.motd,
                    map: summary.map,
                    latencyMs,
                    httpStatus: res.status,
                  }),
                }
              }
            } catch {
              // 合法 HTTP 2xx 响应体不是有效 JSON 时，回退为普通 HTTP 2xx 存活结果
            }
          } else {
            await cancelBody(res)
          }

          return {
            kind: 'done' as const,
            result: makeProbeResult('http', url, {
              online: httpOk,
              motd: `HTTP ${res.status}`,
              latencyMs,
              httpStatus: res.status,
              ...(!httpOk ? { error: `HTTP ${res.status}` } : {}),
            }),
          }
        },
      )

      if (step.kind === 'done') return step.result

      if (!step.location) {
        return makeProbeResult('http', url, { httpStatus: step.status, latencyMs: Date.now() - start, error: `HTTP ${step.status}（缺少重定向目标 Location）` })
      }
      if (hop === MAX_REDIRECT_HOPS) {
        return makeProbeResult('http', url, { httpStatus: step.status, latencyMs: Date.now() - start, error: `HTTP 重定向次数过多（>${MAX_REDIRECT_HOPS} 次）` })
      }
      // 先校验重定向目标 SSRF，再扣减子请求预算，确保恶意内网重定向始终明确报告 SSRF 拦截
      const check = validateHttpUrl(new URL(step.location, currentUrl).toString())
      if (!check.ok) {
        return makeProbeResult('http', url, { httpStatus: step.status, latencyMs: Date.now() - start, error: `重定向目标被 SSRF 防护拦截：${check.reason}` })
      }
      if (canSpendExtra && !canSpendExtra()) {
        return makeProbeResult('http', url, { httpStatus: step.status, latencyMs: Date.now() - start, error: '子请求预算不足，已停止继续跟随重定向' })
      }
      currentUrl = check.normalized
    }

    return makeProbeResult('http', url, { error: '未收到 HTTP 响应' })
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return makeProbeResult('http', url, { latencyMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) })
  }
}

async function probeCustomBridge(
  address: string,
  probeUrl: string,
  probeToken: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; result: ServerProbeResult } | { ok: false; code: 'CONFIG_REQUIRED' | 'SSRF_OR_INVALID_ADDRESS'; error: string }> {
  throwIfAborted(signal)
  const cleanUrl = probeUrl.trim()
  if (!cleanUrl) {
    return { ok: false, code: 'CONFIG_REQUIRED', error: '未配置自定义 HTTP Probe 地址（请在面板插件配置中填写 custom_probe_url）' }
  }
  const urlCheck = validateHttpUrl(cleanUrl)
  if (!urlCheck.ok) {
    return { ok: false, code: 'SSRF_OR_INVALID_ADDRESS', error: `自定义 Probe 地址无效：${urlCheck.reason}` }
  }

  const res = await fetchJson<unknown>(urlCheck.normalized, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      ...(probeToken.trim() ? { authorization: `Bearer ${probeToken.trim()}` } : {}),
    },
    body: JSON.stringify({ type: 'probe', address }),
    timeoutMs,
    signal,
    maxBytes: MAX_HTTP_BODY_BYTES,
    label: '自定义 Probe 返回',
  })
  if (!res.ok) {
    return { ok: true, result: makeProbeResult('probe', address, { httpStatus: res.status, latencyMs: res.latencyMs, error: res.error }) }
  }
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return { ok: true, result: makeProbeResult('probe', address, { latencyMs: res.latencyMs, error: '自定义 Probe 返回非对象 JSON' }) }
  }
  const rec = res.data as Record<string, unknown>
  const summary = parseJsonStatusSummary(rec)
  return {
    ok: true,
    result: makeProbeResult('probe', address, {
      online: summary.onlineOverride ?? false,
      playersOnline: summary.playersOnline,
      playersMax: summary.playersMax,
      samplePlayers: summary.samplePlayers,
      version: summary.version,
      motd: summary.motd,
      map: summary.map,
      latencyMs: asNonNegInt(rec.latencyMs ?? rec.ping) ?? res.latencyMs,
      httpStatus: res.status,
    }),
  }
}

/** 统一游戏服探测入口：先校验 SSRF，再按 serverType 分派探测；调用方 AbortSignal 取消时立即透传抛错 */
export async function probeGameServer(
  ctx: Pick<PluginContext<Config>, 'config'>,
  serverType: ServerType,
  rawAddress: string,
  options: ProbeOptions = {},
): Promise<{ ok: true; result: ServerProbeResult } | { ok: false; code: 'SSRF_OR_INVALID_ADDRESS' | 'CONFIG_REQUIRED'; error: string }> {
  throwIfAborted(options.signal)
  const addrCheck = validateServerAddress(serverType, rawAddress)
  if (!addrCheck.ok) return { ok: false, code: 'SSRF_OR_INVALID_ADDRESS', error: addrCheck.reason }

  const address = addrCheck.normalized
  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)

  if (serverType === 'mc_java' || serverType === 'mc_bedrock') {
    return { ok: true, result: await probeMinecraft(serverType, address, timeoutMs, options) }
  }
  if (serverType === 'steam') {
    return { ok: true, result: await probeSteamServer(address, ctx.config.steam_web_api_key ?? '', timeoutMs, options) }
  }
  if (serverType === 'http') {
    return { ok: true, result: await probeHttpEndpoint(address, timeoutMs, options) }
  }
  return probeCustomBridge(address, ctx.config.custom_probe_url ?? '', ctx.config.custom_probe_token ?? '', timeoutMs, options.signal)
}

/**
 * 唯一共享的服务器在线状态与 2 次失败防抖状态机（由定时轮询与新群订阅共同调用，彻底杜绝两套漂移逻辑）：
 * - 探测成功：`online = true, failStreak = 0`；
 * - 探测失败且上次确认在线：`failStreak + 1`，未达 2 次时维持 `online = true` 并保留上次人数与玩家列表；
 * - 探测失败且上次离线或从未在线过：`online = false`，`failStreak + 1`（从未在线的服绝不误判在线或发幽灵告警）。
 */
export function computeNextServerState(
  prev: ServerStateRecord | undefined,
  probe: ServerProbeResult,
  now: number,
): ServerStateRecord {
  if (probe.online) {
    return {
      probeKey: probe.probeKey,
      serverType: probe.serverType,
      address: probe.address,
      online: true,
      failStreak: 0,
      playersOnline: probe.playersOnline,
      playersMax: probe.playersMax,
      version: probe.version,
      motd: probe.motd,
      samplePlayers: probe.samplePlayers,
      lastCheckedAt: now,
    }
  }
  const failStreak = (prev?.failStreak ?? 0) + 1
  const confirmedOnline = Boolean(prev?.online) && failStreak < 2
  return {
    probeKey: probe.probeKey,
    serverType: probe.serverType,
    address: probe.address,
    online: confirmedOnline,
    failStreak,
    playersOnline: confirmedOnline ? (prev?.playersOnline ?? null) : 0,
    playersMax: prev?.playersMax ?? probe.playersMax,
    version: prev?.version ?? probe.version,
    motd: prev?.motd ?? probe.motd,
    samplePlayers: confirmedOnline ? (prev?.samplePlayers ?? []) : [],
    lastCheckedAt: now,
  }
}

/** 纯函数评估单条游戏服订阅的状态变更与告警文案 */
function evaluateServerAlert(
  sub: ServerSubscription,
  probe: ServerProbeResult,
  state: ServerStateRecord,
): { alertText: string | null; nextOnline: boolean | null; nextOccupied: boolean | null; changed: boolean } {
  const occupiedNow = state.online && probe.online && probe.playersOnline !== null ? probe.playersOnline > 0 : null

  // 首次建立基线，不误发告警
  if (sub.lastAnnouncedOnline === null) {
    return { alertText: null, nextOnline: state.online, nextOccupied: state.online ? occupiedNow : false, changed: true }
  }
  // 处于第 1 次失败防抖过渡态时，不做任何状态或人数推送
  if (!probe.online && state.online) {
    return { alertText: null, nextOnline: sub.lastAnnouncedOnline, nextOccupied: sub.lastAnnouncedOccupied, changed: false }
  }
  // 在线 -> 确认离线
  if (sub.lastAnnouncedOnline && !state.online) {
    return {
      alertText: sub.events.includes('status') ? formatServerOfflineAlert(sub) : null,
      nextOnline: false,
      nextOccupied: false,
      changed: true,
    }
  }
  // 离线 -> 恢复上线
  if (!sub.lastAnnouncedOnline && state.online) {
    const nextOccupied = occupiedNow ?? sub.lastAnnouncedOccupied
    const alertText = sub.events.includes('status')
      ? formatServerRecoveredAlert(sub, probe)
      : occupiedNow && sub.events.includes('join')
        ? formatServerJoinAlert(sub, probe)
        : null
    return { alertText, nextOnline: true, nextOccupied, changed: true }
  }
  // 持续在线：检查人数 0 <-> >0 变化
  if (sub.lastAnnouncedOnline && state.online && occupiedNow !== null) {
    if (sub.lastAnnouncedOccupied === null) {
      return { alertText: null, nextOnline: true, nextOccupied: occupiedNow, changed: true }
    }
    if (!sub.lastAnnouncedOccupied && occupiedNow) {
      return { alertText: sub.events.includes('join') ? formatServerJoinAlert(sub, probe) : null, nextOnline: true, nextOccupied: true, changed: true }
    }
    if (sub.lastAnnouncedOccupied && !occupiedNow) {
      return { alertText: sub.events.includes('empty') ? formatServerEmptyAlert(sub, probe) : null, nextOnline: true, nextOccupied: false, changed: true }
    }
  }
  return { alertText: null, nextOnline: sub.lastAnnouncedOnline, nextOccupied: sub.lastAnnouncedOccupied, changed: false }
}

/** 定时任务：去重并按最久未检优先分批探测（单次上限 8 个），含 2 次失败防抖、子请求预算控制与批量 D1 写回 */
export async function pollServerSubscriptions(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'api' | 'logger'>,
  now = Date.now(),
  budget = new SubrequestBudget(),
): Promise<{ probedServers: number; alertsSent: number; paused: number; deferred: number }> {
  if (!budget.tryReserve(1)) return { probedServers: 0, alertsSent: 0, paused: 0, deferred: 0 }
  const targets = await listDueServerProbes(ctx.db, MAX_SERVER_POLL_PER_TICK)
  if (targets.length === 0) return { probedServers: 0, alertsSent: 0, paused: 0, deferred: 0 }

  const probeKeys = targets.map((t) => t.probeKey)
  budget.charge(2)
  const [prevStates, activeSubs] = await Promise.all([
    getServerStatesBatch(ctx.db, probeKeys),
    listActiveServerSubsByProbeKeys(ctx.db, probeKeys),
  ])

  const runnableTargets: typeof targets = []
  for (const target of targets) {
    if (!budget.canReserve(2) || !budget.tryReserve(1)) break
    runnableTargets.push(target)
  }

  const probePairs = await mapWithConcurrency(runnableTargets, PROBE_CONCURRENCY, async (target) => {
    const res = await probeGameServer(ctx, target.serverType, target.address, {
      canSpendExtra: () => budget.canReserve(2) && budget.tryReserve(1),
    })
    return {
      target,
      result: res.ok ? res.result : makeProbeResult(target.serverType, target.address, { error: res.error }),
    }
  })

  const nextStates: ServerStateRecord[] = []
  const outcomeByKey = new Map<string, { probe: ServerProbeResult; state: ServerStateRecord }>()
  for (const { target, result } of probePairs) {
    const state = computeNextServerState(prevStates.get(target.probeKey), result, now)
    nextStates.push(state)
    outcomeByKey.set(target.probeKey, { probe: result, state })
  }
  budget.charge(await upsertServerStates(ctx.db, nextStates))

  const flushUpdates: ServerSubAnnouncementUpdate[] = []
  const alerts: Array<{
    subKey: string
    scene: ServerSubscription['scene']
    targetId: string
    failCount: number
    message: string
    sub: ServerSubscription
    nextOnline: boolean | null
    nextOccupied: boolean | null
    logMeta: Record<string, unknown>
  }> = []

  for (const sub of activeSubs) {
    const outcome = outcomeByKey.get(sub.probeKey)
    if (!outcome) continue
    const ev = evaluateServerAlert(sub, outcome.probe, outcome.state)
    if (ev.alertText) {
      alerts.push({
        subKey: sub.subKey,
        scene: sub.scene,
        targetId: sub.targetId,
        failCount: sub.failCount,
        message: ev.alertText,
        sub,
        nextOnline: ev.nextOnline,
        nextOccupied: ev.nextOccupied,
        logMeta: { alias: sub.alias },
      })
    } else if (ev.changed) {
      flushUpdates.push({
        subKey: sub.subKey,
        lastAnnouncedOnline: ev.nextOnline,
        lastAnnouncedOccupied: ev.nextOccupied,
        failCount: sub.failCount,
        paused: false,
      })
    }
  }

  const dispatch = await sendAlertBatch(ctx, alerts, budget, '游戏服订阅')
  for (const { item, ok, nextFailCount, shouldPause } of dispatch.outcomes) {
    flushUpdates.push({
      subKey: item.subKey,
      lastAnnouncedOnline: ok ? item.nextOnline : item.sub.lastAnnouncedOnline,
      lastAnnouncedOccupied: ok ? item.nextOccupied : item.sub.lastAnnouncedOccupied,
      failCount: nextFailCount,
      paused: shouldPause,
    })
  }
  budget.charge(await applyServerSubUpdates(ctx.db, flushUpdates))

  return { probedServers: probePairs.length, alertsSent: dispatch.sent, paused: dispatch.paused, deferred: dispatch.deferred }
}
