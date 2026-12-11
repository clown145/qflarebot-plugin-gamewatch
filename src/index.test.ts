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
import plugin, { type Config, type GameWatchService } from './index.js'
import { probeGameServer } from './server.js'
import { validateHostPort, validateHttpUrl } from './ssrf.js'
import { initStore, saveIdempotencyRecord } from './store.js'
import { DEFAULT_CONFIG } from './types.js'

/** 使用真实内存 node:sqlite 适配器实现 ScopedDB（含事务级 batch），配合 createMockContext({ rewriteSql: true }) */
function createSqliteDB(): { db: ScopedDB; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:')

  const bind = (params: unknown[]): SQLInputValue[] =>
    params.map((p) => (p === undefined ? null : (p as SQLInputValue)))

  const db: ScopedDB = {
    table: (name) => `p_gamewatch_${name}`,
    async exec(sql) {
      sqlite.exec(sql)
    },
    async run(sql, ...params) {
      const stmt = sqlite.prepare(sql)
      const info = stmt.run(...bind(params))
      return { changes: Number(info.changes) }
    },
    async all<T>(sql: string, ...params: unknown[]) {
      const stmt = sqlite.prepare(sql)
      return stmt.all(...bind(params)) as T[]
    },
    async first<T>(sql: string, ...params: unknown[]) {
      const stmt = sqlite.prepare(sql)
      const row = stmt.get(...bind(params))
      return (row === undefined ? null : row) as T | null
    },
    async batch<T>(statements: readonly DBStatement[]) {
      const results: Array<DBBatchResult<T>> = []
      sqlite.exec('BEGIN')
      try {
        for (const s of statements) {
          const stmt = sqlite.prepare(s.sql)
          const trimmed = s.sql.trim().toUpperCase()
          if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH')) {
            const rows = stmt.all(...bind(s.params ?? [])) as T[]
            results.push({ changes: 0, results: rows })
          } else {
            const info = stmt.run(...bind(s.params ?? []))
            results.push({ changes: Number(info.changes), results: [] })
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

  return { db, sqlite }
}

async function setupContext(options: {
  config?: Partial<Config>
  api?: BotApi
} = {}) {
  const { db, sqlite } = createSqliteDB()
  const warnings: Array<{ message: string; data?: unknown }> = []
  const errors: Array<{ message: string; data?: unknown }> = []
  const ctx = createMockContext(plugin, {
    db,
    rewriteSql: true,
    config: { ...DEFAULT_CONFIG, ...options.config },
    ...(options.api ? { api: options.api } : {}),
    logger: {
      debug() {},
      info() {},
      warn(message, data) {
        warnings.push({ message, data })
      },
      error(message, data) {
        errors.push({ message, data })
      },
    },
  })
  await initStore(ctx.db)
  return { ctx, sqlite, warnings, errors }
}

function getKeyboardRows(msg: OutgoingMessage | undefined) {
  if (!msg || typeof msg === 'string' || !msg.keyboard) return []
  const kb = msg.keyboard as Keyboard
  return kb.content?.rows ?? []
}

function getMarkdown(msg: OutgoingMessage | undefined): string {
  if (!msg || typeof msg === 'string') return ''
  return msg.markdown?.content ?? ''
}

function getText(msg: OutgoingMessage | undefined): string {
  if (!msg) return ''
  return typeof msg === 'string' ? msg : (msg.text ?? msg.markdown?.content ?? '')
}

function findButton(msg: OutgoingMessage | undefined, id: string) {
  for (const row of getKeyboardRows(msg)) {
    for (const btn of row.buttons) {
      if (btn.id === id) return btn
    }
  }
  return undefined
}

function assertValidKeyboard(msg: OutgoingMessage | undefined) {
  const rows = getKeyboardRows(msg)
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.length).toBeLessThanOrEqual(5)
  const seenIds = new Set<string>()
  for (const row of rows) {
    expect(row.buttons.length).toBeGreaterThan(0)
    expect(row.buttons.length).toBeLessThanOrEqual(5)
    for (const btn of row.buttons) {
      expect(btn.render_data.label.length).toBeLessThanOrEqual(10)
      expect(btn.action.type).not.toBe(0)
      if (btn.id) {
        expect(seenIds.has(btn.id)).toBe(false)
        seenIds.add(btn.id)
      }
    }
  }
  expect(getMarkdown(msg)).not.toMatch(/^>/m)
}

async function runPollCron(ctx: ReturnType<typeof createMockContext<Config>>, scheduledAt: number) {
  const normalized = normalizePlugin(plugin)
  const poll = normalized.cron.find((c) => c.name === 'poll')!
  await poll.handler({ ctx, job: 'poll', scheduledAt })
}

async function invokeDeclaredTool(
  ctx: ReturnType<typeof createMockContext<Config>>,
  toolName: keyof NonNullable<typeof plugin.tools>,
  input: unknown,
  actor: ToolActor = { userId: 'u1', scene: 'group', targetId: 'g1', memberRole: 'member', isBotAdmin: false },
  idempotencyKey = 'idem-default',
  signal = new AbortController().signal,
) {
  const tool = plugin.tools![toolName] as PluginServiceTool<Config>
  const svc = plugin.services![tool.service]!(ctx) as Record<string, (...args: unknown[]) => Promise<unknown>>
  const call = {
    ctx,
    input,
    actor,
    caller: { plugin: 'test-agent', botId: ctx.botId },
    callId: 'call-1',
    idempotencyKey,
    signal,
    deadline: Date.now() + 10_000,
  }
  const args = tool.mapInput ? await tool.mapInput(call) : [input]
  const rawOutput = await svc[tool.method]!(...args)
  return tool.mapOutput(rawOutput)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('manifest & plugin metadata', () => {
  it('extractManifest + validateManifest 通过且零错误，移除无用按键并校验工具 Schema', () => {
    const manifest = extractManifest(plugin, { version: '0.1.0' })
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.name).toBe('gamewatch')
    expect(manifest.apiVersion).toBe(5)
    expect(manifest.hasMiddleware).toBe(false)
    expect(manifest.permissions).toEqual(['net', 'db', 'proactive'])
    expect(manifest.services).toEqual(['gamewatch'])
    expect(manifest.buttons.map((b) => b.id)).toEqual([
      'gw_pick0',
      'gw_pick1',
      'gw_pick2',
      'gw_pick3',
      'gw_pick4',
      'gw_sub',
      'gw_sub_alt',
    ])
    expect(manifest.tools?.map((t) => t.name)).toEqual([
      'steam_price',
      'steam_subscribe',
      'server_status',
      'server_subscribe',
    ])

    const props = (manifest.configSchema as { properties: Record<string, Record<string, unknown>> }).properties
    expect(props['itad_api_key']?.['writeOnly']).toBe(true)
    expect(props['steam_web_api_key']?.['writeOnly']).toBe(true)
    expect(props['custom_probe_token']?.['writeOnly']).toBe(true)

    // server_subscribe schema 拒绝含空白的 alias
    const srvSubTool = manifest.tools!.find((t) => t.name === 'server_subscribe')!
    expect(validateToolValue(srvSubTool.inputSchema, { action: 'add', alias: 'my mc', address: 'mc.example.com' })).not.toBeNull()
    expect(validateToolValue(srvSubTool.inputSchema, { action: 'add', alias: '我的MC', address: 'mc.example.com' })).toBeNull()
  })
})

describe('SSRF protection', () => {
  it('拦截内网/回环、超长前导零八进制/十六进制 IPv4、数字 TLD、Teredo/ORCHID/Benchmarking IPv6 与 6to4 任播', () => {
    const blockedHosts = [
      'localhost',
      'sub.localhost',
      'server.local',
      'db.internal',
      'metadata.google.internal',
      'redis',
      '127.0.0.1',
      '127.0.0.2:25565',
      '127.1',
      '0177.0.0.1',
      // 超长前导零绕过尝试
      '00000000000000000177.0.0.1',
      '0x0000000000000007f.0.0.1',
      '000000000000000000012.0.0.1',
      // 非法八进制与全数字 TLD
      '127.0.0.08',
      '0177.0.0.08',
      '127.0.0.1.999',
      'example.1234',
      '2130706433',
      '10.0.0.1',
      '10.255.255.1:27015',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1:25565',
      '192.88.99.1', // 6to4 relay anycast
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '[::1]:25565',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.1]:25565',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::1',
      // 新增 IETF 特殊用途 IPv6
      '2001::1', // Teredo 2001::/32
      '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
      '2001:2::1', // Benchmarking 2001:2::/48
      '2001:10::1', // ORCHID 2001:10::/28
      '2001:20::1', // ORCHIDv2 2001:20::/28
    ]
    for (const host of blockedHosts) {
      expect(validateHostPort(host).ok, `expected host blocked: ${host}`).toBe(false)
    }

    const blockedUrls = [
      'file:///etc/passwd',
      'ftp://example.com/status',
      'gopher://127.0.0.1:6379/_INFO',
      'http://localhost:8080/health',
      'http://127.0.0.1/status',
      'http://00000000000000000177.0.0.1/status',
      'http://192.88.99.1/status',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/status',
      'http://[2001::1]/status',
      'http://[2001:2::1]/status',
      'http://[2001:20::1]/status',
      'https://user:pass@example.com/status',
    ]
    for (const url of blockedUrls) {
      expect(validateHttpUrl(url).ok, `expected url blocked: ${url}`).toBe(false)
    }

    expect(validateHostPort('mc.hypixel.net').ok).toBe(true)
    expect(validateHostPort('mc.example.xn--fiqs8s').ok).toBe(true)
    expect(validateHostPort('mc.example.com:25565').ok).toBe(true)
    expect(validateHostPort('1.1.1.1:27015', { requirePort: true }).ok).toBe(true)
    expect(validateHostPort('1.1.1.1', { requirePort: true }).ok).toBe(false)
    expect(validateHostPort('[2606:4700:4700::1111]:25565').ok).toBe(true)
    expect(validateHttpUrl('https://status.example.com/health').ok).toBe(true)
  })
})

describe('Steam price query, ITAD storelow/v2, currency/JPY checks & degradation', () => {
  it('/steam 使用 ITAD storelow/v2 仅采信 Steam(61) 史低，支持按钮点选、保留卡片区域订阅并复用 itad_id', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('store.steampowered.com/api/storesearch')) {
        return Response.json({
          total: 2,
          items: [
            { id: 1245620, name: 'ELDEN RING', price: { currency: 'CNY', initial: 29800, final: 17880 } },
            { id: 730, name: 'Counter-Strike 2' }, // 无 price 字段（F2P）
          ],
        })
      }
      if (url.includes('store.steampowered.com/api/appdetails?appids=1245620')) {
        return Response.json({
          '1245620': {
            success: true,
            data: {
              name: '艾尔登法环',
              is_free: false,
              price_overview: { currency: 'CNY', initial: 29800, final: 17880, discount_percent: 40 },
            },
          },
        })
      }
      if (url.includes('api.isthereanydeal.com/lookup/id/shop/61/v1')) {
        return Response.json({ 'app/1245620': 'itad-elden-ring' })
      }
      if (url.includes('api.isthereanydeal.com/games/storelow/v2')) {
        // 同时返回 Fanatical (shop 6, 更便宜) 与 Steam (shop 61)，插件必须只认 shop 61
        return Response.json([
          {
            id: 'itad-elden-ring',
            lows: [
              {
                shop: { id: 6, name: 'Fanatical' },
                price: { amount: 120.0, amountInt: 12000, currency: 'CNY' },
                cut: 60,
                timestamp: '2025-05-01T00:00:00Z',
              },
              {
                shop: { id: 61, name: 'Steam' },
                price: { amount: 178.8, amountInt: 17880, currency: 'CNY' },
                cut: 40,
                timestamp: '2025-06-27T00:00:00Z',
              },
            ],
          },
        ])
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { ctx } = await setupContext({ config: { itad_api_key: 'test-itad-key' } })

    const searchRes = await runCommand(plugin, 'steam', 'Elden Ring', { ctx, session: { userId: 'u1', targetId: 'g1' } })
    assertValidKeyboard(searchRes.replies[0])
    // 无 price 字段的 F2P 候选展示「免费/暂无定价」
    expect(getMarkdown(searchRes.replies[0])).toContain('免费/暂无定价')

    const pickBtn = findButton(searchRes.replies[0], 'gw_pick0')!
    const pickRes = await runButton(plugin, 'gw_pick0', pickBtn.action.data!, {
      ctx,
      session: { userId: 'u1', targetId: 'g1' },
    })
    assertValidKeyboard(pickRes.session.replies[0])
    const cardMd = getMarkdown(pickRes.session.replies[0])
    expect(cardMd).toContain('¥178.80')
    expect(cardMd).toContain('平史低')
    expect(cardMd).not.toContain('¥120')

    // 验证确实调用了 storelow/v2?shops=61 而非 overview/v2
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/games/storelow/v2') && String(u).includes('shops=61'))).toBe(true)
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/games/overview/v2'))).toBe(false)

    // 按钮订阅保留按钮数据里携带的区域（即使插件默认 CN，JP 卡片按钮应以 JP 订阅）
    const subBtnRes = await runButton(plugin, 'gw_sub', 'hist_low:1245620:JP', {
      ctx,
      session: { userId: 'u1', targetId: 'g1' },
    })
    expect(getText(subBtnRes.session.replies[0])).toContain('JP')
    const subRow = await ctx.db.first<{ country: string }>('SELECT country FROM {steam_subs} WHERE appid = 1245620')
    expect(subRow?.country).toBe('JP')
  })

  it('ITAD 校验币种一致（忽略跨币种 USD/CNY）并正确缩放零小数货币 JPY（amount * 100）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('appids=1245620') && url.includes('cc=JP')) {
          return Response.json({
            '1245620': {
              success: true,
              data: {
                name: 'ELDEN RING',
                is_free: false,
                // Steam 日区返回 100× 日元：902000 表示 ¥9,020
                price_overview: { currency: 'JPY', initial: 924000, final: 902000, discount_percent: 2 },
              },
            },
          })
        }
        if (url.includes('appids=1091500') && url.includes('cc=CN')) {
          return Response.json({
            '1091500': {
              success: true,
              data: {
                name: '赛博朋克 2077',
                is_free: false,
                price_overview: { currency: 'CNY', initial: 29800, final: 14900, discount_percent: 50 },
              },
            },
          })
        }
        if (url.includes('/lookup/id/shop/61/v1')) {
          return Response.json({ 'app/1245620': 'itad-jp', 'app/1091500': 'itad-cn-usd' })
        }
        if (url.includes('/games/storelow/v2') && url.includes('country=JP')) {
          // ITAD 对 JPY 返回 amount=9020、amountInt=9020（未乘 100）
          return Response.json([
            {
              id: 'itad-jp',
              lows: [
                {
                  shop: { id: 61, name: 'Steam' },
                  price: { amount: 9020, amountInt: 9020, currency: 'JPY' },
                  cut: 2,
                  timestamp: '2025-07-01T00:00:00Z',
                },
              ],
            },
          ])
        }
        if (url.includes('/games/storelow/v2') && url.includes('country=CN')) {
          // ITAD 错误回落返回 USD，不应与 Steam CNY 混算
          return Response.json([
            {
              id: 'itad-cn-usd',
              lows: [
                {
                  shop: { id: 61, name: 'Steam' },
                  price: { amount: 29.99, amountInt: 2999, currency: 'USD' },
                  cut: 50,
                  timestamp: '2025-07-01T00:00:00Z',
                },
              ],
            },
          ])
        }
        return new Response('not found', { status: 404 })
      }),
    )

    // 1) JPY 零小数货币对齐：9020 * 100 === 902000 -> 平史低！
    const { ctx: ctxJp } = await setupContext({ config: { steam_country: 'JP', itad_api_key: 'k' } })
    const jpRes = await invokeDeclaredTool(ctxJp, 'steam_price', { query: '1245620', country: 'JP' })
    expect(jpRes.status).toBe('success')
    const jpCard = (jpRes.output as { card: { histLowCents: number; histLowStatus: string } }).card
    expect(jpCard.histLowCents).toBe(902000)
    expect(jpCard.histLowStatus).toBe('match_low')

    // 2) 币种不匹配（CNY vs USD）：丢弃 ITAD 史低并回退本地追踪最低价
    const { ctx: ctxCn, warnings } = await setupContext({ config: { steam_country: 'CN', itad_api_key: 'k' } })
    const cnRes = await invokeDeclaredTool(ctxCn, 'steam_price', { query: '1091500', country: 'CN' })
    expect(cnRes.status).toBe('success')
    const cnCard = (cnRes.output as { card: { histLowCents: number | null; seenLowCents: number } }).card
    expect(cnCard.histLowCents).toBeNull()
    expect(cnCard.seenLowCents).toBe(14900)
    expect(warnings.some((w) => w.message.includes('币种'))).toBe(true)
  })
})

describe('Steam subscription parsing, sale-cycle anti-spam, rule reset & cron staggering', () => {
  it('/steam 订阅 中文带数字游戏名（赛博朋克 2077 / 生化危机 4）不误拆目标价；艾尔登法环 150 自动回退拆目标价', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('storesearch')) {
          const term = new URL(url).searchParams.get('term') ?? ''
          if (term === '赛博朋克 2077') {
            return Response.json({ items: [{ id: 1091500, name: '赛博朋克 2077' }] })
          }
          if (term === '生化危机 4') {
            return Response.json({ items: [{ id: 2050650, name: '生化危机 4' }] })
          }
          if (term === '艾尔登法环') {
            return Response.json({ items: [{ id: 1245620, name: '艾尔登法环' }] })
          }
          return Response.json({ items: [] })
        }
        if (url.includes('appids=1091500')) {
          return Response.json({
            '1091500': {
              success: true,
              data: { name: '赛博朋克 2077', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 29800, discount_percent: 0 } },
            },
          })
        }
        if (url.includes('appids=2050650')) {
          return Response.json({
            '2050650': {
              success: true,
              data: { name: '生化危机 4', is_free: false, price_overview: { currency: 'CNY', initial: 24800, final: 24800, discount_percent: 0 } },
            },
          })
        }
        if (url.includes('appids=1245620')) {
          return Response.json({
            '1245620': {
              success: true,
              data: { name: '艾尔登法环', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 29800, discount_percent: 0 } },
            },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext()

    const r1 = await runCommand(plugin, 'steam 订阅', '赛博朋克 2077', { ctx, session: { targetId: 'g1' } })
    expect(getText(r1.replies[0])).toContain('赛博朋克 2077')
    expect(getText(r1.replies[0])).toContain('任意打折')

    const r2 = await runCommand(plugin, 'steam 订阅', '生化危机 4', { ctx, session: { targetId: 'g1' } })
    expect(getText(r2.replies[0])).toContain('生化危机 4')
    expect(getText(r2.replies[0])).toContain('任意打折')

    const r3 = await runCommand(plugin, 'steam 订阅', '艾尔登法环 150', { ctx, session: { targetId: 'g1' } })
    expect(getText(r3.replies[0])).toContain('艾尔登法环')
    expect(getText(r3.replies[0])).toContain('≤ ¥150')

    const r4 = await runCommand(plugin, 'steam 订阅', '艾尔登法环 120元', { ctx, session: { targetId: 'g1' } })
    expect(getText(r4.replies[0])).toContain('≤ ¥120')
  })

  it('长促销同价不每 24h 刷屏、继续降价立推、促销结束后新促销恢复推送、改规则重置提醒状态、推送不含裸 https URL', async () => {
    let price = { initial: 29800, final: 17880, discount_percent: 40 }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('appids=1245620')) {
          return Response.json({
            '1245620': {
              success: true,
              data: { name: '艾尔登法环', is_free: false, price_overview: { currency: 'CNY', ...price } },
            },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext({ config: { steam_poll_minutes: 60, notify_cooldown_hours: 24 } })
    await runCommand(plugin, 'steam 订阅', '1245620 打折', { ctx, session: { targetId: 'g1' } })

    const t0 = 1_770_000_000_000
    const sends = () => ctx.api.calls.filter((c) => c.path === 'send:group:g1')

    // Day 1：首次打折 -> 推送（且不含裸 https:// 链接）
    await runPollCron(ctx, t0)
    expect(sends()).toHaveLength(1)
    const msg0 = String((sends()[0]!.body as { message: string }).message)
    expect(msg0).not.toContain('https://')
    expect(msg0).toContain('AppID：1245620')

    // Day 3（+48h，仍为同一场 14 天促销的同价 ¥178.80）：绝不每 24h 刷屏！
    await runPollCron(ctx, t0 + 48 * 3600_000)
    expect(sends()).toHaveLength(1)

    // Day 4（继续降价到 ¥149）：立即推送！
    price = { initial: 29800, final: 14900, discount_percent: 50 }
    await runPollCron(ctx, t0 + 50 * 3600_000)
    expect(sends()).toHaveLength(2)

    // Day 5（促销结束恢复原价）：静默复位 last_notified_cents = NULL
    price = { initial: 29800, final: 29800, discount_percent: 0 }
    await runPollCron(ctx, t0 + 52 * 3600_000)
    expect(sends()).toHaveLength(2)
    const afterEnd = await ctx.db.first<{ last_notified_cents: number | null; last_notified_at: number | null }>(
      'SELECT last_notified_cents, last_notified_at FROM {steam_subs} WHERE appid = 1245620',
    )
    expect(afterEnd?.last_notified_cents).toBeNull()
    expect(afterEnd?.last_notified_at).not.toBeNull()

    // 2 小时内短暂接口波动恢复打折（冷却 24h 内）：不刷屏
    price = { initial: 29800, final: 17880, discount_percent: 40 }
    await runPollCron(ctx, t0 + 54 * 3600_000)
    expect(sends()).toHaveLength(2)

    // 超过 24h 后新一轮真正促销：立即推送！
    await runPollCron(ctx, t0 + 80 * 3600_000)
    expect(sends()).toHaveLength(3)

    // 修改订阅规则（从 any_sale 改为 target_price 180）：重置 last_notified_cents 与 last_notified_at 为 NULL
    await runCommand(plugin, 'steam 订阅', '1245620 180', { ctx, session: { targetId: 'g1' } })
    const afterRuleChange = await ctx.db.first<{ last_notified_cents: number | null; last_notified_at: number | null }>(
      'SELECT last_notified_cents, last_notified_at FROM {steam_subs} WHERE appid = 1245620',
    )
    expect(afterRuleChange).toEqual({ last_notified_cents: null, last_notified_at: null })
  })

  it('Cron 错峰单阶段执行、先落游标防 1 分钟崩溃循环，且单次最多推送 8 条主动消息', async () => {
    const steamFetches: string[] = []
    const serverFetches: string[] = []
    let failSteamOnce = false

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('store.steampowered.com')) {
          steamFetches.push(url)
          if (failSteamOnce) {
            failSteamOnce = false
            throw new Error('simulated mid-tick crash')
          }
          return Response.json({
            '1245620': {
              success: true,
              data: { name: '艾尔登法环', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 14900, discount_percent: 50 } },
            },
          })
        }
        if (url.includes('api.mcstatus.io')) {
          serverFetches.push(url)
          return Response.json({ online: true, version: { name_clean: '1.21' }, players: { online: 0, max: 10 } })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext({ config: { steam_poll_minutes: 60, server_poll_minutes: 5 } })

    // 10 个不同群订阅同一 Steam 游戏（触发主动推送上限 8 条/tick），另加 1 个游戏服与 1 条过期幂等键
    for (let i = 1; i <= 10; i++) {
      await ctx.db.run(
        `INSERT INTO {steam_subs} (
          sub_key, scene, target_id, appid, country, game_name, mode, target_cents,
          last_notified_cents, last_notified_at, fail_count, paused, created_by, idempotency_key, created_at
        ) VALUES (?, 'group', ?, 1245620, 'CN', '艾尔登法环', 'any_sale', NULL, NULL, NULL, 0, 0, 'u1', NULL, ?)`,
        `group:g${i}:1245620`,
        `g${i}`,
        i,
      )
    }
    await ctx.db.run(
      `INSERT INTO {server_subs} (
        sub_key, scene, target_id, alias, server_type, address, probe_key, events_mask,
        last_announced_online, last_announced_occupied, fail_count, paused, created_by, idempotency_key, created_at
      ) VALUES ('group:g1:mc', 'group', 'g1', 'mc', 'mc_java', 'mc.example.com', 'mc_java:mc.example.com', 'status', 1, 0, 0, 0, 'u1', NULL, 1)`,
    )
    const t0 = 1_770_000_000_000
    await saveIdempotencyRecord(ctx.db, {
      scene: 'group',
      targetId: 'g1',
      idemKey: 'expired-k',
      action: 'add',
      result: { ok: true },
      ttlMs: 60_000,
      now: t0 - 120_000,
    })

    // Tick 1 (t0)：三阶段均到期，但本 tick 只执行 Steam 阶段；且受 8 条/tick 上限约束只推送 8 条
    await runPollCron(ctx, t0)
    expect(steamFetches).toHaveLength(1)
    expect(serverFetches).toHaveLength(0)
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(8)
    // 过期幂等键尚未被清理（cleanup 顺延到后续分钟）
    expect(await ctx.db.all('SELECT idem_key FROM {idem_keys}')).toHaveLength(1)

    // Tick 2 (t0 + 1m)：仅执行 Server 阶段，不再触发 Steam
    await runPollCron(ctx, t0 + 60_000)
    expect(steamFetches).toHaveLength(1)
    expect(serverFetches).toHaveLength(1)

    // Tick 3 (t0 + 2m)：仅执行 Cleanup 阶段，清理过期幂等键
    await runPollCron(ctx, t0 + 120_000)
    expect(steamFetches).toHaveLength(1)
    expect(serverFetches).toHaveLength(1)
    expect(await ctx.db.all('SELECT idem_key FROM {idem_keys}')).toHaveLength(0)

    // Tick 4 (t0 + 61m)：模拟 Steam 轮询中途崩溃 -> 游标已提前写入，t0+62m 不会陷入 1 分钟崩溃循环！
    failSteamOnce = true
    await runPollCron(ctx, t0 + 61 * 60_000)
    expect(steamFetches).toHaveLength(2)
    await runPollCron(ctx, t0 + 62 * 60_000)
    expect(steamFetches).toHaveLength(2)
  })
})

describe('Game server probes, AbortSignal propagation, HTTP 3xx & shared debounce', () => {
  it('HTTP 超过最大重定向次数或无 Location 3xx 判定离线；AbortSignal 立即抛错不走降级且绝不写 D1', async () => {
    const fetchedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        fetchedUrls.push(url)
        if (url.startsWith('https://loop.example.com/')) {
          return new Response('redirect', { status: 302, headers: { location: 'https://loop.example.com/next' } })
        }
        if (url === 'https://noloc.example.com/status') {
          return new Response('', { status: 302 })
        }
        if (url.startsWith('https://api.mcstatus.io/')) {
          return new Response('slow', { status: 503 })
        }
        return Response.json({ online: true })
      }),
    )

    const { ctx } = await setupContext()

    // 1) 连续 3 次 302 重定向超限 -> 离线（而非误判在线）
    const loopRes = await probeGameServer(ctx, 'http', 'https://loop.example.com/start')
    expect(loopRes.ok).toBe(true)
    if (loopRes.ok) {
      expect(loopRes.result.online).toBe(false)
      expect(loopRes.result.error).toContain('重定向次数过多')
    }

    // 2) 无 Location 的 302 -> 离线
    const noLocRes = await probeGameServer(ctx, 'http', 'https://noloc.example.com/status')
    expect(noLocRes.ok).toBe(true)
    if (noLocRes.ok) {
      expect(noLocRes.result.online).toBe(false)
    }

    // 3) AbortSignal 已取消：probeGameServer 与 queryServerStatus 必须立即抛 AbortError，不走 mcsrvstat 降级
    fetchedUrls.length = 0
    const ac = new AbortController()
    ac.abort(new Error('tool timeout'))
    await expect(probeGameServer(ctx, 'mc_java', 'mc.example.com', { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetchedUrls).toHaveLength(0)

    // 4) fetch 进行中触发 AbortSignal：manageServerSubscription 绝不向 D1 写入任何状态或订阅
    const midAc = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        midAc.abort(new Error('cancelled mid-flight'))
        if (init?.signal?.aborted) {
          const e = new Error('aborted')
          e.name = 'AbortError'
          throw e
        }
        return Response.json({ online: true })
      }),
    )

    await expect(
      invokeDeclaredTool(
        ctx,
        'server_subscribe',
        { action: 'add', alias: '超时服', address: 'mc.example.com', type: 'mc_java' },
        { userId: 'u1', scene: 'group', targetId: 'g1', memberRole: 'member', isBotAdmin: false },
        'idem-abort',
        midAc.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })

    expect(await ctx.db.all('SELECT * FROM {server_states}')).toHaveLength(0)
    expect(await ctx.db.all('SELECT * FROM {server_subs}')).toHaveLength(0)
    expect(await ctx.db.all('SELECT * FROM {idem_keys}')).toHaveLength(0)
  })

  it('新群订阅瞬断不破坏已有群的 2 次失败防抖；从未在线服首次失败不误发幽灵离线告警；单轮上限 8 服轮转', async () => {
    let mcOnline = true
    const probedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        probedUrls.push(url)
        if (url.includes('shared.example.com')) {
          return Response.json({ online: mcOnline, version: { name_clean: '1.21' }, players: { online: 0, max: 20 } })
        }
        if (url.includes('dead.example.com')) {
          return Response.json({ online: false })
        }
        return Response.json({ online: true, version: { name_clean: '1.21' }, players: { online: 0, max: 10 } })
      }),
    )

    const { ctx } = await setupContext({ config: { server_poll_minutes: 5, max_subs_per_target: 30 } })

    // 1) Group A 订阅 shared.example.com（在线 -> fail_streak=0, online=1）
    await runCommand(plugin, 'srv sub', '共享服 shared.example.com', { ctx, session: { targetId: 'gA' } })

    // Group B 在单次网络瞬断时订阅同一地址 -> 共享状态应递增为 fail_streak=1 且仍保持 online=1，不破坏 Group A 防抖！
    mcOnline = false
    await runCommand(plugin, 'srv sub', '同服 shared.example.com', { ctx, session: { targetId: 'gB' } })
    const sharedState = await ctx.db.first<{ online: number; fail_streak: number }>(
      'SELECT online, fail_streak FROM {server_states} WHERE probe_key = ?',
      'mc_java:shared.example.com',
    )
    expect(sharedState).toEqual({ online: 1, fail_streak: 1 })

    // 2) 从未在线过的服务器（无初始 server_states、last_announced_online=NULL）：两次失败均不产生幽灵离线告警
    await ctx.db.run(
      `INSERT INTO {server_subs} (
        sub_key, scene, target_id, alias, server_type, address, probe_key, events_mask,
        last_announced_online, last_announced_occupied, fail_count, paused, created_by, idempotency_key, created_at
      ) VALUES ('group:gDead:dead', 'group', 'gDead', 'dead', 'mc_java', 'dead.example.com', 'mc_java:dead.example.com', 'status', NULL, NULL, 0, 0, 'u1', NULL, 1)`,
    )
    // 先把 shared 恢复在线，避免干扰
    mcOnline = true
    const t0 = 1_770_000_000_000
    // 第 1 轮先给 steam_poll 打个游标，让接下来直接走 server 阶段
    await ctx.db.run("INSERT INTO {meta} (key, val) VALUES ('last_steam_poll_at', ?)", String(t0))

    await runPollCron(ctx, t0)
    await runPollCron(ctx, t0 + 5 * 60_000)
    const deadAlerts = ctx.api.calls.filter((c) => c.path === 'send:group:gDead')
    expect(deadAlerts).toHaveLength(0)

    // 3) 单轮轮转上限 8 服：新增 10 台服务器，Tick 1 探测 8 台，Tick 2 覆盖剩余全部
    const { ctx: ctxCap } = await setupContext({ config: { server_poll_minutes: 5 } })
    await ctxCap.db.run("INSERT INTO {meta} (key, val) VALUES ('last_steam_poll_at', ?)", String(t0))
    for (let i = 1; i <= 10; i++) {
      const idx = String(i).padStart(2, '0')
      await ctxCap.db.run(
        `INSERT INTO {server_subs} (
          sub_key, scene, target_id, alias, server_type, address, probe_key, events_mask,
          last_announced_online, last_announced_occupied, fail_count, paused, created_by, idempotency_key, created_at
        ) VALUES (?, 'group', 'g1', ?, 'mc_java', ?, ?, 'status', 1, 0, 0, 0, 'u1', NULL, ?)`,
        `group:g1:s${idx}`,
        `s${idx}`,
        `s${idx}.example.com`,
        `mc_java:s${idx}.example.com`,
        i,
      )
    }

    probedUrls.length = 0
    await runPollCron(ctxCap, t0)
    expect(probedUrls).toHaveLength(8)
    expect(probedUrls.some((u) => u.includes('s09.example.com'))).toBe(false)

    probedUrls.length = 0
    await runPollCron(ctxCap, t0 + 5 * 60_000)
    expect(probedUrls).toHaveLength(8)
    expect(probedUrls.some((u) => u.includes('s09.example.com'))).toBe(true)
    expect(probedUrls.some((u) => u.includes('s10.example.com'))).toBe(true)
  })
})

describe('core.tools: scoped idempotency (cross-tenant, updates, remove), alias whitespace & retryable flags', () => {
  it('幂等键跨群隔离、更新不覆盖旧键、add 与 remove 均幂等；非瞬时错误 retryable=false', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('appids=1245620')) {
          return Response.json({
            '1245620': {
              success: true,
              data: { name: '艾尔登法环', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 17880, discount_percent: 40 } },
            },
          })
        }
        if (url.includes('appids=500500')) {
          return new Response('upstream failure', { status: 503 })
        }
        if (url.startsWith('https://api.mcstatus.io/v2/status/java/')) {
          return Response.json({
            online: true,
            version: { name_clean: '1.21.4' },
            players: { online: 1, max: 20, list: [{ name_clean: 'Steve' }] },
            motd: { clean: 'Agent MC' },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext()
    const g1: ToolActor = { userId: 'u1', scene: 'group', targetId: 'g1', memberRole: 'member', isBotAdmin: false }
    const g2: ToolActor = { userId: 'u2', scene: 'group', targetId: 'g2', memberRole: 'member', isBotAdmin: false }

    // 1) retryable 标志精确区分瞬时与非瞬时错误
    const ssrfErr = await invokeDeclaredTool(ctx, 'server_status', { target: 'http://127.0.0.1/status', type: 'http' }, g1)
    expect(ssrfErr.status).toBe('failed')
    expect(ssrfErr.error?.code).toBe('SSRF_OR_INVALID_ADDRESS')
    expect(ssrfErr.error?.retryable).toBe(false)

    const probeCfgErr = await invokeDeclaredTool(ctx, 'server_status', { target: '1.1.1.1:8211', type: 'probe' }, g1)
    expect(probeCfgErr.status).toBe('failed')
    expect(probeCfgErr.error?.code).toBe('CONFIG_REQUIRED')
    expect(probeCfgErr.error?.retryable).toBe(false)

    const upstreamErr = await invokeDeclaredTool(ctx, 'steam_price', { query: '500500' }, g1)
    expect(upstreamErr.status).toBe('failed')
    expect(upstreamErr.error?.code).toBe('UPSTREAM_ERROR')
    expect(upstreamErr.error?.retryable).toBe(true)

    const wsAliasErr = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'add', alias: 'has space', address: 'mc.example.com', type: 'mc_java' },
      g1,
    )
    expect(wsAliasErr.status).toBe('failed')
    expect(wsAliasErr.error?.code).toBe('INVALID_ARGUMENT')
    expect(wsAliasErr.error?.retryable).toBe(false)

    // 2) 跨群同幂等键互不冲突
    const g1Add = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'any_sale' },
      g1,
      'shared-idem',
    )
    const g2Add = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'any_sale' },
      g2,
      'shared-idem',
    )
    expect(g1Add.status).toBe('success')
    expect(g2Add.status).toBe('success')
    expect((g1Add.output as { created: boolean }).created).toBe(true)
    expect((g2Add.output as { created: boolean }).created).toBe(true)

    // 3) 后续更新同一订阅使用新幂等键，不应破坏旧幂等键的去重记录
    const g1Update = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'target_price', targetPrice: 120 },
      g1,
      'new-idem',
    )
    expect(g1Update.status).toBe('success')
    const g1RetryOld = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'any_sale' },
      g1,
      'shared-idem',
    )
    expect(g1RetryOld.status).toBe('success')
    expect((g1RetryOld.output as { deduplicated: boolean }).deduplicated).toBe(true)

    // 4) remove 动作同样幂等（重复提交同一 idempotencyKey 不报 NOT_FOUND）
    const stRm1 = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'remove', query: '1245620' },
      g1,
      'idem-rm-steam',
    )
    expect(stRm1.status).toBe('success')
    expect((stRm1.output as { removed: boolean; deduplicated: boolean }).removed).toBe(true)
    expect((stRm1.output as { deduplicated: boolean }).deduplicated).toBe(false)

    const stRm2 = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'remove', query: '1245620' },
      g1,
      'idem-rm-steam',
    )
    expect(stRm2.status).toBe('success')
    expect((stRm2.output as { removed: boolean; deduplicated: boolean }).removed).toBe(true)
    expect((stRm2.output as { deduplicated: boolean }).deduplicated).toBe(true)

    // server_subscribe add + remove 幂等
    const srvAdd = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'add', alias: '主服', address: 'mc.example.com', type: 'mc_java' },
      g1,
      'idem-srv-add',
    )
    expect(srvAdd.status).toBe('success')

    const srvRm1 = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'remove', alias: '主服' },
      g1,
      'idem-srv-rm',
    )
    const srvRm2 = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'remove', alias: '主服' },
      g1,
      'idem-srv-rm',
    )
    expect(srvRm1.status).toBe('success')
    expect(srvRm2.status).toBe('success')
    expect((srvRm2.output as { deduplicated: boolean }).deduplicated).toBe(true)

    const svc = plugin.services!.gamewatch!(ctx) as GameWatchService
    const listOut = await svc.manageServerSubscription({ action: 'list' }, g1)
    expect(listOut.subscriptions).toHaveLength(0)
  })
})

describe('Core coverage: degradation, multi-type probes, alerts, auto-pause & replySafe fallback', () => {
  it('未配置 ITAD Key 或 ITAD 502 降级；Steam 与游戏服连续推送失败 5 次自动暂停；replySafe 失败记录日志', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('store.steampowered.com/api/appdetails')) {
          return Response.json({
            '1091500': {
              success: true,
              data: {
                name: '赛博朋克 2077',
                is_free: false,
                price_overview: { currency: 'CNY', initial: 29800, final: 14900, discount_percent: 50 },
              },
            },
          })
        }
        if (url.includes('api.isthereanydeal.com')) {
          return new Response('bad gateway', { status: 502 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx: ctxNoKey } = await setupContext({ config: { itad_api_key: '' } })
    const rNoKey = await runCommand(plugin, 'steam', '1091500', { ctx: ctxNoKey })
    expect(getMarkdown(rNoKey.replies[0])).toContain('本地追踪最低')
    expect(getMarkdown(rNoKey.replies[0])).toContain('IsThereAnyDeal API Key')

    const { ctx: ctxItadErr, warnings: itadWarns } = await setupContext({ config: { itad_api_key: 'bad' } })
    const rErr = await runCommand(plugin, 'steam', '1091500', { ctx: ctxItadErr })
    expect(getMarkdown(rErr.replies[0])).toContain('ITAD 史低查询暂时不可用')
    expect(itadWarns.length).toBeGreaterThan(0)

    // Steam 连续推送失败 5 次自动暂停
    const baseApi = createRecordingApi()
    const failingApi: BotApi = {
      ...baseApi,
      async sendMessage(): Promise<SendResult> {
        return { ok: false, status: 403, error: 'forbidden', raw: null }
      },
    }
    const { ctx: ctxFail, warnings: failWarns } = await setupContext({
      config: { steam_poll_minutes: 15 },
      api: failingApi,
    })
    await runCommand(plugin, 'steam 订阅', '1091500 打折', { ctx: ctxFail, session: { targetId: 'g-revoked' } })
    const t0 = 1_770_000_000_000
    for (let i = 0; i < 5; i++) {
      await runPollCron(ctxFail, t0 + i * 20 * 60_000)
    }
    const subRow = await ctxFail.db.first<{ fail_count: number; paused: number }>(
      'SELECT fail_count, paused FROM {steam_subs} WHERE target_id = ?',
      'g-revoked',
    )
    expect(subRow).toEqual({ fail_count: 5, paused: 1 })
    expect(failWarns.some((w) => w.message.includes('已自动暂停'))).toBe(true)

    // replySafe: 频道降级纯文本 + 纯文本发送失败打告警日志
    const guildRes = await runCommand(plugin, 'steam', '1091500', {
      ctx: ctxNoKey,
      session: { scene: 'guild', targetId: 'ch1' },
    })
    expect(typeof guildRes.replies[0]).toBe('string')

    const { ctx: ctxWarn, warnings: sendWarns } = await setupContext()
    const steamCmd = normalizePlugin(plugin).commands.find((c) => c.name === 'steam')!
    const failingSession = {
      ...(await runCommand(plugin, 'steam', '', { ctx: ctxWarn })),
      async reply(): Promise<SendResult> {
        return { ok: false, status: 500, error: 'platform down', raw: null }
      },
    }
    await steamCmd.handler({ session: failingSession, ctx: ctxWarn, command: 'steam', args: [], argText: '' })
    expect(sendWarns.some((w) => w.message.includes('纯文本回退消息发送失败'))).toBe(true)
  })

  it('MC Java/Bedrock 降级、Steam 有无 Key、HTTP JSON 与 SSRF 重定向拦截、自定义 Probe 与 2 次防抖/上线/空服全流程', async () => {
    let mcPrimaryStatus = 200
    let srvState = { online: true, players: 0, names: [] as string[] }
    let capturedProbeAuth = ''

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.startsWith('https://api.mcstatus.io/v2/status/java/')) {
          if (mcPrimaryStatus !== 200) return new Response('down', { status: mcPrimaryStatus })
          return Response.json({
            online: srvState.online,
            version: { name_clean: 'Paper 1.21.4' },
            players: {
              online: srvState.players,
              max: 20,
              list: srvState.names.map((n) => ({ name_clean: `§a${n}` })),
            },
            motd: { raw: '§6Welcome §lMC' },
          })
        }
        if (url.startsWith('https://api.mcsrvstat.us/3/')) {
          return Response.json({
            online: true,
            version: '1.21.4',
            players: { online: 2, max: 20, list: [{ name: 'FallbackPlayer' }] },
            motd: { clean: ['Fallback MOTD'] },
          })
        }
        if (url.startsWith('https://api.mcstatus.io/v2/status/bedrock/')) {
          return Response.json({
            online: true,
            version: { name: '1.21.50' },
            players: { online: 5, max: 10 },
            motd: { clean: 'Bedrock' },
          })
        }
        if (url.includes('IGameServersService/GetServerList')) {
          return Response.json({
            response: { servers: [{ name: 'CS2', map: 'de_mirage', players: 10, max_players: 12, version: '1.40', appid: 730 }] },
          })
        }
        if (url.includes('ISteamApps/GetServersAtAddress')) {
          return Response.json({ response: { success: true, servers: [{ appid: 730, gamedir: 'csgo' }] } })
        }
        if (url === 'https://status.example.com/health') {
          return Response.json({ status: 'ok', players: { online: 7, max: 32 }, version: 'v2' })
        }
        if (url === 'https://status.example.com/evil-redirect') {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } })
        }
        if (url === 'https://probe.example.com/query') {
          capturedProbeAuth = new Headers(init?.headers).get('authorization') ?? ''
          return Response.json({ online: true, playersOnline: 4, playersMax: 16, map: 'Palpagos' })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext({
      config: {
        server_poll_minutes: 5,
        steam_web_api_key: 'sk',
        custom_probe_url: 'https://probe.example.com/query',
        custom_probe_token: 'ptok',
      },
    })

    // 各种协议查询验证
    const mc1 = await runCommand(plugin, 'srv', 'mc.example.com', { ctx })
    expect(getText(mc1.replies[0])).toContain('Welcome MC')
    expect(getText(mc1.replies[0])).not.toContain('§')

    mcPrimaryStatus = 503
    const mcFallback = await runCommand(plugin, 'mc', 'mc.example.com', { ctx })
    expect(getText(mcFallback.replies[0])).toContain('FallbackPlayer')
    mcPrimaryStatus = 200

    expect(getText((await runCommand(plugin, 'srv', 'be.example.com:19132 bedrock', { ctx })).replies[0])).toContain('5/10')
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx })).replies[0])).toContain('de_mirage')
    const { ctx: ctxNoSteamKey } = await setupContext()
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx: ctxNoSteamKey })).replies[0])).toContain('Steam Web API Key')
    expect(getText((await runCommand(plugin, 'srv', 'https://status.example.com/health', { ctx })).replies[0])).toContain('7/32')
    expect(getText((await runCommand(plugin, 'srv', 'https://status.example.com/evil-redirect', { ctx })).replies[0])).toContain('SSRF')
    expect(getText((await runCommand(plugin, 'srv', '1.1.1.1:8211 probe', { ctx })).replies[0])).toContain('Palpagos')
    expect(capturedProbeAuth).toBe('Bearer ptok')

    // 订阅与 2 次失败防抖 / 恢复 / join / empty 全流程
    await runCommand(plugin, 'srv sub', '我的MC mc.example.com --type mc_java --events status,join,empty', {
      ctx,
      session: { targetId: 'g1' },
    })
    const t0 = 1_770_000_000_000
    await ctx.db.run("INSERT INTO {meta} (key, val) VALUES ('last_steam_poll_at', ?)", String(t0))

    const sent = () =>
      ctx.api.calls.filter((c) => c.path === 'send:group:g1').map((c) => String((c.body as { message: string }).message))

    // 1 次失败防抖不告警 -> 第 2 次失败告警
    srvState = { online: false, players: 0, names: [] }
    await runPollCron(ctx, t0)
    expect(sent()).toHaveLength(0)
    await runPollCron(ctx, t0 + 5 * 60_000)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('离线告警')

    // 恢复上线 -> 有人上线 -> 全员下线
    srvState = { online: true, players: 0, names: [] }
    await runPollCron(ctx, t0 + 10 * 60_000)
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toContain('恢复上线')

    srvState = { online: true, players: 2, names: ['Alice', 'Bob'] }
    await runPollCron(ctx, t0 + 15 * 60_000)
    expect(sent()).toHaveLength(3)
    expect(sent()[2]).toContain('Alice、Bob')

    srvState = { online: true, players: 0, names: [] }
    await runPollCron(ctx, t0 + 20 * 60_000)
    expect(sent()).toHaveLength(4)
    expect(sent()[3]).toContain('全员下线了')
  })
})
