import type { PluginContext } from '@qqbot/sdk'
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
  clampInt,
  createAbortError,
  DEFAULT_CONFIG,
  fetchWithTimeout,
  makeProbeKey,
  mapWithConcurrency,
  MAX_PUSH_FAILURES,
  MAX_SERVER_POLL_PER_TICK,
  serverTypeLabel,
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

export function stripMcFormatting(text: string): string {
  return text
    .replace(/§[0-9a-fk-orx]/gi, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ')
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  return null
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {})
}

function extractPlayerNames(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const names: string[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      names.push(stripMcFormatting(item))
    } else if (item && typeof item === 'object') {
      const rec = item as { name_clean?: unknown; name_raw?: unknown; name?: unknown }
      const raw =
        typeof rec.name_clean === 'string'
          ? rec.name_clean
          : typeof rec.name === 'string'
            ? rec.name
            : typeof rec.name_raw === 'string'
              ? rec.name_raw
              : ''
      const clean = stripMcFormatting(raw)
      if (clean) names.push(clean)
    }
    if (names.length >= 20) break
  }
  return names
}

function extractMotd(motd: unknown): string | null {
  if (!motd) return null
  if (typeof motd === 'string') {
    const clean = stripMcFormatting(motd)
    return clean || null
  }
  if (Array.isArray(motd)) {
    const joined = motd
      .filter((x): x is string => typeof x === 'string')
      .map((s) => stripMcFormatting(s))
      .filter(Boolean)
      .join(' | ')
    return joined || null
  }
  if (typeof motd === 'object') {
    const rec = motd as { clean?: unknown; raw?: unknown }
    return extractMotd(rec.clean) ?? extractMotd(rec.raw)
  }
  return null
}

/** 按服务器类型校验并规范化用户输入地址（内置严格 SSRF 防护） */
export function validateServerAddress(serverType: ServerType, rawAddress: string): SsrfValidationResult {
  if (serverType === 'http') {
    return validateHttpUrl(rawAddress)
  }
  if (serverType === 'steam') {
    return validateHostPort(rawAddress, { requirePort: true })
  }
  return validateHostPort(rawAddress)
}

function baseOfflineResult(
  serverType: ServerType,
  address: string,
  extra: Partial<ServerProbeResult> = {},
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
    serverName: null,
    latencyMs: null,
    httpStatus: null,
    ...extra,
  }
}

export interface ProbeOptions {
  signal?: AbortSignal
  /** 可选钩子：在发起降级/重定向等额外外部请求前申请子请求额度 */
  canSpendExtra?: () => boolean
}

async function probeMinecraft(
  serverType: 'mc_java' | 'mc_bedrock',
  address: string,
  timeoutMs: number,
  options: ProbeOptions = {},
): Promise<ServerProbeResult> {
  const { signal, canSpendExtra } = options
  throwIfAborted(signal)

  const encoded = encodeURIComponent(address)
  const primaryUrl = (serverType === 'mc_java' ? MCSTATUS_JAVA_URL : MCSTATUS_BEDROCK_URL) + encoded
  const fallbackUrl = (serverType === 'mc_java' ? MCSRVSTAT_JAVA_URL : MCSRVSTAT_BEDROCK_URL) + encoded

  const start = Date.now()
  let primaryError: string | undefined

  try {
    const res = await fetchWithTimeout(primaryUrl, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
    if (res.ok) {
      const json = (await res.json()) as {
        online?: unknown
        version?: { name_clean?: unknown; name_raw?: unknown; name?: unknown } | string
        players?: { online?: unknown; max?: unknown; list?: unknown }
        motd?: unknown
      }
      const online = json.online === true
      const latencyMs = Date.now() - start
      if (!online) {
        return baseOfflineResult(serverType, address, { latencyMs, source: 'mcstatus.io' })
      }
      const versionRaw =
        typeof json.version === 'string'
          ? json.version
          : typeof json.version?.name_clean === 'string'
            ? json.version.name_clean
            : typeof json.version?.name === 'string'
              ? json.version.name
              : typeof json.version?.name_raw === 'string'
                ? json.version.name_raw
                : null
      return {
        serverType,
        address,
        probeKey: makeProbeKey(serverType, address),
        online: true,
        playersOnline: asNonNegInt(json.players?.online),
        playersMax: asNonNegInt(json.players?.max),
        samplePlayers: extractPlayerNames(json.players?.list),
        version: versionRaw ? stripMcFormatting(versionRaw) : null,
        motd: extractMotd(json.motd),
        map: null,
        serverName: null,
        latencyMs,
        httpStatus: res.status,
        source: 'mcstatus.io',
      }
    }
    await cancelBody(res)
    primaryError = `mcstatus.io HTTP ${res.status}`
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    primaryError = err instanceof Error ? err.message : String(err)
  }

  throwIfAborted(signal)
  if (canSpendExtra && !canSpendExtra()) {
    return baseOfflineResult(serverType, address, { error: primaryError ?? '主探测源不可用' })
  }

  // 主源不可用时自动降级到 mcsrvstat.us v3
  const fallbackStart = Date.now()
  try {
    const res = await fetchWithTimeout(
      fallbackUrl,
      { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'qflarebot-plugin-gamewatch/0.1' } },
      timeoutMs,
      signal,
    )
    if (!res.ok) {
      await cancelBody(res)
      return baseOfflineResult(serverType, address, {
        error: `${primaryError ?? '主探测源异常'}；备用源 mcsrvstat.us HTTP ${res.status}`,
      })
    }
    const json = (await res.json()) as {
      online?: unknown
      version?: unknown
      players?: { online?: unknown; max?: unknown; list?: unknown }
      motd?: unknown
    }
    const online = json.online === true
    const latencyMs = Date.now() - fallbackStart
    if (!online) {
      return baseOfflineResult(serverType, address, { latencyMs, source: 'mcsrvstat.us' })
    }
    return {
      serverType,
      address,
      probeKey: makeProbeKey(serverType, address),
      online: true,
      playersOnline: asNonNegInt(json.players?.online),
      playersMax: asNonNegInt(json.players?.max),
      samplePlayers: extractPlayerNames(json.players?.list),
      version: typeof json.version === 'string' ? stripMcFormatting(json.version) : null,
      motd: extractMotd(json.motd),
      map: null,
      serverName: null,
      latencyMs,
      httpStatus: res.status,
      source: 'mcsrvstat.us',
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    const fallbackErr = err instanceof Error ? err.message : String(err)
    return baseOfflineResult(serverType, address, {
      error: `${primaryError ?? '主探测源异常'}；备用源失败：${fallbackErr}`,
    })
  }
}

async function probeSteamServer(
  address: string,
  webApiKey: string,
  timeoutMs: number,
  options: ProbeOptions = {},
): Promise<ServerProbeResult> {
  const { signal, canSpendExtra } = options
  throwIfAborted(signal)
  const key = webApiKey.trim()
  const start = Date.now()

  if (key) {
    const filter = `\\addr\\${address}`
    const url = `${STEAM_GET_SERVER_LIST_URL}?key=${encodeURIComponent(key)}&filter=${encodeURIComponent(filter)}&limit=1`
    try {
      const res = await fetchWithTimeout(url, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
      if (res.ok) {
        const json = (await res.json()) as {
          response?: {
            servers?: Array<{
              name?: unknown
              map?: unknown
              players?: unknown
              max_players?: unknown
              version?: unknown
              appid?: unknown
              gamedir?: unknown
            }>
          }
        }
        const latencyMs = Date.now() - start
        const srv = json.response?.servers?.[0]
        if (!srv) {
          return baseOfflineResult('steam', address, { latencyMs, source: 'steam-web-api' })
        }
        const serverName = typeof srv.name === 'string' && srv.name.trim() ? srv.name.trim() : null
        const map = typeof srv.map === 'string' && srv.map.trim() ? srv.map.trim() : null
        const version =
          typeof srv.version === 'string' && srv.version.trim()
            ? srv.version.trim()
            : typeof srv.gamedir === 'string' && srv.gamedir.trim()
              ? srv.gamedir.trim()
              : null
        return {
          serverType: 'steam',
          address,
          probeKey: makeProbeKey('steam', address),
          online: true,
          playersOnline: asNonNegInt(srv.players),
          playersMax: asNonNegInt(srv.max_players),
          samplePlayers: [],
          version,
          motd: serverName,
          map,
          serverName,
          latencyMs,
          httpStatus: res.status,
          source: 'steam-web-api',
        }
      }
      await cancelBody(res)
    } catch (err) {
      if (signal?.aborted) throw createAbortError(signal.reason)
      // 非调用方取消时降级到免费公开接口
    }
    throwIfAborted(signal)
    if (canSpendExtra && !canSpendExtra()) {
      return baseOfflineResult('steam', address, { error: 'Steam Web API 探测失败' })
    }
  }

  // 免 Key 公开接口：验证 Steam 主服列表中是否登记且在线
  const freeUrl = `${STEAM_SERVERS_AT_ADDR_URL}?addr=${encodeURIComponent(address)}`
  try {
    const res = await fetchWithTimeout(freeUrl, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs, signal)
    const latencyMs = Date.now() - start
    if (!res.ok) {
      await cancelBody(res)
      return baseOfflineResult('steam', address, { latencyMs, error: `Steam 服务器接口返回 HTTP ${res.status}` })
    }
    const json = (await res.json()) as {
      response?: {
        success?: unknown
        servers?: Array<{ appid?: unknown; gamedir?: unknown }>
      }
    }
    const srv = json.response?.servers?.[0]
    if (json.response?.success !== true || !srv) {
      return baseOfflineResult('steam', address, { latencyMs, source: 'steam-public' })
    }
    const gamedir = typeof srv.gamedir === 'string' && srv.gamedir.trim() ? srv.gamedir.trim() : null
    const appid = typeof srv.appid === 'number' ? srv.appid : null
    const label = [gamedir, appid ? `AppID ${appid}` : null].filter(Boolean).join(' / ') || null
    return {
      serverType: 'steam',
      address,
      probeKey: makeProbeKey('steam', address),
      online: true,
      playersOnline: null,
      playersMax: null,
      samplePlayers: [],
      version: label,
      motd: null,
      map: null,
      serverName: null,
      latencyMs,
      httpStatus: res.status,
      source: 'steam-public',
      note: '配置 Steam Web API Key 后可显示实时人数与当前地图',
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return baseOfflineResult('steam', address, {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return (await res.text()).slice(0, maxBytes)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        const remaining = maxBytes - total
        if (remaining <= 0) break
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
        total += Math.min(value.byteLength, remaining)
        if (total >= maxBytes) break
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

function parseJsonStatusSummary(json: Record<string, unknown>): {
  onlineOverride?: boolean
  playersOnline: number | null
  playersMax: number | null
  samplePlayers: string[]
  version: string | null
  motd: string | null
  map: string | null
  serverName: string | null
} {
  let onlineOverride: boolean | undefined
  if (typeof json.online === 'boolean') onlineOverride = json.online
  else if (typeof json.status === 'string') {
    const s = json.status.trim().toLowerCase()
    if (s === 'offline' || s === 'down' || s === 'error') onlineOverride = false
    else if (s === 'online' || s === 'ok' || s === 'up' || s === 'healthy') onlineOverride = true
  }

  let playersOnline: number | null =
    asNonNegInt(json.playersOnline) ?? asNonNegInt(json.players_online) ?? asNonNegInt(json.playerCount)
  let playersMax: number | null =
    asNonNegInt(json.playersMax) ?? asNonNegInt(json.max_players) ?? asNonNegInt(json.maxPlayers)
  let samplePlayers: string[] = extractPlayerNames(json.samplePlayers ?? json.playerList)

  if (typeof json.players === 'number') {
    playersOnline = playersOnline ?? asNonNegInt(json.players)
  } else if (json.players && typeof json.players === 'object' && !Array.isArray(json.players)) {
    const p = json.players as Record<string, unknown>
    playersOnline = playersOnline ?? asNonNegInt(p.online) ?? asNonNegInt(p.current) ?? asNonNegInt(p.count)
    playersMax = playersMax ?? asNonNegInt(p.max)
    if (samplePlayers.length === 0) samplePlayers = extractPlayerNames(p.list ?? p.sample)
  } else if (Array.isArray(json.players)) {
    samplePlayers = extractPlayerNames(json.players)
    playersOnline = playersOnline ?? json.players.length
  }

  const version = typeof json.version === 'string' && json.version.trim() ? json.version.trim() : null
  const map = typeof json.map === 'string' && json.map.trim() ? json.map.trim() : null
  const serverName = typeof json.name === 'string' && json.name.trim() ? json.name.trim() : null
  const motd =
    extractMotd(json.motd) ??
    (typeof json.status === 'string' && json.status.trim() ? `状态：${json.status.trim()}` : null)

  return { onlineOverride, playersOnline, playersMax, samplePlayers, version, motd, map, serverName }
}

async function probeHttpEndpoint(
  url: string,
  timeoutMs: number,
  options: ProbeOptions = {},
): Promise<ServerProbeResult> {
  const { signal, canSpendExtra } = options
  throwIfAborted(signal)
  const start = Date.now()
  let currentUrl = url

  try {
    let res: Response | null = null
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      res = await fetchWithTimeout(
        currentUrl,
        {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: 'application/json, text/plain;q=0.8, */*;q=0.5' },
        },
        timeoutMs,
        signal,
      )
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        await cancelBody(res)
        if (!location) {
          return baseOfflineResult('http', url, {
            httpStatus: res.status,
            latencyMs: Date.now() - start,
            error: `HTTP ${res.status}（缺少重定向目标 Location）`,
          })
        }
        if (hop === MAX_REDIRECT_HOPS) {
          return baseOfflineResult('http', url, {
            httpStatus: res.status,
            latencyMs: Date.now() - start,
            error: `HTTP 重定向次数过多（>${MAX_REDIRECT_HOPS} 次）`,
          })
        }
        if (canSpendExtra && !canSpendExtra()) {
          return baseOfflineResult('http', url, {
            httpStatus: res.status,
            latencyMs: Date.now() - start,
            error: '子请求预算不足，已停止继续跟随重定向',
          })
        }
        const nextUrl = new URL(location, currentUrl).toString()
        const check = validateHttpUrl(nextUrl)
        if (!check.ok) {
          return baseOfflineResult('http', url, {
            httpStatus: res.status,
            latencyMs: Date.now() - start,
            error: `重定向目标被 SSRF 防护拦截：${check.reason}`,
          })
        }
        currentUrl = check.normalized
        continue
      }
      break
    }

    if (!res) {
      return baseOfflineResult('http', url, { error: '未收到 HTTP 响应' })
    }

    const latencyMs = Date.now() - start
    // 严格只将 2xx 视为存活，3xx 已在上方循环中跟随或判离线
    const httpOk = res.status >= 200 && res.status < 300
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()

    if (httpOk && ct.includes('application/json')) {
      try {
        const rawText = await readBoundedText(res, MAX_HTTP_BODY_BYTES)
        const parsed = JSON.parse(rawText) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const summary = parseJsonStatusSummary(parsed as Record<string, unknown>)
          const online = summary.onlineOverride ?? true
          return {
            serverType: 'http',
            address: url,
            probeKey: makeProbeKey('http', url),
            online,
            playersOnline: summary.playersOnline,
            playersMax: summary.playersMax,
            samplePlayers: summary.samplePlayers,
            version: summary.version,
            motd: summary.motd,
            map: summary.map,
            serverName: summary.serverName,
            latencyMs,
            httpStatus: res.status,
            source: 'http-json',
          }
        }
      } catch {
        // JSON 解析失败不影响 HTTP 2xx 存活判定
      }
    } else {
      await cancelBody(res)
    }

    return {
      serverType: 'http',
      address: url,
      probeKey: makeProbeKey('http', url),
      online: httpOk,
      playersOnline: null,
      playersMax: null,
      samplePlayers: [],
      version: null,
      motd: `HTTP ${res.status}`,
      map: null,
      serverName: null,
      latencyMs,
      httpStatus: res.status,
      source: 'http',
      ...(!httpOk ? { error: `HTTP ${res.status}` } : {}),
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return baseOfflineResult('http', url, {
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    })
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
    return {
      ok: false,
      code: 'CONFIG_REQUIRED',
      error: '未配置自定义 HTTP Probe 地址（请在面板插件配置中填写 custom_probe_url）',
    }
  }
  const urlCheck = validateHttpUrl(cleanUrl)
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: 'SSRF_OR_INVALID_ADDRESS',
      error: `自定义 Probe 地址无效：${urlCheck.reason}`,
    }
  }

  const start = Date.now()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  if (probeToken.trim()) {
    headers['authorization'] = `Bearer ${probeToken.trim()}`
  }

  try {
    const res = await fetchWithTimeout(
      urlCheck.normalized,
      {
        method: 'POST',
        redirect: 'manual',
        headers,
        body: JSON.stringify({ type: 'probe', address }),
      },
      timeoutMs,
      signal,
    )
    const latencyMs = Date.now() - start
    if (!res.ok) {
      await cancelBody(res)
      return {
        ok: true,
        result: baseOfflineResult('probe', address, {
          httpStatus: res.status,
          latencyMs,
          error: `自定义 Probe 返回 HTTP ${res.status}`,
        }),
      }
    }
    const rawText = await readBoundedText(res, MAX_HTTP_BODY_BYTES)
    const parsed = JSON.parse(rawText) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: true,
        result: baseOfflineResult('probe', address, { latencyMs, error: '自定义 Probe 返回非对象 JSON' }),
      }
    }
    const rec = parsed as Record<string, unknown>
    const summary = parseJsonStatusSummary(rec)
    const online = summary.onlineOverride ?? false
    const reportedLatency = asNonNegInt(rec.latencyMs ?? rec.ping)
    return {
      ok: true,
      result: {
        serverType: 'probe',
        address,
        probeKey: makeProbeKey('probe', address),
        online,
        playersOnline: summary.playersOnline,
        playersMax: summary.playersMax,
        samplePlayers: summary.samplePlayers,
        version: summary.version,
        motd: summary.motd,
        map: summary.map,
        serverName: summary.serverName,
        latencyMs: reportedLatency ?? latencyMs,
        httpStatus: res.status,
        source: 'custom-probe',
      },
    }
  } catch (err) {
    if (signal?.aborted) throw createAbortError(signal.reason)
    return {
      ok: true,
      result: baseOfflineResult('probe', address, {
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      }),
    }
  }
}

/** 统一游戏服探测入口：先校验 SSRF，再按 serverType 分派探测；调用方 AbortSignal 取消时立即透传抛错 */
export async function probeGameServer(
  ctx: Pick<PluginContext<Config>, 'config'>,
  serverType: ServerType,
  rawAddress: string,
  options: ProbeOptions = {},
): Promise<
  | { ok: true; result: ServerProbeResult }
  | { ok: false; code: 'SSRF_OR_INVALID_ADDRESS' | 'CONFIG_REQUIRED'; error: string }
> {
  throwIfAborted(options.signal)
  const addrCheck = validateServerAddress(serverType, rawAddress)
  if (!addrCheck.ok) {
    return { ok: false, code: 'SSRF_OR_INVALID_ADDRESS', error: addrCheck.reason }
  }
  const address = addrCheck.normalized
  const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)

  switch (serverType) {
    case 'mc_java':
    case 'mc_bedrock':
      return { ok: true, result: await probeMinecraft(serverType, address, timeoutMs, options) }
    case 'steam':
      return {
        ok: true,
        result: await probeSteamServer(address, ctx.config.steam_web_api_key ?? '', timeoutMs, options),
      }
    case 'http':
      return { ok: true, result: await probeHttpEndpoint(address, timeoutMs, options) }
    case 'probe':
      return probeCustomBridge(
        address,
        ctx.config.custom_probe_url ?? '',
        ctx.config.custom_probe_token ?? '',
        timeoutMs,
        options.signal,
      )
  }
}

function formatPlayersBrief(result: ServerProbeResult): string {
  if (result.playersOnline === null) return ''
  const countStr =
    result.playersMax !== null ? `${result.playersOnline}/${result.playersMax} 人` : `${result.playersOnline} 人`
  if (result.samplePlayers.length > 0) {
    return `，当前在线 ${countStr}（${result.samplePlayers.slice(0, 8).join('、')}）`
  }
  return `，当前在线 ${countStr}`
}

export function formatServerOfflineAlert(sub: ServerSubscription): string {
  return [
    `🔴 游戏服离线告警：${sub.alias}`,
    `类型：${serverTypeLabel(sub.serverType)}`,
    `地址：${sub.address}`,
    '状态：连续 2 次探测未响应，已判定为离线。',
  ].join('\n')
}

export function formatServerRecoveredAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  const lines = [
    `🟢 游戏服恢复上线：${sub.alias}`,
    `类型：${serverTypeLabel(sub.serverType)}`,
    `地址：${sub.address}`,
    `状态：已恢复在线${formatPlayersBrief(probe)}`,
  ]
  if (probe.map) lines.push(`地图：${probe.map}`)
  if (probe.version) lines.push(`版本：${probe.version}`)
  return lines.join('\n')
}

export function formatServerJoinAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  const countStr =
    probe.playersOnline !== null
      ? probe.playersMax !== null
        ? `${probe.playersOnline}/${probe.playersMax}`
        : `${probe.playersOnline}`
      : '?'
  const lines = [
    `🎮 有人上线啦！${sub.alias}`,
    `当前在线：${countStr} 人`,
    ...(probe.samplePlayers.length > 0 ? [`在线玩家：${probe.samplePlayers.slice(0, 10).join('、')}`] : []),
    `地址：${sub.address}`,
  ]
  return lines.join('\n')
}

export function formatServerEmptyAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  const countStr = probe.playersMax !== null ? `0/${probe.playersMax}` : '0'
  return [`🌙 全员下线了：${sub.alias}`, `当前在线：${countStr} 人`, `地址：${sub.address}`].join('\n')
}

export interface ServerPollSummary {
  probedServers: number
  alertsSent: number
  paused: number
  deferred: number
}

/** 定时任务：去重并按最久未检优先分批探测（单次上限 8 个），含 2 次失败防抖、子请求预算控制与批量 D1 写回 */
export async function pollServerSubscriptions(
  ctx: Pick<PluginContext<Config>, 'config' | 'db' | 'api' | 'logger'>,
  now = Date.now(),
  budget = new SubrequestBudget(),
): Promise<ServerPollSummary> {
  if (!budget.spend(1)) return { probedServers: 0, alertsSent: 0, paused: 0, deferred: 0 }
  const targets = await listDueServerProbes(ctx.db, MAX_SERVER_POLL_PER_TICK)
  if (targets.length === 0) {
    return { probedServers: 0, alertsSent: 0, paused: 0, deferred: 0 }
  }

  const probeKeys = targets.map((t) => t.probeKey)
  budget.spend(2)
  const [prevStates, activeSubs] = await Promise.all([
    getServerStatesBatch(ctx.db, probeKeys),
    listActiveServerSubsByProbeKeys(ctx.db, probeKeys),
  ])

  // 为状态表批量写回预留至少 1 次 D1 子请求；按剩余预算动态挑选本轮可探测的服务器
  const runnableTargets = targets.filter(() => budget.canSpend(2) && budget.spend(1))
  const probePairs = await mapWithConcurrency(runnableTargets, PROBE_CONCURRENCY, async (target) => {
    const res = await probeGameServer(ctx, target.serverType, target.address, {
      canSpendExtra: () => budget.canSpend(2) && budget.spend(1),
    })
    const result = res.ok
      ? res.result
      : baseOfflineResult(target.serverType, target.address, { error: res.error })
    return { target, result }
  })

  const nextStates: ServerStateRecord[] = []
  const probeOutcomeByKey = new Map<string, { probe: ServerProbeResult; state: ServerStateRecord }>()

  for (const { target, result } of probePairs) {
    const prev = prevStates.get(target.probeKey)
    let failStreak: number
    let confirmedOnline: boolean

    if (result.online) {
      failStreak = 0
      confirmedOnline = true
    } else {
      failStreak = (prev?.failStreak ?? 0) + 1
      // 若此前从未在线过（prev 不存在），首次探测失败直接判离线，避免产生幽灵离线告警；
      // 仅对之前确认在线的服务器启用 2 次连续失败防抖
      const wasOnline = prev ? prev.online : false
      confirmedOnline = wasOnline ? failStreak < 2 : false
    }

    const state: ServerStateRecord = {
      probeKey: target.probeKey,
      serverType: target.serverType,
      address: target.address,
      online: confirmedOnline,
      failStreak,
      playersOnline: confirmedOnline ? (result.online ? result.playersOnline : (prev?.playersOnline ?? null)) : 0,
      playersMax: result.online ? result.playersMax : (prev?.playersMax ?? null),
      version: result.online ? result.version : (prev?.version ?? null),
      motd: result.online ? result.motd : (prev?.motd ?? null),
      samplePlayers: result.online ? result.samplePlayers : confirmedOnline ? (prev?.samplePlayers ?? []) : [],
      lastCheckedAt: now,
    }
    nextStates.push(state)
    probeOutcomeByKey.set(target.probeKey, { probe: result, state })
  }

  const stateUpsertStmts = await upsertServerStates(ctx.db, nextStates)
  budget.spend(stateUpsertStmts)

  const pendingSubUpdates: ServerSubAnnouncementUpdate[] = []
  const pendingAlerts: Array<{
    sub: ServerSubscription
    alertText: string
    nextOnline: boolean | null
    nextOccupied: boolean | null
  }> = []

  for (const sub of activeSubs) {
    const outcome = probeOutcomeByKey.get(sub.probeKey)
    if (!outcome) continue
    const { probe, state } = outcome

    // 首次建立基线，不误发告警
    if (sub.lastAnnouncedOnline === null) {
      const baseOccupied =
        state.online && probe.online && probe.playersOnline !== null ? probe.playersOnline > 0 : state.online ? null : false
      pendingSubUpdates.push({
        subKey: sub.subKey,
        lastAnnouncedOnline: state.online,
        lastAnnouncedOccupied: baseOccupied,
        failCount: sub.failCount,
        paused: false,
      })
      continue
    }

    // 处于第 1 次失败防抖过渡态时，不做状态或人数变更推送
    if (!probe.online && state.online) {
      continue
    }

    let alertText: string | null = null
    let nextOnline = sub.lastAnnouncedOnline
    let nextOccupied = sub.lastAnnouncedOccupied

    if (sub.lastAnnouncedOnline && !state.online) {
      nextOnline = false
      nextOccupied = false
      if (sub.events.includes('status')) {
        alertText = formatServerOfflineAlert(sub)
      }
    } else if (!sub.lastAnnouncedOnline && state.online) {
      nextOnline = true
      nextOccupied = probe.playersOnline !== null ? probe.playersOnline > 0 : sub.lastAnnouncedOccupied
      if (sub.events.includes('status')) {
        alertText = formatServerRecoveredAlert(sub, probe)
      } else if (probe.playersOnline !== null && probe.playersOnline > 0 && sub.events.includes('join')) {
        alertText = formatServerJoinAlert(sub, probe)
      }
    } else if (sub.lastAnnouncedOnline && state.online && probe.online && probe.playersOnline !== null) {
      const nowOccupied = probe.playersOnline > 0
      if (sub.lastAnnouncedOccupied === null) {
        nextOccupied = nowOccupied
      } else if (!sub.lastAnnouncedOccupied && nowOccupied) {
        nextOccupied = true
        if (sub.events.includes('join')) {
          alertText = formatServerJoinAlert(sub, probe)
        }
      } else if (sub.lastAnnouncedOccupied && !nowOccupied) {
        nextOccupied = false
        if (sub.events.includes('empty')) {
          alertText = formatServerEmptyAlert(sub, probe)
        }
      }
    }

    const stateChanged = nextOnline !== sub.lastAnnouncedOnline || nextOccupied !== sub.lastAnnouncedOccupied

    if (!alertText) {
      if (stateChanged) {
        pendingSubUpdates.push({
          subKey: sub.subKey,
          lastAnnouncedOnline: nextOnline,
          lastAnnouncedOccupied: nextOccupied,
          failCount: sub.failCount,
          paused: false,
        })
      }
      continue
    }

    pendingAlerts.push({ sub, alertText, nextOnline, nextOccupied })
  }

  // 先为静默基线/状态复位预留预算（限制不超过剩余预算）
  const flushUpdates: ServerSubAnnouncementUpdate[] = []
  for (const upd of pendingSubUpdates) {
    if (!budget.spend(1)) break
    flushUpdates.push(upd)
  }

  let alertsSent = 0
  let paused = 0
  let deferred = 0

  for (const item of pendingAlerts) {
    // 每条推送消耗 2（sendMessage 含潜在 token 刷新）+ 1（D1 更新）= 3 子请求
    if (!budget.canSendMessage(3)) {
      deferred += 1
      continue
    }
    budget.recordSendMessage(3)

    const { sub, alertText, nextOnline, nextOccupied } = item
    let ok = false
    let errorDetail: string | undefined
    try {
      const res = await ctx.api.sendMessage({ scene: sub.scene, id: sub.targetId }, alertText)
      ok = res.ok
      if (!res.ok) errorDetail = res.error ?? `HTTP ${res.status}`
    } catch (err) {
      errorDetail = err instanceof Error ? err.message : String(err)
    }

    if (ok) {
      alertsSent += 1
      flushUpdates.push({
        subKey: sub.subKey,
        lastAnnouncedOnline: nextOnline,
        lastAnnouncedOccupied: nextOccupied,
        failCount: 0,
        paused: false,
      })
    } else {
      const nextFail = sub.failCount + 1
      const shouldPause = nextFail >= MAX_PUSH_FAILURES
      flushUpdates.push({
        subKey: sub.subKey,
        lastAnnouncedOnline: sub.lastAnnouncedOnline,
        lastAnnouncedOccupied: sub.lastAnnouncedOccupied,
        failCount: nextFail,
        paused: shouldPause,
      })
      if (shouldPause) {
        paused += 1
        ctx.logger.warn('游戏服订阅连续推送失败达到上限，已自动暂停', {
          subKey: sub.subKey,
          scene: sub.scene,
          targetId: sub.targetId,
          alias: sub.alias,
          failCount: nextFail,
          error: errorDetail,
        })
      }
    }
  }

  await applyServerSubUpdates(ctx.db, flushUpdates)

  return { probedServers: probePairs.length, alertsSent, paused, deferred }
}
