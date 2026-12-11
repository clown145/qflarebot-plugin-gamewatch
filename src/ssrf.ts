/**
 * 严格 SSRF 防护模块：校验所有用户提供的域名、IP 与 HTTP(S) URL，
 * 拦截回环、内网、链路本地、云元数据、CGNAT、保留段、特殊用途 IPv6、组播及非 http(s) 协议。
 */

export type SsrfValidationResult =
  | { ok: true; normalized: string; hostname: string; port?: number }
  | { ok: false; reason: string }

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'broadcasthost',
])

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.intranet',
  '.corp',
]

/** 顶级域（TLD）必须为纯字母（2-63）或 Punycode（xn--...），禁止全数字 TLD（如 127.0.0.08） */
const VALID_HOSTNAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/

function parseIpv4Part(part: string): number | null {
  if (!part) return null
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const digits = part.slice(2).replace(/^0+/, '') || '0'
    if (digits.length > 8) return null
    const val = Number.parseInt(digits, 16)
    return Number.isSafeInteger(val) && val >= 0 ? val : null
  }
  if (/^0[0-7]+$/.test(part)) {
    const digits = part.replace(/^0+/, '') || '0'
    if (digits.length > 11) return null
    const val = Number.parseInt(digits, 8)
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null
  }
  if (/^(?:0|[1-9][0-9]*)$/.test(part) && part.length <= 10) {
    const val = Number.parseInt(part, 10)
    return Number.isSafeInteger(val) && val >= 0 && val <= 0xffffffff ? val : null
  }
  return null
}

function parseIpv4ToUint32(host: string): number | null {
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4) return null

  const nums: number[] = []
  for (const part of parts) {
    const parsed = parseIpv4Part(part)
    if (parsed === null) return null
    nums.push(parsed)
  }

  if (nums.length === 1) return nums[0]! <= 0xffffffff ? nums[0]! >>> 0 : null
  if (nums.length === 2) {
    const [a, b] = nums as [number, number]
    return a <= 0xff && b <= 0xffffff ? ((a << 24) | b) >>> 0 : null
  }
  if (nums.length === 3) {
    const [a, b, c] = nums as [number, number, number]
    return a <= 0xff && b <= 0xff && c <= 0xffff ? ((a << 24) | (b << 16) | c) >>> 0 : null
  }
  const [a, b, c, d] = nums as [number, number, number, number]
  return a <= 0xff && b <= 0xff && c <= 0xff && d <= 0xff ? ((a << 24) | (b << 16) | (c << 8) | d) >>> 0 : null
}

function isBlockedIpv4Uint32(ip: number): boolean {
  const a = (ip >>> 24) & 0xff
  const b = (ip >>> 16) & 0xff
  const c = (ip >>> 8) & 0xff
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 & TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 (6to4 relay anycast)
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast & reserved/broadcast
  )
}

function isBlockedEmbeddedV4(hi: number, lo: number): boolean {
  return isBlockedIpv4Uint32(((hi << 16) | lo) >>> 0)
}

function parseIpv6ToGroups(raw: string): number[] | null {
  let text = raw.trim().toLowerCase()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  const zoneIdx = text.indexOf('%')
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx)
  if (!text.includes(':')) return null

  const halves = text.split('::')
  if (halves.length > 2) return null

  const parseHalf = (seg: string, allowIpv4: boolean): number[] | null => {
    if (!seg) return []
    const tokens = seg.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (tok.includes('.')) {
        if (!allowIpv4 || i !== tokens.length - 1) return null
        const v4 = parseIpv4ToUint32(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  if (halves.length === 1) {
    const groups = parseHalf(halves[0]!, true)
    return groups && groups.length === 8 ? groups : null
  }
  const left = parseHalf(halves[0]!, false)
  const right = parseHalf(halves[1]!, true)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  return missing >= 1 ? [...left, ...new Array<number>(missing).fill(0), ...right] : null
}

function isBlockedIpv6Groups(g: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0

  if (zero4 && g4 === 0 && g5 === 0) return true // ::/128, ::1/128, ::/96
  if (zero4 && g4 === 0 && g5 === 0xffff) return isBlockedEmbeddedV4(g6, g7) // ::ffff:0:0/96
  if (zero4 && g4 === 0xffff && g5 === 0) return isBlockedEmbeddedV4(g6, g7) // ::ffff:0:0:0/96
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 1) return true // 64:ff9b:1::/48
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isBlockedEmbeddedV4(g6, g7) // NAT64
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // 100::/64 discard
  if (g0 === 0x2001) {
    if (g1 === 0x0000) return true // Teredo 2001::/32
    if (g1 === 0x0002 && g2 === 0x0000) return true // Benchmarking 2001:2::/48
    if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return true // ORCHID / ORCHIDv2
    if (g1 === 0x0db8) return true // 2001:db8::/32 documentation
  }
  if (g0 === 0x2002 && isBlockedEmbeddedV4(g1, g2)) return true // 6to4
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true // link-local / site-local
  return (g0 & 0xff00) === 0xff00 // multicast
}

function validatePublicHostname(rawHost: string): { ok: true; hostname: string } | { ok: false; reason: string } {
  const trimmed = rawHost.trim().toLowerCase().replace(/\.+$/, '')
  if (!trimmed) return { ok: false, reason: '主机名不能为空' }
  if (trimmed.length > 253) return { ok: false, reason: '主机名过长' }
  if (/[\s/\\@?#%]/.test(trimmed)) return { ok: false, reason: '主机名包含非法字符' }

  if (BLOCKED_EXACT_HOSTS.has(trimmed) || BLOCKED_SUFFIXES.some((s) => trimmed.endsWith(s))) {
    return { ok: false, reason: `禁止访问本机或内网地址：${trimmed}` }
  }

  if (trimmed.includes(':')) {
    const groups = parseIpv6ToGroups(trimmed)
    if (!groups) return { ok: false, reason: `非法 IPv6 地址：${trimmed}` }
    if (isBlockedIpv6Groups(groups)) return { ok: false, reason: `禁止访问回环、内网或保留 IPv6 地址：${trimmed}` }
    return { ok: true, hostname: trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed }
  }

  const v4 = parseIpv4ToUint32(trimmed)
  if (v4 !== null) {
    if (isBlockedIpv4Uint32(v4)) return { ok: false, reason: `禁止访问回环、内网或保留 IPv4 地址：${trimmed}` }
    return { ok: true, hostname: `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}` }
  }

  if (!VALID_HOSTNAME_RE.test(trimmed)) return { ok: false, reason: `非法公网域名：${trimmed}` }
  return { ok: true, hostname: trimmed }
}

/** 校验用户提供的 HTTP(S) URL，拦截非 http/https 协议、凭证与所有内网/保留目标 */
export function validateHttpUrl(rawUrl: string): SsrfValidationResult {
  const input = rawUrl.trim()
  if (!input) return { ok: false, reason: 'URL 不能为空' }
  if (/[\r\n\t\0]/.test(input)) return { ok: false, reason: 'URL 包含非法控制字符' }

  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return { ok: false, reason: 'URL 格式无效，请提供完整的 http:// 或 https:// 地址' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `仅支持 http/https 协议，已拒绝：${parsed.protocol}` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL 不允许包含用户名或密码' }
  }

  const hostCheck = validatePublicHostname(parsed.hostname)
  if (!hostCheck.ok) return hostCheck

  const port = parsed.port ? Number(parsed.port) : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { ok: false, reason: `端口号无效：${parsed.port}` }
  }
  return { ok: true, normalized: parsed.toString(), hostname: hostCheck.hostname, ...(port !== undefined ? { port } : {}) }
}

/** 校验游戏服地址 host[:port] 或 [ipv6][:port]，拦截 URL 协议、路径注入和内网地址 */
export function validateHostPort(rawAddress: string, options: { requirePort?: boolean } = {}): SsrfValidationResult {
  const input = rawAddress.trim()
  if (!input) return { ok: false, reason: '服务器地址不能为空' }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    return { ok: false, reason: '该类型服务器请直接填写主机名或 IP[:端口]，不要包含协议前缀' }
  }
  if (/[\s/?#@\\]/.test(input)) return { ok: false, reason: '服务器地址包含非法字符' }

  let hostPart = ''
  let portPart: string | undefined
  if (input.startsWith('[')) {
    const close = input.indexOf(']')
    if (close < 0) return { ok: false, reason: 'IPv6 地址缺少右括号 ]' }
    hostPart = input.slice(1, close)
    const rest = input.slice(close + 1)
    if (rest) {
      if (!rest.startsWith(':')) return { ok: false, reason: 'IPv6 地址端口格式无效' }
      portPart = rest.slice(1)
    }
  } else {
    const firstColon = input.indexOf(':')
    if (firstColon >= 0 && firstColon === input.lastIndexOf(':')) {
      hostPart = input.slice(0, firstColon)
      portPart = input.slice(firstColon + 1)
    } else {
      hostPart = input
    }
  }

  const hostCheck = validatePublicHostname(hostPart)
  if (!hostCheck.ok) return hostCheck

  let port: number | undefined
  if (portPart !== undefined) {
    if (!/^\d{1,5}$/.test(portPart)) return { ok: false, reason: `端口号无效：${portPart}` }
    port = Number(portPart)
    if (port < 1 || port > 65535) return { ok: false, reason: `端口号超出范围（1-65535）：${port}` }
  } else if (options.requirePort) {
    return { ok: false, reason: '请提供服务器端口（格式：IP:端口 或 域名:端口）' }
  }

  const formattedHost = hostCheck.hostname.includes(':') ? `[${hostCheck.hostname}]` : hostCheck.hostname
  return {
    ok: true,
    normalized: port !== undefined ? `${formattedHost}:${port}` : formattedHost,
    hostname: hostCheck.hostname,
    ...(port !== undefined ? { port } : {}),
  }
}
