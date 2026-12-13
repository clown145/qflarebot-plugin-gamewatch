import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractManifest,
  normalizePlugin,
  validateManifest,
  validateToolValue,
  type BotApi,
  type DBBatchResult,
  type DBStatement,
  type Keyboard,
  type OutgoingMessage,
  type PluginServiceTool,
  type ScopedDB,
  type SendResult,
  type ToolActor,
} from '@qqbot/sdk'
import { createMockContext, createRecordingApi, runButton, runCommand } from '@qqbot/sdk/testing'
import plugin, { type Config } from './index.js'
import { fetchJson, readBoundedText } from './http.js'
import { computeNextServerState, probeGameServer } from './server.js'
import { applySteamProxy, searchSteamStore } from './steam.js'
import { validateHostPort, validateHttpUrl } from './ssrf.js'
import {
  initStore,
  saveIdempotencyRecord,
  setMetaNumber,
  upsertServerSub,
  upsertSteamGames,
  upsertSteamSub,
} from './store.js'
import { DEFAULT_CONFIG, SubrequestBudget, type ServerProbeResult, type ServerStateRecord } from './types.js'

const T0 = 1_770_000_000_000
const ACTOR_G1: ToolActor = { userId: 'u1', scene: 'group', targetId: 'g1', memberRole: 'member', isBotAdmin: false }
const ACTOR_G2: ToolActor = { userId: 'u2', scene: 'group', targetId: 'g2', memberRole: 'member', isBotAdmin: false }

function createSqliteDB(): ScopedDB {
  const sqlite = new DatabaseSync(':memory:')
  const bind = (params: unknown[]): SQLInputValue[] => params.map((p) => (p === undefined ? null : (p as SQLInputValue)))

  return {
    table: (name) => `p_gamewatch_${name}`,
    async exec(sql) {
      sqlite.exec(sql)
    },
    async run(sql, ...params) {
      return { changes: Number(sqlite.prepare(sql).run(...bind(params)).changes) }
    },
    async all<T>(sql: string, ...params: unknown[]) {
      return sqlite.prepare(sql).all(...bind(params)) as T[]
    },
    async first<T>(sql: string, ...params: unknown[]) {
      const row = sqlite.prepare(sql).get(...bind(params))
      return (row === undefined ? null : row) as T | null
    },
    async batch<T>(statements: readonly DBStatement[]) {
      const results: Array<DBBatchResult<T>> = []
      sqlite.exec('BEGIN')
      try {
        for (const s of statements) {
          const stmt = sqlite.prepare(s.sql)
          const up = s.sql.trim().toUpperCase()
          if (up.startsWith('SELECT') || up.startsWith('WITH')) {
            results.push({ changes: 0, results: stmt.all(...bind(s.params ?? [])) as T[] })
          } else {
            results.push({ changes: Number(stmt.run(...bind(s.params ?? [])).changes), results: [] })
          }
        }
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
  }
}

async function setupContext(options: { config?: Partial<Config>; api?: BotApi } = {}) {
  const warnings: Array<{ message: string; data?: unknown }> = []
  const errors: Array<{ message: string; data?: unknown }> = []
  const ctx = createMockContext(plugin, {
    db: createSqliteDB(),
    rewriteSql: true,
    config: { ...DEFAULT_CONFIG, ...options.config },
    ...(options.api ? { api: options.api } : {}),
    logger: {
      debug() {},
      info() {},
      warn: (message, data) => void warnings.push({ message, data }),
      error: (message, data) => void errors.push({ message, data }),
    },
  })
  await initStore(ctx.db)
  return { ctx, warnings, errors }
}

function createFailingApi(status = 403, error = 'forbidden'): BotApi {
  return {
    ...createRecordingApi(),
    async sendMessage(): Promise<SendResult> {
      return { ok: false, status, error, raw: null }
    },
  }
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return handler(url, init)
  })
  vi.stubGlobal('fetch', spy)
  return spy
}

function steamDetailsJson(
  appid: number,
  name: string,
  price: { initial: number; final: number; discount_percent: number; currency?: string },
) {
  return Response.json({
    [String(appid)]: {
      success: true,
      data: {
        name,
        is_free: false,
        price_overview: { currency: 'CNY', ...price },
      },
    },
  })
}

function parseSteamInputJson(url: string): Record<string, unknown> {
  const raw = new URL(url).searchParams.get('input_json')
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

function steamBrowseJson(
  items: Array<{
    appid: number
    name?: string
    success?: number
    isFree?: boolean
    finalCents?: number | null
    originalCents?: number | null
    discountPct?: number
  }>,
) {
  return Response.json({
    response: {
      store_items: items.map((it) => ({
        id: it.appid,
        appid: it.appid,
        success: it.success ?? 1,
        ...(it.name !== undefined ? { name: it.name } : {}),
        ...(it.isFree !== undefined ? { is_free: it.isFree } : {}),
        ...(it.finalCents !== undefined && it.finalCents !== null
          ? {
              best_purchase_option: {
                final_price_in_cents: String(it.finalCents),
                ...(it.originalCents !== undefined && it.originalCents !== null && it.originalCents !== it.finalCents
                  ? { original_price_in_cents: String(it.originalCents) }
                  : {}),
                ...(it.discountPct !== undefined && it.discountPct > 0 ? { discount_pct: it.discountPct } : {}),
              },
            }
          : {}),
      })),
    },
  })
}

function mcStatusJson(online: boolean, players = 0, names: string[] = [], version = 'Paper 1.21.4', motd = '§6Welcome §lMC') {
  return Response.json({
    online,
    version: { name_clean: version },
    players: { online: players, max: 20, list: names.map((n) => ({ name_clean: n })) },
    motd: { raw: motd },
  })
}

const getMarkdown = (msg: OutgoingMessage | undefined) => (!msg || typeof msg === 'string' ? '' : (msg.markdown?.content ?? ''))
const getText = (msg: OutgoingMessage | undefined) => (!msg ? '' : typeof msg === 'string' ? msg : (msg.text ?? msg.markdown?.content ?? ''))
const getKeyboardRows = (msg: OutgoingMessage | undefined) => (!msg || typeof msg === 'string' || !msg.keyboard ? [] : ((msg.keyboard as Keyboard).content?.rows ?? []))
const findButton = (msg: OutgoingMessage | undefined, id: string) => getKeyboardRows(msg).flatMap((r) => r.buttons).find((b) => b.id === id)

function assertValidKeyboard(msg: OutgoingMessage | undefined) {
  const rows = getKeyboardRows(msg)
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.length).toBeLessThanOrEqual(5)
  const ids = new Set<string>()
  for (const row of rows) {
    expect(row.buttons.length).toBeGreaterThan(0)
    expect(row.buttons.length).toBeLessThanOrEqual(5)
    for (const btn of row.buttons) {
      expect(btn.render_data.label.length).toBeLessThanOrEqual(10)
      expect(btn.render_data.visited_label).toBeTruthy()
      expect(btn.render_data.visited_label!.length).toBeLessThanOrEqual(10)
      expect(btn.action.type).not.toBe(0)
      if (btn.id) {
        expect(ids.has(btn.id)).toBe(false)
        ids.add(btn.id)
      }
    }
  }
  expect(getMarkdown(msg)).not.toMatch(/^>/m)
}

async function runPollCron(ctx: ReturnType<typeof createMockContext<Config>>, scheduledAt: number) {
  await normalizePlugin(plugin).cron.find((c) => c.name === 'poll')!.handler({ ctx, job: 'poll', scheduledAt })
}

async function invokeTool(
  ctx: ReturnType<typeof createMockContext<Config>>,
  toolName: keyof NonNullable<typeof plugin.tools>,
  input: unknown,
  actor = ACTOR_G1,
  idempotencyKey = 'idem-default',
  signal = new AbortController().signal,
) {
  const tool = plugin.tools![toolName] as PluginServiceTool<Config>
  const svc = plugin.services![tool.service]!(ctx) as Record<string, (...args: unknown[]) => Promise<unknown>>
  const call = { ctx, input, actor, caller: { plugin: 'test-agent', botId: ctx.botId }, callId: 'c1', idempotencyKey, signal, deadline: Date.now() + 10_000 }
  const args = tool.mapInput ? await tool.mapInput(call) : [input]
  return tool.mapOutput(await svc[tool.method]!(...args))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('manifest, metadata & core primitives', () => {
  it('清单校验零错误、密钥标记 writeOnly、按钮精简且工具 Schema 生效', () => {
    const manifest = extractManifest(plugin, { version: '0.1.0' })
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.apiVersion).toBe(5)
    expect(manifest.hasMiddleware).toBe(false)
    expect(manifest.permissions).toEqual(['net', 'db', 'proactive'])
    expect(manifest.buttons.map((b) => b.id)).toEqual(['gw_pick0', 'gw_pick1', 'gw_pick2', 'gw_pick3', 'gw_pick4', 'gw_sub', 'gw_sub_alt'])

    const props = (manifest.configSchema as { properties: Record<string, Record<string, unknown>> }).properties
    expect(props['steam_proxy_url']).toBeDefined()
    expect(props['itad_api_key']?.['writeOnly']).toBe(true)
    expect(props['steam_web_api_key']?.['writeOnly']).toBe(true)
    expect(props['custom_probe_token']?.['writeOnly']).toBe(true)

    const steamSubTool = manifest.tools!.find((t) => t.name === 'steam_subscribe')!
    expect(validateToolValue(steamSubTool.inputSchema, { action: 'add', query: '1245620', country: 'JP' })).toBeNull()
    expect(validateToolValue(steamSubTool.inputSchema, { action: 'add', query: '1245620', country: 'XX' })).not.toBeNull()

    const srvSubTool = manifest.tools!.find((t) => t.name === 'server_subscribe')!
    expect(validateToolValue(srvSubTool.inputSchema, { action: 'add', alias: 'my mc', address: 'mc.example.com' })).not.toBeNull()
    expect(validateToolValue(srvSubTool.inputSchema, { action: 'add', alias: '我的MC', address: 'mc.example.com' })).toBeNull()
  })

  it('SubrequestBudget.charge 无条件记账防止低估漂移，tryReserveSend 双重限流', () => {
    const b = new SubrequestBudget(6, 2, 1)
    b.charge(4) // used = 5
    expect(b.canReserve(2)).toBe(false)
    expect(b.tryReserve(1)).toBe(true) // used = 6
    expect(b.tryReserve(1)).toBe(false)

    // 即使超过上限，charge 仍继续累加，不静默丢账
    b.charge(2)
    expect(b.canReserve(0)).toBe(false)

    const sendBudget = new SubrequestBudget(20, 2, 0)
    expect(sendBudget.tryReserveSend(2)).toBe(true)
    expect(sendBudget.tryReserveSend(2)).toBe(true)
    expect(sendBudget.tryReserveSend(2)).toBe(false) // 达 maxSends=2
  })

  it('computeNextServerState 统一处理在线恢复、2 次失败防抖与从未在线基线', () => {
    const baseProbe = (online: boolean, playersOnline: number | null = null): ServerProbeResult => ({
      serverType: 'mc_java',
      address: 'mc.example.com',
      probeKey: 'mc_java:mc.example.com',
      online,
      playersOnline,
      playersMax: 20,
      samplePlayers: online && playersOnline ? ['Steve'] : [],
      version: '1.21',
      motd: 'MC',
      map: null,
      latencyMs: 10,
      httpStatus: 200,
    })

    // 从未在线首次失败 -> 立即判离线（failStreak=1），不虚构在线态
    const neverUp = computeNextServerState(undefined, baseProbe(false), T0)
    expect(neverUp).toMatchObject({ online: false, failStreak: 1, playersOnline: 0 })

    // 在线 -> 第 1 次失败防抖维持 online=true 且保留上次人数与玩家
    const onlineState: ServerStateRecord = computeNextServerState(undefined, baseProbe(true, 3), T0)
    const blip = computeNextServerState(onlineState, baseProbe(false), T0 + 1000)
    expect(blip).toMatchObject({ online: true, failStreak: 1, playersOnline: 3, samplePlayers: ['Steve'] })

    // 第 2 次连续失败 -> 确认离线
    const down = computeNextServerState(blip, baseProbe(false), T0 + 2000)
    expect(down).toMatchObject({ online: false, failStreak: 2, playersOnline: 0, samplePlayers: [] })

    // 恢复上线 -> failStreak 归零
    const recovered = computeNextServerState(down, baseProbe(true, 1), T0 + 3000)
    expect(recovered).toMatchObject({ online: true, failStreak: 0, playersOnline: 1 })
  })
})

describe('SSRF protection', () => {
  it('拦截内网/回环、超长前导零 IPv4、数字 TLD、Teredo/ORCHID/Benchmarking/6to4 与非法协议，放行公网与 Punycode', () => {
    const blockedHosts = [
      'localhost', 'sub.localhost', 'server.local', 'db.internal', 'metadata.google.internal', 'redis',
      '127.0.0.1', '127.1', '0177.0.0.1', '00000000000000000177.0.0.1', '0x0000000000000007f.0.0.1',
      '127.0.0.08', '0177.0.0.08', '127.0.0.1.999', 'example.1234', '2130706433',
      '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1:25565', '192.88.99.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '::1', '[::1]:25565', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::127.0.0.1', '2002:7f00:0001::1',
      '127.0.0.1::1', '2001::1', '2001:0:4136:e378::1', '2001:2::1', '2001:10::1', '2001:20::1',
    ]
    for (const h of blockedHosts) expect(validateHostPort(h).ok, h).toBe(false)

    const blockedUrls = [
      'file:///etc/passwd', 'ftp://example.com', 'gopher://127.0.0.1:6379/', 'https://user:pass@example.com/status',
      'http://127.0.0.1/s', 'http://00000000000000000177.0.0.1/s', 'http://192.88.99.1/s', 'http://169.254.169.254/latest/',
      'http://[2001::1]/s', 'http://[2001:2::1]/s', 'http://[2001:20::1]/s',
    ]
    for (const u of blockedUrls) expect(validateHttpUrl(u).ok, u).toBe(false)

    expect(validateHostPort('mc.hypixel.net').ok).toBe(true)
    expect(validateHostPort('mc.example.xn--fiqs8s').ok).toBe(true)
    expect(validateHostPort('1.1.1.1:27015', { requirePort: true }).ok).toBe(true)
    expect(validateHostPort('1.1.1.1', { requirePort: true }).ok).toBe(false)
    expect(validateHostPort('[2606:4700:4700::1111]:25565').ok).toBe(true)
    expect(validateHttpUrl('https://status.example.com/health').ok).toBe(true)
  })
})

describe('Steam query, 3-tier fallback, proxy SSRF, ITAD storelow/v2 & caching', () => {
  it('主通道 api.steampowered.com 搜索候选点选、仅采信 ITAD storelow/v2 Steam(61)、二次查询复用 D1 缓存 itad_id 且按钮保留区域', async () => {
    const fetchSpy = mockFetch((url) => {
      if (url.includes('SearchSuggestions/v1')) {
        return steamBrowseJson([
          { appid: 1245620, name: 'ELDEN RING', finalCents: 17880, originalCents: 29800, discountPct: 40 },
          { appid: 730, name: 'Counter-Strike 2', isFree: true },
          { appid: 999001, name: 'Upcoming Game' },
        ])
      }
      if (url.includes('GetItems/v1')) {
        return steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 17880, originalCents: 29800, discountPct: 40 }])
      }
      if (url.includes('/lookup/id/shop/61/v1')) return Response.json({ 'app/1245620': 'itad-elden' })
      if (url.includes('/games/storelow/v2')) {
        return Response.json([
          {
            id: 'itad-elden',
            lows: [
              { shop: { id: 6, name: 'Fanatical' }, price: { amount: 120, amountInt: 12000, currency: 'CNY' }, cut: 60, timestamp: '2025-05-01T00:00:00Z' },
              { shop: { id: 61, name: 'Steam' }, price: { amount: 178.8, amountInt: 17880, currency: 'CNY' }, cut: 40, timestamp: '2025-06-27T00:00:00Z' },
            ],
          },
        ])
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext({ config: { itad_api_key: 'itad-k' } })

    const searchRes = await runCommand(plugin, 'steam', 'Elden Ring', { ctx })
    assertValidKeyboard(searchRes.replies[0])
    const searchMd = getMarkdown(searchRes.replies[0])
    expect(searchMd).toContain('现价：免费')
    expect(searchMd).toContain('免费/暂无定价')
    // 主通道成功时绝不请求 store.steampowered.com
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('store.steampowered.com'))).toBe(false)

    const pickBtn = findButton(searchRes.replies[0], 'gw_pick0')!
    const pickRes = await runButton(plugin, 'gw_pick0', pickBtn.action.data!, { ctx })
    assertValidKeyboard(pickRes.session.replies[0])
    expect(getMarkdown(pickRes.session.replies[0])).toContain('平史低')
    expect(getMarkdown(pickRes.session.replies[0])).not.toContain('¥120')

    // 关键断言：二次查同 AppID 必须复用 D1 缓存的 itad_id，绝不再次调用 /lookup/id/shop/61/v1
    const lookupCount = () => fetchSpy.mock.calls.filter(([u]) => String(u).includes('/lookup/id/shop/61/v1')).length
    expect(lookupCount()).toBe(1)
    await runCommand(plugin, 'steam', '1245620', { ctx })
    expect(lookupCount()).toBe(1)
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/games/overview/v2'))).toBe(false)

    // 按钮订阅保留卡片携带的 JP 区域
    const subBtn = await runButton(plugin, 'gw_sub', 'hist_low:1245620:JP', { ctx })
    expect(getText(subBtn.session.replies[0])).toContain('JP')
    expect((await ctx.db.first<{ country: string }>('SELECT country FROM {steam_subs} WHERE appid = 1245620'))?.country).toBe('JP')
  })

  it('主通道 api.steampowered.com 正常返回 0 命中或 success!=1 时直接判 NOT_FOUND，不误触发 Tier 2/3 降级', async () => {
    const fetchSpy = mockFetch((url) => {
      if (url.includes('SearchSuggestions/v1')) return Response.json({ response: {} })
      if (url.includes('GetItems/v1')) return steamBrowseJson([{ appid: 99999999, success: 2 }])
      return new Response('should not be called', { status: 500 })
    })

    const { ctx } = await setupContext({ config: { itad_api_key: 'itad-k' } })
    const noHit = await invokeTool(ctx, 'steam_price', { query: '不存在的游戏xyz' })
    expect(noHit.status).toBe('failed')
    expect(noHit.error).toMatchObject({ code: 'NOT_FOUND', retryable: false })

    const noApp = await invokeTool(ctx, 'steam_price', { query: '99999999' })
    expect(noApp.status).toBe('failed')
    expect(noApp.error).toMatchObject({ code: 'NOT_FOUND', retryable: false })
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('store.steampowered.com') || String(u).includes('isthereanydeal.com'))).toBe(false)
  })

  it('Tier 1 (api.steampowered.com) 403 自动降级 Tier 2 (store.steampowered.com) 并携带真实浏览器请求头', async () => {
    const seenHeaders: Array<{ url: string; ua: string | null; lang: string | null }> = []
    mockFetch((url, init) => {
      const h = new Headers(init?.headers)
      seenHeaders.push({ url, ua: h.get('user-agent'), lang: h.get('accept-language') })
      if (url.includes('api.steampowered.com')) return new Response('forbidden', { status: 403 })
      if (url.includes('store.steampowered.com/api/storesearch')) {
        return Response.json({
          items: [{ id: 1245620, name: 'ELDEN RING', price: { currency: 'CNY', initial: 29800, final: 17880 } }],
        })
      }
      if (url.includes('store.steampowered.com/api/appdetails')) {
        return steamDetailsJson(1245620, '艾尔登法环', { initial: 29800, final: 17880, discount_percent: 40 })
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext()
    const res = await invokeTool(ctx, 'steam_price', { query: 'ELDEN RING' })
    expect(res.status).toBe('success')
    expect((res.output as { card: { appid: number; priceCents: number } }).card).toMatchObject({ appid: 1245620, priceCents: 17880 })

    // 断言 Tier 1 与 Tier 2 均携带浏览器 User-Agent 与 Accept-Language
    const t1 = seenHeaders.find((s) => s.url.includes('api.steampowered.com'))
    const t2 = seenHeaders.find((s) => s.url.includes('store.steampowered.com'))
    expect(t1?.ua).toContain('Mozilla/5.0')
    expect(t1?.lang).toContain('zh-CN')
    expect(t2?.ua).toContain('Mozilla/5.0')
    expect(t2?.lang).toContain('zh-CN')

    // Cron 批量轮询同样在 Tier 1 403 时自动降级 Tier 2 (appdetails?filters=price_overview) 并推送
    await upsertSteamSub(ctx.db, {
      scene: 'group', targetId: 'g-t2', appid: 1245620, country: 'CN', gameName: '艾尔登法环', mode: 'any_sale', targetCents: null, createdBy: 'u1',
    })
    await runPollCron(ctx, T0)
    expect(ctx.api.calls.filter((c) => c.path === 'send:group:g-t2')).toHaveLength(1)
    expect(seenHeaders.some((s) => s.url.includes('filters=price_overview') && s.ua?.includes('Mozilla/5.0'))).toBe(true)
  })

  it('Tier 1 与 Tier 2 同时 403 时自动降级 Tier 3 (ITAD) 完成搜索、单游戏查价、F2P 识别与 Cron 去重批量轮询', async () => {
    const fetchSpy = mockFetch((url, init) => {
      if (url.includes('steampowered.com')) return new Response('akamai 403', { status: 403 })
      if (url.includes('/games/search/v1')) {
        return Response.json([
          { id: 'itad-elden', title: 'ELDEN RING' },
          { id: 'itad-cs2', title: 'Counter-Strike 2' },
          { id: 'itad-promo', title: 'Free Promo Game' },
        ])
      }
      if (url.includes('/lookup/shop/61/id/v1')) {
        return Response.json({
          'itad-elden': ['app/1245620'],
          'itad-cs2': ['app/730'],
          'itad-promo': ['app/555001'],
        })
      }
      if (url.includes('/lookup/id/shop/61/v1')) {
        const body = JSON.parse(String(init?.body ?? '[]')) as string[]
        const out: Record<string, string | null> = {}
        for (const k of body) {
          if (k === 'app/1245620') out[k] = 'itad-elden'
          else if (k === 'app/730') out[k] = 'itad-cs2'
          else if (k === 'app/555001') out[k] = 'itad-promo'
          else out[k] = null
        }
        return Response.json(out)
      }
      if (url.includes('/games/prices/v3')) {
        return Response.json([
          {
            id: 'itad-elden',
            deals: [
              {
                shop: { id: 61, name: 'Steam' },
                price: { amount: 149, amountInt: 14900, currency: 'CNY' },
                regular: { amount: 298, amountInt: 29800, currency: 'CNY' },
                cut: 50,
                storeLow: { amount: 149, amountInt: 14900, currency: 'CNY' },
              },
            ],
          },
          {
            id: 'itad-cs2',
            deals: [
              {
                shop: { id: 61, name: 'Steam' },
                price: { amount: 0, amountInt: 0, currency: 'CNY' },
                regular: { amount: 0, amountInt: 0, currency: 'CNY' },
                cut: 0,
              },
            ],
          },
          {
            id: 'itad-promo',
            deals: [
              {
                shop: { id: 61, name: 'Steam' },
                price: { amount: 0, amountInt: 0, currency: 'CNY' },
                regular: { amount: 59, amountInt: 5900, currency: 'CNY' },
                cut: 100,
              },
            ],
          },
        ])
      }
      if (url.includes('/games/storelow/v2')) {
        return Response.json([
          {
            id: 'itad-elden',
            lows: [{ shop: { id: 61 }, price: { amount: 149, amountInt: 14900, currency: 'CNY' }, cut: 50, timestamp: '2025-11-20T00:00:00Z' }],
          },
        ])
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext({ config: { itad_api_key: 'itad-k', steam_poll_minutes: 60 } })

    // 1) 搜索降级到 ITAD（准确区分 F2P 与 -100% 限免促销）
    const searchRes = await searchSteamStore('Elden', 'CN', 5000, { itadApiKey: 'itad-k' })
    expect(searchRes.error).toBeUndefined()
    expect(searchRes.hits).toHaveLength(3)
    expect(searchRes.hits[0]).toMatchObject({ appid: 1245620, name: 'ELDEN RING', priceCents: 14900, discountPct: 50, isFree: false })
    expect(searchRes.hits[1]).toMatchObject({ appid: 730, isFree: true })
    expect(searchRes.hits[2]).toMatchObject({ appid: 555001, priceCents: 0, originalCents: 5900, discountPct: 100, isFree: false })

    // 2) 单游戏查价降级到 ITAD：F2P 订阅被拒（FREE_GAME），-100% 限免允许订阅
    const priceRes = await invokeTool(ctx, 'steam_price', { query: '1245620' })
    expect(priceRes.status).toBe('success')
    expect((priceRes.output as { card: { priceCents: number; histLowCents: number; histLowStatus: string } }).card).toMatchObject({
      priceCents: 14900,
      histLowCents: 14900,
      histLowStatus: 'match_low',
    })
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '730' })).error).toMatchObject({ code: 'FREE_GAME' })
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '555001' })).status).toBe('success')

    // 3) Cron 批量轮询降级到 ITAD：含未映射游戏 888888 时，/lookup/id/shop/61/v1 本轮只调用 1 次不重复调用
    const { ctx: ctxBatch } = await setupContext({ config: { itad_api_key: 'itad-k', steam_poll_minutes: 60 } })
    await upsertSteamSub(ctxBatch.db, {
      scene: 'group', targetId: 'g-itad', appid: 1245620, country: 'CN', gameName: 'ELDEN RING', mode: 'any_sale', targetCents: null, createdBy: 'u1',
    })
    await upsertSteamSub(ctxBatch.db, {
      scene: 'group', targetId: 'g-itad', appid: 888888, country: 'CN', gameName: 'Unmapped', mode: 'any_sale', targetCents: null, createdBy: 'u1',
    })
    fetchSpy.mockClear()
    await runPollCron(ctxBatch, T0)
    expect(ctxBatch.api.calls.filter((c) => c.path === 'send:group:g-itad')).toHaveLength(1)
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/lookup/id/shop/61/v1'))).toHaveLength(1)
  })

  it('GetItems/v1 返回 { response: {} } 或数组 response、SearchSuggestions/v1 返回异常格式时自动降级 Tier 2', async () => {
    mockFetch((url) => {
      if (url.includes('GetItems/v1')) return Response.json({ response: {} })
      if (url.includes('SearchSuggestions/v1')) return Response.json({ response: [] })
      if (url.includes('store.steampowered.com/api/storesearch')) {
        return Response.json({ items: [{ id: 1245620, name: 'ELDEN RING', price: { currency: 'CNY', initial: 29800, final: 17880 } }] })
      }
      if (url.includes('store.steampowered.com/api/appdetails')) {
        return steamDetailsJson(1245620, '艾尔登法环', { initial: 29800, final: 14900, discount_percent: 50 })
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext({ config: { steam_poll_minutes: 60 } })
    const searchRes = await searchSteamStore('Elden', 'CN', 5000)
    expect(searchRes.error).toBeUndefined()
    expect(searchRes.hits[0]?.appid).toBe(1245620)

    const singleRes = await invokeTool(ctx, 'steam_price', { query: '1245620' })
    expect(singleRes.status).toBe('success')
    expect((singleRes.output as { card: { priceCents: number } }).card.priceCents).toBe(14900)

    await upsertSteamSub(ctx.db, {
      scene: 'group', targetId: 'g-malformed', appid: 1245620, country: 'CN', gameName: '艾尔登法环', mode: 'any_sale', targetCents: null, createdBy: 'u1',
    })
    await runPollCron(ctx, T0)
    expect(ctx.api.calls.filter((c) => c.path === 'send:group:g-malformed')).toHaveLength(1)
  })

  it('三级降级共享总截止时间（<=10.5s），Tier 1/2 封顶为 Tier 3 留足预算，预算耗尽立即中止', async () => {
    let now = T0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const origSetTimeout = globalThis.setTimeout
    const recordedTimeouts: number[] = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: Parameters<typeof globalThis.setTimeout>[0], ms?: number, ...args: unknown[]) => {
      if (typeof ms === 'number') recordedTimeouts.push(ms)
      return origSetTimeout(fn, ms, ...(args as []))
    }) as typeof globalThis.setTimeout)

    // 1) timeoutMs=15000 被总预算封顶到 10500ms：Tier 1 <=4000ms，Tier 2 <=3500ms，留 >=3000ms 给 Tier 3 成功完成
    mockFetch((url) => {
      if (url.includes('api.steampowered.com')) {
        now += 4000
        return new Response('timeout', { status: 504 })
      }
      if (url.includes('store.steampowered.com')) {
        now += 3500
        return new Response('timeout', { status: 504 })
      }
      if (url.includes('/games/search/v1')) {
        now += 500
        return Response.json([{ id: 'itad-1', title: 'Game 1' }])
      }
      if (url.includes('/lookup/shop/61/id/v1')) {
        now += 500
        return Response.json({ 'itad-1': ['app/100'] })
      }
      if (url.includes('/games/prices/v3')) {
        return Response.json([{ id: 'itad-1', deals: [{ shop: { id: 61 }, price: { amount: 50, currency: 'CNY' }, regular: { amount: 100, currency: 'CNY' }, cut: 50 }] }])
      }
      return new Response('404', { status: 404 })
    })

    const res = await searchSteamStore('Game', 'CN', 15_000, { itadApiKey: 'itad-k' })
    expect(res.error).toBeUndefined()
    expect(res.hits[0]?.appid).toBe(100)
    expect(recordedTimeouts[0]).toBe(4000) // Tier 1 cap
    expect(recordedTimeouts[1]).toBe(3500) // Tier 2 cap
    expect(recordedTimeouts[2]).toBe(3000) // Tier 3 search remaining (10500 - 4000 - 3500)
    expect(recordedTimeouts[3]).toBe(2500) // Tier 3 map remaining
    expect(recordedTimeouts[4]).toBe(2000) // Tier 3 prices remaining

    // 2) 若 Tier 1 直接耗尽整个总预算（>=10500ms），立即返回超时不再调用 Tier 2/3
    const exhaustedSpy = mockFetch(() => {
      now += 10_600
      return new Response('hang', { status: 504 })
    })
    const exhausted = await searchSteamStore('Game', 'CN', 15_000, { itadApiKey: 'itad-k' })
    expect(exhausted.errorCode).toBe('UPSTREAM_ERROR')
    expect(exhausted.error).toContain('总超时预算')
    expect(exhaustedSpy).toHaveBeenCalledTimes(1)
  })

  it('Tier 1 请求期间 AbortSignal 中止立即透传 AbortError，不触发 Tier 2/3 降级', async () => {
    const ac = new AbortController()
    const fetchSpy = mockFetch((_url, init) => {
      ac.abort(new Error('caller cancelled'))
      if (init?.signal?.aborted) {
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      }
      return new Response('err', { status: 403 })
    })

    const { ctx } = await setupContext({ config: { itad_api_key: 'itad-k' } })
    await expect(invokeTool(ctx, 'steam_price', { query: 'Elden Ring' }, ACTOR_G1, 'k-abort', ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('api.steampowered.com')
  })

  it('steam_proxy_url 支持 {url} 与 ?url= 重写、绝不代理 ITAD、拦截内网代理且代理 302 触发 SSRF 拒跟', async () => {
    // 1) 模板与拼接单元测试 + SSRF 拦截
    const t1 = applySteamProxy('https://api.steampowered.com/x?a=1', 'https://proxy.example.com/fetch?target={url}')
    expect(t1.ok && t1.proxied && t1.url === 'https://proxy.example.com/fetch?target=https%3A%2F%2Fapi.steampowered.com%2Fx%3Fa%3D1').toBe(true)

    const t2 = applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com/steam')
    expect(t2.ok && t2.proxied && t2.url === 'https://proxy.example.com/steam?url=https%3A%2F%2Fapi.steampowered.com%2Fx').toBe(true)

    const t3 = applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com/steam?token=abc')
    expect(t3.ok && t3.proxied && t3.url === 'https://proxy.example.com/steam?token=abc&url=https%3A%2F%2Fapi.steampowered.com%2Fx').toBe(true)

    expect(applySteamProxy('https://api.steampowered.com/x', 'http://127.0.0.1:8080').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'http://169.254.169.254/{url}').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'https://{url}.evil.com/p').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com/steam#foo').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com/steam#{url}').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com/steam#').ok).toBe(false)
    expect(applySteamProxy('https://api.steampowered.com/x', 'https://proxy.example.com:{url}/steam').ok).toBe(false)

    // 2) 合法代理只代理 Steam 域名，ITAD 直连且代理请求带 redirect: 'manual'
    const calls: Array<{ url: string; redirect?: RequestInit['redirect'] }> = []
    mockFetch((url, init) => {
      calls.push({ url, redirect: init?.redirect })
      if (url.startsWith('https://proxy.example.com/p?url=')) {
        return steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 17880, originalCents: 29800, discountPct: 40 }])
      }
      if (url.includes('/lookup/id/shop/61/v1')) return Response.json({ 'app/1245620': 'itad-elden' })
      if (url.includes('/games/storelow/v2')) {
        return Response.json([{ id: 'itad-elden', lows: [{ shop: { id: 61 }, price: { amount: 178.8, amountInt: 17880, currency: 'CNY' }, timestamp: '2025-06-27T00:00:00Z' }] }])
      }
      return new Response('unexpected', { status: 404 })
    })
    const { ctx: ctxProxy } = await setupContext({ config: { steam_proxy_url: 'https://proxy.example.com/p', itad_api_key: 'k' } })
    const proxyRes = await invokeTool(ctxProxy, 'steam_price', { query: '1245620' })
    expect(proxyRes.status).toBe('success')
    expect(calls[0]?.url.startsWith('https://proxy.example.com/p?url=https%3A%2F%2Fapi.steampowered.com')).toBe(true)
    expect(calls[0]?.redirect).toBe('manual')
    expect(calls.filter((c) => c.url.includes('isthereanydeal.com')).every((c) => c.url.startsWith('https://api.isthereanydeal.com/'))).toBe(true)

    // 3) 非法内网代理直接报 SSRF_OR_INVALID_ADDRESS (retryable: false)，绝不静默降级直连
    const directSpy = mockFetch(() => steamBrowseJson([{ appid: 1245620, name: 'Should Not Hit' }]))
    const { ctx: ctxBadProxy } = await setupContext({ config: { steam_proxy_url: 'http://127.0.0.1:8080/proxy' } })
    const badRes = await invokeTool(ctxBadProxy, 'steam_price', { query: '1245620' })
    expect(badRes.status).toBe('failed')
    expect(badRes.error).toMatchObject({ code: 'SSRF_OR_INVALID_ADDRESS', retryable: false })
    expect(directSpy).not.toHaveBeenCalled()

    // 4) 代理返回 302 重定向到内网元数据地址时由 redirect:'manual' 拦下并报 SSRF_OR_INVALID_ADDRESS
    const redirSpy = mockFetch(() => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }))
    const { ctx: ctxRedirProxy } = await setupContext({ config: { steam_proxy_url: 'https://proxy.example.com/p' } })
    const redirRes = await invokeTool(ctxRedirProxy, 'steam_price', { query: '1245620' })
    expect(redirRes.status).toBe('failed')
    expect(redirRes.error).toMatchObject({ code: 'SSRF_OR_INVALID_ADDRESS', retryable: false })
    expect(redirSpy).toHaveBeenCalledTimes(1)
  })

  it('ITAD 正确缩放零小数货币 JPY（amount * 100）、拒绝跨币种混算，且 upsertSteamGames 换币种不留脏值', async () => {
    mockFetch((url) => {
      if (url.includes('GetItems/v1')) {
        const input = parseSteamInputJson(url) as { ids?: Array<{ appid?: number }>; context?: { country_code?: string } }
        const appid = input.ids?.[0]?.appid
        const cc = input.context?.country_code
        if (appid === 1245620 && cc === 'JP') {
          return steamBrowseJson([{ appid: 1245620, name: 'ELDEN RING', finalCents: 902000, originalCents: 924000, discountPct: 2 }])
        }
        if (appid === 1091500 && cc === 'CN') {
          return steamBrowseJson([{ appid: 1091500, name: '赛博朋克 2077', finalCents: 14900, originalCents: 29800, discountPct: 50 }])
        }
      }
      if (url.includes('/lookup/id/shop/61/v1')) return Response.json({ 'app/1245620': 'itad-jp', 'app/1091500': 'itad-usd' })
      if (url.includes('/games/storelow/v2') && url.includes('country=JP')) {
        return Response.json([{ id: 'itad-jp', lows: [{ shop: { id: 61 }, price: { amount: 9020, amountInt: 9020, currency: 'JPY' }, timestamp: '2025-07-01T00:00:00Z' }] }])
      }
      if (url.includes('/games/storelow/v2') && url.includes('country=CN')) {
        return Response.json([{ id: 'itad-usd', lows: [{ shop: { id: 61 }, price: { amount: 29.99, amountInt: 2999, currency: 'USD' }, timestamp: '2025-07-01T00:00:00Z' }] }])
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx: ctxJp } = await setupContext({ config: { steam_country: 'JP', itad_api_key: 'k' } })
    const jp = await invokeTool(ctxJp, 'steam_price', { query: '1245620', country: 'JP' })
    expect((jp.output as { card: { histLowCents: number; histLowStatus: string } }).card).toMatchObject({ histLowCents: 902000, histLowStatus: 'match_low' })

    const { ctx: ctxCn, warnings } = await setupContext({ config: { steam_country: 'CN', itad_api_key: 'k' } })
    // 预先种入一条旧 USD 缓存，验证换币种 UPSERT 时清空旧史低/追踪低价
    await upsertSteamGames(ctxCn.db, [{
      cacheKey: 'CN:1091500', appid: 1091500, country: 'CN', name: 'Old', itadId: 'itad-usd',
      priceCents: 2999, originalCents: 5999, discountPct: 50, currency: 'USD', histLowCents: 1999, histLowAt: T0, seenLowCents: 1999, updatedAt: T0,
    }])
    const cn = await invokeTool(ctxCn, 'steam_price', { query: '1091500', country: 'CN' })
    expect((cn.output as { card: { histLowCents: number | null; seenLowCents: number } }).card).toMatchObject({ histLowCents: null, seenLowCents: 14900 })
    expect(warnings.some((w) => w.message.includes('币种'))).toBe(true)
  })

  it('未配置 ITAD Key 或 ITAD 502 时优雅降级展示 Steam 现价与本地追踪最低价', async () => {
    mockFetch((url) =>
      url.includes('GetItems/v1')
        ? steamBrowseJson([{ appid: 1091500, name: '赛博朋克 2077', finalCents: 14900, originalCents: 29800, discountPct: 50 }])
        : new Response('bad gateway', { status: 502 }),
    )

    const { ctx: ctxNoKey } = await setupContext({ config: { itad_api_key: '' } })
    expect(getMarkdown((await runCommand(plugin, 'steam', '1091500', { ctx: ctxNoKey })).replies[0])).toContain('本地追踪最低')

    const { ctx: ctxErr, warnings } = await setupContext({ config: { itad_api_key: 'k' } })
    expect(getMarkdown((await runCommand(plugin, 'steam', '1091500', { ctx: ctxErr })).replies[0])).toContain('ITAD 史低查询暂时不可用')
    expect(warnings.length).toBeGreaterThan(0)
  })
})

describe('Steam subscriptions, sale cycles & cron staggering', () => {
  it('/steam 订阅 中文带数字标题不误拆目标价，裸数字无命中再回退拆价，列表/退订/上限正常', async () => {
    mockFetch((url) => {
      if (url.includes('SearchSuggestions/v1')) {
        const term = parseSteamInputJson(url).search_term
        if (term === '赛博朋克 2077') return steamBrowseJson([{ appid: 1091500, name: '赛博朋克 2077' }])
        if (term === '生化危机 4') return steamBrowseJson([{ appid: 2050650, name: '生化危机 4' }])
        if (term === '艾尔登法环') return steamBrowseJson([{ appid: 1245620, name: '艾尔登法环' }])
        return steamBrowseJson([])
      }
      if (url.includes('GetItems/v1')) {
        const appid = (parseSteamInputJson(url).ids as Array<{ appid: number }> | undefined)?.[0]?.appid
        if (appid === 1091500) return steamBrowseJson([{ appid: 1091500, name: '赛博朋克 2077', finalCents: 29800, originalCents: 29800 }])
        if (appid === 2050650) return steamBrowseJson([{ appid: 2050650, name: '生化危机 4', finalCents: 24800, originalCents: 24800 }])
        if (appid === 1245620) return steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 29800, originalCents: 29800 }])
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext({ config: { max_subs_per_target: 2 } })
    expect(getText((await runCommand(plugin, 'steam 订阅', '赛博朋克 2077', { ctx })).replies[0])).toContain('任意打折')
    expect(getText((await runCommand(plugin, 'steam 订阅', '生化危机 4', { ctx })).replies[0])).toContain('任意打折')
    expect(getText((await runCommand(plugin, 'steam 订阅', '艾尔登法环 150', { ctx })).replies[0])).toContain('已达上限（2 个）')

    expect(getText((await runCommand(plugin, 'steam 退订', '生化危机', { ctx })).replies[0])).toContain('已取消订阅')
    expect(getText((await runCommand(plugin, 'steam 订阅', '艾尔登法环 150', { ctx })).replies[0])).toContain('≤ ¥150')
    expect(getText((await runCommand(plugin, 'steam 列表', '', { ctx })).replies[0])).toContain('艾尔登法环')
  })

  it('长促销同价不刷屏、再降立推、退促复位防抖动、改规则重置提醒状态、推送无裸 URL', async () => {
    let price = { initial: 29800, final: 17880, discount_percent: 40 }
    mockFetch(() =>
      steamBrowseJson([
        { appid: 1245620, name: '艾尔登法环', finalCents: price.final, originalCents: price.initial, discountPct: price.discount_percent },
      ]),
    )

    const { ctx } = await setupContext({ config: { steam_poll_minutes: 60, notify_cooldown_hours: 24 } })
    await runCommand(plugin, 'steam 订阅', '1245620 打折', { ctx, session: { targetId: 'g1' } })
    const sends = () => ctx.api.calls.filter((c) => c.path === 'send:group:g1')

    await runPollCron(ctx, T0)
    expect(sends()).toHaveLength(1)
    expect(String((sends()[0]!.body as { message: string }).message)).not.toContain('https://')

    // 48h 后仍同价 -> 不重复刷屏
    await runPollCron(ctx, T0 + 48 * 3600_000)
    expect(sends()).toHaveLength(1)

    // 继续降价 -> 立即推送
    price = { initial: 29800, final: 14900, discount_percent: 50 }
    await runPollCron(ctx, T0 + 50 * 3600_000)
    expect(sends()).toHaveLength(2)

    // 促销结束恢复原价 -> 清空 last_notified_cents 但保留 last_notified_at
    price = { initial: 29800, final: 29800, discount_percent: 0 }
    await runPollCron(ctx, T0 + 52 * 3600_000)
    const afterEnd = await ctx.db.first<{ last_notified_cents: number | null; last_notified_at: number | null }>(
      'SELECT last_notified_cents, last_notified_at FROM {steam_subs} WHERE appid = 1245620',
    )
    expect(afterEnd?.last_notified_cents).toBeNull()
    expect(afterEnd?.last_notified_at).not.toBeNull()

    // 冷却期内短暂波动恢复打折不刷屏；超 24h 新一轮促销恢复推送
    price = { initial: 29800, final: 17880, discount_percent: 40 }
    await runPollCron(ctx, T0 + 54 * 3600_000)
    expect(sends()).toHaveLength(2)
    await runPollCron(ctx, T0 + 80 * 3600_000)
    expect(sends()).toHaveLength(3)

    // 修改规则清空提醒记录
    await runCommand(plugin, 'steam 订阅', '1245620 180', { ctx, session: { targetId: 'g1' } })
    expect(
      await ctx.db.first('SELECT last_notified_cents, last_notified_at FROM {steam_subs} WHERE appid = 1245620'),
    ).toEqual({ last_notified_cents: null, last_notified_at: null })
  })

  it('Steam 连续推送失败 5 次自动暂停并记录警告', async () => {
    mockFetch(() =>
      steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 14900, originalCents: 29800, discountPct: 50 }]),
    )
    const { ctx, warnings } = await setupContext({ config: { steam_poll_minutes: 15 }, api: createFailingApi() })
    await upsertSteamSub(ctx.db, {
      scene: 'group', targetId: 'g-bad', appid: 1245620, country: 'CN', gameName: '艾尔登法环', mode: 'any_sale', targetCents: null, createdBy: 'u1',
    })
    for (let i = 0; i < 5; i++) await runPollCron(ctx, T0 + i * 20 * 60_000)
    expect(await ctx.db.first('SELECT fail_count, paused FROM {steam_subs} WHERE target_id = ?', 'g-bad')).toEqual({ fail_count: 5, paused: 1 })
    expect(warnings.some((w) => w.message.includes('Steam 订阅连续推送失败'))).toBe(true)
  })

  it('Cron 错峰单阶段执行、单次最多推 8 条，且先写游标防 1 分钟无限崩溃循环', async () => {
    let steamHits = 0
    let serverHits = 0
    let crashSteam = false
    mockFetch((url) => {
      if (url.includes('steampowered.com')) {
        steamHits += 1
        if (crashSteam) throw new Error('simulated crash')
        return steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 14900, originalCents: 29800, discountPct: 50 }])
      }
      serverHits += 1
      return mcStatusJson(true, 0)
    })

    const { ctx } = await setupContext({ config: { steam_poll_minutes: 60, server_poll_minutes: 5 } })
    for (let i = 1; i <= 10; i++) {
      await upsertSteamSub(ctx.db, {
        scene: 'group', targetId: `g${i}`, appid: 1245620, country: 'CN', gameName: '艾尔登法环', mode: 'any_sale', targetCents: null, createdBy: 'u1',
      })
    }
    await upsertServerSub(ctx.db, {
      scene: 'group', targetId: 'g1', alias: 'mc', serverType: 'mc_java', address: 'mc.example.com',
      events: ['status'], lastAnnouncedOnline: true, lastAnnouncedOccupied: false, createdBy: 'u1',
    })
    await saveIdempotencyRecord(ctx.db, { scene: 'group', targetId: 'g1', idemKey: 'old', action: 'add', result: { ok: true }, ttlMs: 60_000, now: T0 - 120_000 })

    // Tick 1: 只跑 Steam，且至多推 8 条
    await runPollCron(ctx, T0)
    expect([steamHits, serverHits]).toEqual([1, 0])
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(8)
    expect(await ctx.db.all('SELECT idem_key FROM {idem_keys}')).toHaveLength(1)

    // Tick 2 (+1m): 只跑 Server
    await runPollCron(ctx, T0 + 60_000)
    expect([steamHits, serverHits]).toEqual([1, 1])

    // Tick 3 (+2m): 只跑 Cleanup
    await runPollCron(ctx, T0 + 120_000)
    expect(await ctx.db.all('SELECT idem_key FROM {idem_keys}')).toHaveLength(0)

    // Tick 4 (+61m): 中途异常后游标已落库，+62m 不重入崩溃循环
    crashSteam = true
    await runPollCron(ctx, T0 + 61 * 60_000)
    crashSteam = false
    const hitsAfterCrash = steamHits
    expect(hitsAfterCrash).toBeGreaterThan(1)
    await runPollCron(ctx, T0 + 62 * 60_000)
    expect(steamHits).toBe(hitsAfterCrash)
  })
})

describe('Game server probes, HTTP 3xx, AbortSignal & monitoring', () => {
  it('MC Java 清理 § 颜色码并在 mcstatus.io 故障时自动降级 mcsrvstat.us', async () => {
    let mcPrimaryStatus = 200
    mockFetch((url) => {
      if (url.startsWith('https://api.mcstatus.io/v2/status/java/')) return mcPrimaryStatus === 200 ? mcStatusJson(true, 3, ['§aSteve']) : new Response('err', { status: 503 })
      if (url.startsWith('https://api.mcsrvstat.us/3/')) return Response.json({ online: true, version: '1.21', players: { online: 2, max: 20, list: [{ name: 'FallbackP' }] }, motd: { clean: ['Fallback'] } })
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext()
    const tJava = getText((await runCommand(plugin, 'srv', 'mc.example.com', { ctx })).replies[0])
    expect(tJava).toContain('Welcome MC')
    expect(tJava).not.toContain('§')

    mcPrimaryStatus = 503
    expect(getText((await runCommand(plugin, 'mc', 'mc.example.com', { ctx })).replies[0])).toContain('FallbackP')
  })

  it('支持 MC Bedrock、Steam（有无 Web API Key）、HTTP JSON 与带 Bearer Token 的自定义 Probe', async () => {
    let probeAuth = ''
    mockFetch((url, init) => {
      if (url.startsWith('https://api.mcstatus.io/v2/status/bedrock/')) return Response.json({ online: true, version: { name: '1.21.50' }, players: { online: 5, max: 10 }, motd: { clean: 'BE' } })
      if (url.includes('GetServerList')) return Response.json({ response: { servers: [{ name: 'CS2', map: 'de_mirage', players: 10, max_players: 12 }] } })
      if (url.includes('GetServersAtAddress')) return Response.json({ response: { success: true, servers: [{ appid: 730, gamedir: 'csgo' }] } })
      if (url === 'https://status.example.com/health') return Response.json({ status: 'ok', players: { online: 7, max: 32 } })
      if (url === 'https://probe.example.com/query') {
        probeAuth = new Headers(init?.headers).get('authorization') ?? ''
        return Response.json({ online: true, playersOnline: 4, playersMax: 16, map: 'Palpagos' })
      }
      return new Response('not found', { status: 404 })
    })

    const { ctx } = await setupContext({ config: { steam_web_api_key: 'sk', custom_probe_url: 'https://probe.example.com/query', custom_probe_token: 'tok' } })
    expect(getText((await runCommand(plugin, 'srv', 'be.example.com:19132 bedrock', { ctx })).replies[0])).toContain('5/10')
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx })).replies[0])).toContain('de_mirage')
    expect(getText((await runCommand(plugin, 'srv', 'https://status.example.com/health', { ctx })).replies[0])).toContain('7/32')
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:8211 probe', { ctx })).replies[0])).toContain('Palpagos')
    expect(probeAuth).toBe('Bearer tok')

    const { ctx: ctxNoKey } = await setupContext()
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx: ctxNoKey })).replies[0])).toContain('Steam Web API Key')
  })

  it('HTTP 3xx 超限与缺 Location 判离线；内网重定向即使预算耗尽仍明确报 SSRF 拦截', async () => {
    mockFetch((url) => {
      if (url.startsWith('https://loop.example.com/')) return new Response('', { status: 302, headers: { location: 'https://loop.example.com/next' } })
      if (url === 'https://noloc.example.com/s') return new Response('', { status: 302 })
      if (url === 'https://evil.example.com/r') return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/' } })
      return new Response('ok', { status: 200 })
    })

    const { ctx } = await setupContext()
    const loopRes = await probeGameServer(ctx, 'http', 'https://loop.example.com/start')
    expect(loopRes.ok && !loopRes.result.online && loopRes.result.error?.includes('重定向次数过多')).toBe(true)

    const noLocRes = await probeGameServer(ctx, 'http', 'https://noloc.example.com/s')
    expect(noLocRes.ok && !noLocRes.result.online).toBe(true)

    // 即使 canSpendExtra 返回 false，也必须优先报告 SSRF 防护拦截而非预算不足
    const evilRes = await probeGameServer(ctx, 'http', 'https://evil.example.com/r', { canSpendExtra: () => false })
    expect(evilRes.ok && !evilRes.result.online && evilRes.result.error?.includes('SSRF')).toBe(true)
  })

  it('AbortSignal 取消立即透传 AbortError（不走降级），且 manageServerSubscription 绝不写 D1', async () => {
    const spy = mockFetch(() => mcStatusJson(true, 1))
    const { ctx } = await setupContext()
    const ac = new AbortController()
    ac.abort(new Error('timeout'))
    await expect(probeGameServer(ctx, 'mc_java', 'mc.example.com', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(spy).not.toHaveBeenCalled()

    const midAc = new AbortController()
    mockFetch((_u, init) => {
      midAc.abort(new Error('cancelled'))
      if (init?.signal?.aborted) {
        const e = new Error('aborted')
        e.name = 'AbortError'
        throw e
      }
      return mcStatusJson(true, 1)
    })
    await expect(invokeTool(ctx, 'server_subscribe', { action: 'add', alias: '超时服', address: 'mc.example.com' }, ACTOR_G1, 'k', midAc.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(await ctx.db.all('SELECT * FROM {server_states}')).toHaveLength(0)
    expect(await ctx.db.all('SELECT * FROM {server_subs}')).toHaveLength(0)
    expect(await ctx.db.all('SELECT * FROM {idem_keys}')).toHaveLength(0)
  })

  it('慢速/卡死响应体在 timeoutMs 内超时并取消流；读取中途 AbortSignal 立即取消流并抛 AbortError；重定向共享总截止时间', async () => {
    const makeStallingResponse = (onCancel: () => void) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"online":'))
          },
          cancel() {
            onCancel()
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )

    // 1) 响应头秒返但响应体卡死 -> fetchJson 在 timeoutMs 内超时并取消底层流
    let slowCancelled = false
    mockFetch(() => makeStallingResponse(() => { slowCancelled = true }))
    const slowRes = await fetchJson('https://slow.example.com/status', { timeoutMs: 60, label: 'slow' })
    expect(slowRes.ok).toBe(false)
    if (!slowRes.ok) expect(slowRes.error).toContain('请求超时')
    expect(slowCancelled).toBe(true)

    // 2) readBoundedText 读取中途触发 AbortSignal -> 立即取消流并抛 AbortError
    let midCancelled = false
    const ac = new AbortController()
    const stalledRes = makeStallingResponse(() => { midCancelled = true })
    setTimeout(() => ac.abort(new Error('mid-body cancel')), 20)
    await expect(readBoundedText(stalledRes, 1024, ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(midCancelled).toBe(true)

    // 3) 多跳重定向共享总 deadline（第一跳耗尽剩余时间后第二跳不重置整段 timeoutMs）
    const { ctx } = await setupContext({ config: { request_timeout_ms: 1500 } })
    let now = T0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let hop = 0
    mockFetch((url) => {
      hop += 1
      if (url === 'https://hop1.example.com/') {
        now += 1600 // 第 1 跳已耗尽 1500ms 总预算
        return new Response('', { status: 302, headers: { location: 'https://hop2.example.com/' } })
      }
      return Response.json({ online: true })
    })
    const redirTimeout = await probeGameServer(ctx, 'http', 'https://hop1.example.com/')
    expect(hop).toBe(1) // 未再发起第 2 跳
    expect(redirTimeout.ok && !redirTimeout.result.online && redirTimeout.result.error?.includes('请求超时')).toBe(true)
  })

  it('游戏服 2 次失败防抖、恢复/上线/空服告警、别名查服、列表与退订全流程', async () => {
    let srv = { online: true, players: 0, names: [] as string[] }
    mockFetch(() => mcStatusJson(srv.online, srv.players, srv.names))
    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })
    await setMetaNumber(ctx.db, 'last_steam_poll_at', T0)

    expect(getText((await runCommand(plugin, 'srv 订阅', '我的MC mc.example.com mc_java status,join,empty', { ctx, session: { targetId: 'g1' } })).replies[0])).toContain('已订阅游戏服「我的MC」')
    expect(getText((await runCommand(plugin, 'srv', '我的MC', { ctx, session: { targetId: 'g1' } })).replies[0])).toContain('我的MC（mc.example.com）')
    const sent = () => ctx.api.calls.filter((c) => c.path === 'send:group:g1').map((c) => String((c.body as { message: string }).message))

    // 1 次失败防抖不告警 -> 第 2 次失败告警 -> 恢复 -> 有人上线 -> 全员下线
    srv = { online: false, players: 0, names: [] }
    await runPollCron(ctx, T0)
    expect(sent()).toHaveLength(0)
    await runPollCron(ctx, T0 + 5 * 60_000)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('离线告警')

    srv = { online: true, players: 0, names: [] }
    await runPollCron(ctx, T0 + 10 * 60_000)
    expect(sent()[1]).toContain('恢复上线')

    srv = { online: true, players: 2, names: ['Alice', 'Bob'] }
    await runPollCron(ctx, T0 + 15 * 60_000)
    expect(sent()[2]).toContain('Alice、Bob')

    srv = { online: true, players: 0, names: [] }
    await runPollCron(ctx, T0 + 20 * 60_000)
    expect(sent()[3]).toContain('全员下线了')

    expect(getText((await runCommand(plugin, 'srv 列表', '', { ctx, session: { targetId: 'g1' } })).replies[0])).toContain('我的MC')
    expect(getText((await runCommand(plugin, 'srv 退订', '我的MC', { ctx, session: { targetId: 'g1' } })).replies[0])).toContain('已取消')
  })

  it('未订阅 empty 时人数归零静默复位占用态，下次有人上线仍能触发 join', async () => {
    let players = 0
    mockFetch(() => mcStatusJson(true, players, players > 0 ? ['Steve'] : []))
    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })
    await setMetaNumber(ctx.db, 'last_steam_poll_at', T0)
    await runCommand(plugin, 'srv sub', '仅上线 mc.example.com status,join', { ctx, session: { targetId: 'g1' } })

    const countSends = () => ctx.api.calls.filter((c) => c.path === 'send:group:g1').length
    players = 1
    await runPollCron(ctx, T0)
    expect(countSends()).toBe(1)

    players = 0
    await runPollCron(ctx, T0 + 5 * 60_000)
    expect(countSends()).toBe(1)

    players = 1
    await runPollCron(ctx, T0 + 10 * 60_000)
    expect(countSends()).toBe(2)
  })

  it('新群订阅瞬断保护共享防抖状态，从未在线服首次失败无幽灵离线告警', async () => {
    let sharedOnline = true
    mockFetch((url) =>
      url.includes('shared.example.com') ? mcStatusJson(sharedOnline, 0) : mcStatusJson(false, 0),
    )

    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })
    await setMetaNumber(ctx.db, 'last_steam_poll_at', T0)
    await runCommand(plugin, 'srv sub', '服A shared.example.com', { ctx, session: { targetId: 'gA' } })
    sharedOnline = false
    await runCommand(plugin, 'srv sub', '服B shared.example.com', { ctx, session: { targetId: 'gB' } })
    expect(await ctx.db.first('SELECT online, fail_streak FROM {server_states} WHERE probe_key = ?', 'mc_java:shared.example.com')).toEqual({ online: 1, fail_streak: 1 })

    await upsertServerSub(ctx.db, {
      scene: 'group', targetId: 'gDead', alias: 'dead', serverType: 'mc_java', address: 'dead.example.com',
      events: ['status'], lastAnnouncedOnline: null, lastAnnouncedOccupied: null, createdBy: 'u1',
    })
    await runPollCron(ctx, T0)
    await runPollCron(ctx, T0 + 5 * 60_000)
    expect(ctx.api.calls.filter((c) => c.path === 'send:group:gDead')).toHaveLength(0)
  })

  it('游戏服单轮最多探测 8 台并按最久未检轮转覆盖剩余服', async () => {
    const probed: string[] = []
    mockFetch((url) => {
      probed.push(url)
      return mcStatusJson(true, 0)
    })

    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })
    await setMetaNumber(ctx.db, 'last_steam_poll_at', T0)
    for (let i = 1; i <= 10; i++) {
      const id = String(i).padStart(2, '0')
      await upsertServerSub(ctx.db, {
        scene: 'group', targetId: 'g1', alias: `s${id}`, serverType: 'mc_java', address: `s${id}.example.com`,
        events: ['status'], lastAnnouncedOnline: true, lastAnnouncedOccupied: false, createdBy: 'u1',
      })
    }

    await runPollCron(ctx, T0)
    expect(probed).toHaveLength(8)
    probed.length = 0
    await runPollCron(ctx, T0 + 5 * 60_000)
    expect(probed.some((u) => u.includes('s09.example.com')) && probed.some((u) => u.includes('s10.example.com'))).toBe(true)
  })

  it('游戏服连续推送失败 5 次自动暂停订阅（paused=1）并记录告警日志', async () => {
    mockFetch(() => mcStatusJson(true, 1, ['P1']))
    const { ctx, warnings } = await setupContext({ config: { server_poll_minutes: 5 }, api: createFailingApi() })
    await upsertServerSub(ctx.db, {
      scene: 'group', targetId: 'g-srv-bad', alias: '失联服', serverType: 'mc_java', address: 'up.example.com',
      events: ['status', 'join'], lastAnnouncedOnline: true, lastAnnouncedOccupied: false, createdBy: 'u1',
    })
    for (let i = 0; i < 5; i++) {
      await setMetaNumber(ctx.db, 'last_steam_poll_at', T0 + i * 5 * 60_000)
      await runPollCron(ctx, T0 + i * 5 * 60_000)
    }
    expect(await ctx.db.first('SELECT fail_count, paused FROM {server_subs} WHERE target_id = ?', 'g-srv-bad')).toEqual({ fail_count: 5, paused: 1 })
    expect(warnings.some((w) => w.message.includes('游戏服订阅连续推送失败'))).toBe(true)
  })
})

describe('core.tools idempotency, retryable flags & replySafe fallback', () => {
  it('retryable 标志精确区分瞬时与非瞬时错误，且 steam_subscribe 支持指定 country', async () => {
    mockFetch((url) => {
      if (url.includes('GetItems/v1')) {
        const appid = (parseSteamInputJson(url).ids as Array<{ appid: number }> | undefined)?.[0]?.appid
        if (appid === 500500) return new Response('err', { status: 503 })
        if (appid === 1245620) return steamBrowseJson([{ appid: 1245620, name: 'ELDEN RING', finalCents: 924000, originalCents: 924000 }])
      }
      if (url.includes('appids=500500')) return new Response('err', { status: 503 })
      return new Response('not found', { status: 404 })
    })
    const { ctx } = await setupContext()

    expect((await invokeTool(ctx, 'server_status', { target: 'http://127.0.0.1/s', type: 'http' })).error).toMatchObject({ code: 'SSRF_OR_INVALID_ADDRESS', retryable: false })
    expect((await invokeTool(ctx, 'server_status', { target: '1.1.1.1:8211', type: 'probe' })).error).toMatchObject({ code: 'CONFIG_REQUIRED', retryable: false })
    expect((await invokeTool(ctx, 'server_subscribe', { action: 'add', alias: 'has space', address: 'mc.example.com' })).error).toMatchObject({ code: 'INVALID_ARGUMENT', retryable: false })
    expect((await invokeTool(ctx, 'steam_price', { query: '500500' })).error).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true })

    // 底层网络抛 TypeError('fetch failed') 必须显式归类为 UPSTREAM_ERROR（retryable: true），不误判 NOT_FOUND
    mockFetch(() => {
      throw new TypeError('fetch failed')
    })
    expect((await invokeTool(ctx, 'steam_price', { query: '1245620' })).error).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    })

    mockFetch(() => steamBrowseJson([{ appid: 1245620, name: 'ELDEN RING', finalCents: 924000, originalCents: 924000 }]))
    const jpSub = await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '1245620', country: 'JP', mode: 'any_sale' })
    expect(jpSub.status).toBe('success')
    expect((jpSub.output as { subscription: { country: string } }).subscription.country).toBe('JP')
  })

  it('幂等键跨群隔离、后续更新不覆盖旧键，add 与 remove 均支持幂等重试', async () => {
    mockFetch((url) =>
      url.includes('GetItems/v1')
        ? steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 17880, originalCents: 29800, discountPct: 40 }])
        : mcStatusJson(true, 1, ['Steve']),
    )
    const { ctx } = await setupContext()

    // 跨群同幂等键互不冲突
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '1245620' }, ACTOR_G1, 'k-shared')).output).toMatchObject({ created: true })
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '1245620' }, ACTOR_G2, 'k-shared')).output).toMatchObject({ created: true })

    // 更新订阅不破坏旧幂等键
    await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '1245620', mode: 'target_price', targetPrice: 120 }, ACTOR_G1, 'k-new')
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'add', query: '1245620' }, ACTOR_G1, 'k-shared')).output).toMatchObject({ deduplicated: true })

    // steam & server remove 均幂等
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'remove', query: '1245620' }, ACTOR_G1, 'rm-st')).output).toMatchObject({ removed: true, deduplicated: false })
    expect((await invokeTool(ctx, 'steam_subscribe', { action: 'remove', query: '1245620' }, ACTOR_G1, 'rm-st')).output).toMatchObject({ removed: true, deduplicated: true })

    await invokeTool(ctx, 'server_subscribe', { action: 'add', alias: '主服', address: 'mc.example.com' }, ACTOR_G1, 'add-srv')
    expect((await invokeTool(ctx, 'server_subscribe', { action: 'remove', alias: '主服' }, ACTOR_G1, 'rm-srv')).output).toMatchObject({ removed: true, deduplicated: false })
    expect((await invokeTool(ctx, 'server_subscribe', { action: 'remove', alias: '主服' }, ACTOR_G1, 'rm-srv')).output).toMatchObject({ removed: true, deduplicated: true })
  })

  it('replySafe 频道降级纯文本，按钮发送失败回退纯文本，纯文本失败记录告警日志', async () => {
    mockFetch(() => steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 17880, originalCents: 29800, discountPct: 40 }]))
    const { ctx, warnings } = await setupContext()

    const guildRes = await runCommand(plugin, 'steam', '1245620', { ctx, session: { scene: 'guild', targetId: 'ch1' } })
    expect(typeof guildRes.replies[0]).toBe('string')

    const steamCmd = normalizePlugin(plugin).commands.find((c) => c.name === 'steam')!
    const failingSession = {
      ...(await runCommand(plugin, 'steam', '', { ctx })),
      async reply(): Promise<SendResult> {
        return { ok: false, status: 500, error: 'down', raw: null }
      },
    }
    await steamCmd.handler({ session: failingSession, ctx, command: 'steam', args: [], argText: '' })
    expect(warnings.some((w) => w.message.includes('带按钮消息发送失败'))).toBe(true)
    expect(warnings.some((w) => w.message.includes('纯文本回退消息发送失败'))).toBe(true)

    // 所有卡片按钮必须显式携带非空 visited_label（≤10 字符），防止 QQ 点击后变空白
    mockFetch((url) =>
      url.includes('SearchSuggestions')
        ? steamBrowseJson([
            { appid: 1245620, name: '艾尔登法环', finalCents: 29800, originalCents: 29800 },
            { appid: 2622380, name: '艾尔登法环 黑夜君临', finalCents: 19800, originalCents: 19800 },
          ])
        : steamBrowseJson([{ appid: 1245620, name: '艾尔登法环', finalCents: 17880, originalCents: 29800, discountPct: 40 }]),
    )
    for (const msg of [
      (await runCommand(plugin, 'steam', '', { ctx })).replies[0],
      (await runCommand(plugin, 'steam', '艾尔登法环', { ctx })).replies[0],
      (await runCommand(plugin, 'steam', '1245620', { ctx })).replies[0],
      (await runCommand(plugin, 'srv', '', { ctx })).replies[0],
    ]) {
      assertValidKeyboard(msg)
    }
  })
})
