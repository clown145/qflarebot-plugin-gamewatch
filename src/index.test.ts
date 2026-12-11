import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractManifest,
  normalizePlugin,
  validateManifest,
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
import { validateHostPort, validateHttpUrl } from './ssrf.js'
import { initStore } from './store.js'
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
      error() {},
    },
  })
  await initStore(ctx.db)
  return { ctx, sqlite, warnings }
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
    signal: new AbortController().signal,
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
  it('extractManifest + validateManifest 通过且零错误，密钥全部标记 writeOnly', () => {
    const manifest = extractManifest(plugin, { version: '0.1.0' })
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.name).toBe('gamewatch')
    expect(manifest.apiVersion).toBe(5)
    expect(manifest.hasMiddleware).toBe(false)
    expect(manifest.permissions).toEqual(['net', 'db', 'proactive'])
    expect(manifest.services).toEqual(['gamewatch'])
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
  })
})

describe('SSRF protection', () => {
  it('拦截回环、内网、链路本地、CGNAT、IPv6 私有/映射地址与非 http(s) 协议', () => {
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
      '2130706433',
      '10.0.0.1',
      '10.255.255.1:27015',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1:25565',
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
      'http://10.0.0.5/metrics',
      'http://192.168.1.10/api',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/status',
      'http://[fc00::1]/status',
      'http://[::ffff:127.0.0.1]/status',
      'https://user:pass@example.com/status',
    ]
    for (const url of blockedUrls) {
      expect(validateHttpUrl(url).ok, `expected url blocked: ${url}`).toBe(false)
    }

    expect(validateHostPort('mc.hypixel.net').ok).toBe(true)
    expect(validateHostPort('mc.example.com:25565').ok).toBe(true)
    expect(validateHostPort('1.1.1.1:27015', { requirePort: true }).ok).toBe(true)
    expect(validateHostPort('1.1.1.1', { requirePort: true }).ok).toBe(false)
    expect(validateHostPort('[2606:4700:4700::1111]:25565').ok).toBe(true)
    expect(validateHttpUrl('https://status.example.com/health').ok).toBe(true)
  })
})

describe('Steam price query, ITAD & degradation', () => {
  it('/steam 搜索多候选 -> 按钮点选查看完整价格卡（含 ITAD 史低）-> 缓存 itad_id 复用 -> 一键订阅', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('store.steampowered.com/api/storesearch')) {
        return Response.json({
          total: 2,
          items: [
            { id: 1245620, name: 'ELDEN RING', price: { currency: 'CNY', initial: 29800, final: 17880 } },
            { id: 2778580, name: 'ELDEN RING Shadow of the Erdtree', price: { currency: 'CNY', initial: 19800, final: 19800 } },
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
      if (url.includes('api.isthereanydeal.com/games/overview/v2')) {
        return Response.json({
          prices: [
            {
              id: 'itad-elden-ring',
              current: { price: { amountInt: 17880, currency: 'CNY' }, regular: { amountInt: 29800, currency: 'CNY' }, cut: 40 },
              lowest: { price: { amountInt: 17880, currency: 'CNY' }, timestamp: '2025-06-27T00:00:00Z' },
            },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { ctx } = await setupContext({ config: { itad_api_key: 'test-itad-key' } })

    // 帮助卡片
    const help = await runCommand(plugin, 'steam', '', { ctx })
    assertValidKeyboard(help.replies[0])

    // 关键词搜索 -> 多候选带按钮
    const searchRes = await runCommand(plugin, 'steam', 'Elden Ring', { ctx, session: { userId: 'u1', targetId: 'g1' } })
    expect(searchRes.replies).toHaveLength(1)
    assertValidKeyboard(searchRes.replies[0])
    const pickBtn = findButton(searchRes.replies[0], 'gw_pick0')!
    expect(pickBtn.render_data.label).toContain('1.ELDEN')

    // 点选第 1 个候选 -> 完整价格卡（含平史低标识与一键订阅按钮）
    const pickRes = await runButton(plugin, 'gw_pick0', pickBtn.action.data!, {
      ctx,
      session: { userId: 'u1', targetId: 'g1' },
    })
    expect(pickRes.session.replies).toHaveLength(1)
    assertValidKeyboard(pickRes.session.replies[0])
    const cardMd = getMarkdown(pickRes.session.replies[0])
    expect(cardMd).toContain('艾尔登法环')
    expect(cardMd).toContain('¥178.80')
    expect(cardMd).toContain('-40%')
    expect(cardMd).toContain('平史低')
    expect(cardMd).toContain('https://store.steampowered.com/app/1245620')

    // 再次直接查同 AppID -> 应复用 D1 中缓存的 itad_id，不再调用 lookup
    const lookupCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u).includes('/lookup/id/shop/61/v1')).length
    expect(lookupCallsBefore).toBe(1)
    await runCommand(plugin, 'steam', '1245620', { ctx })
    const lookupCallsAfter = fetchMock.mock.calls.filter(([u]) => String(u).includes('/lookup/id/shop/61/v1')).length
    expect(lookupCallsAfter).toBe(1)

    // 点击价格卡上的「订阅史低」按钮
    const subBtn = findButton(pickRes.session.replies[0], 'gw_sub')!
    const subRes = await runButton(plugin, 'gw_sub', subBtn.action.data!, {
      ctx,
      session: { userId: 'u1', targetId: 'g1' },
    })
    expect(getText(subRes.session.replies[0])).toContain('已订阅')
    expect(getText(subRes.session.replies[0])).toContain('平/新史低')

    // 频道场景自动回退纯文本（不附带 keyboard）
    const guildRes = await runCommand(plugin, 'steam', '1245620', { ctx, session: { scene: 'guild', targetId: 'ch1' } })
    expect(typeof guildRes.replies[0]).toBe('string')
    expect(guildRes.replies[0]).toContain('艾尔登法环')
  })

  it('未配置 ITAD Key 或 ITAD 报错时优雅降级，展示 Steam 现价与本地追踪最低价', async () => {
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
          return new Response('server error', { status: 502 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    // 1) 无 ITAD Key
    const { ctx: ctxNoKey } = await setupContext({ config: { itad_api_key: '' } })
    const r1 = await runCommand(plugin, 'steam', '1091500', { ctx: ctxNoKey })
    const md1 = getMarkdown(r1.replies[0])
    expect(md1).toContain('¥149')
    expect(md1).toContain('本地追踪最低')
    expect(md1).toContain('IsThereAnyDeal API Key')

    // 2) 有 ITAD Key 但接口 502 -> 不崩溃、给出降级提示
    const { ctx: ctxErr, warnings } = await setupContext({ config: { itad_api_key: 'bad-key' } })
    const r2 = await runCommand(plugin, 'steam', '1091500', { ctx: ctxErr })
    const md2 = getMarkdown(r2.replies[0])
    expect(md2).toContain('赛博朋克 2077')
    expect(md2).toContain('¥149')
    expect(md2).toContain('ITAD 史低查询暂时不可用')
    expect(warnings.length).toBeGreaterThan(0)
  })
})

describe('Steam subscription lifecycle, deduplicated cron, cooldown & auto-pause', () => {
  it('跨群去重批量轮询、冷却防刷屏、继续降价立即提醒、退订与上限校验', async () => {
    let price1245620 = { initial: 29800, final: 29800, discount_percent: 0 }
    let price1091500 = { initial: 29800, final: 14900, discount_percent: 50 }
    const batchRequests: string[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('filters=price_overview')) {
          batchRequests.push(url)
          return Response.json({
            '1245620': {
              success: true,
              data: { price_overview: { currency: 'CNY', ...price1245620 } },
            },
            '1091500': {
              success: true,
              data: { price_overview: { currency: 'CNY', ...price1091500 } },
            },
          })
        }
        if (url.includes('appids=1245620')) {
          return Response.json({
            '1245620': {
              success: true,
              data: { name: '艾尔登法环', is_free: false, price_overview: { currency: 'CNY', ...price1245620 } },
            },
          })
        }
        if (url.includes('appids=1091500')) {
          return Response.json({
            '1091500': {
              success: true,
              data: { name: '赛博朋克 2077', is_free: false, price_overview: { currency: 'CNY', ...price1091500 } },
            },
          })
        }
        if (url.includes('appids=367520')) {
          return Response.json({
            '367520': {
              success: true,
              data: {
                name: 'Hollow Knight',
                is_free: false,
                price_overview: { currency: 'CNY', initial: 5800, final: 5800, discount_percent: 0 },
              },
            },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext({
      config: { steam_poll_minutes: 60, notify_cooldown_hours: 24, max_subs_per_target: 2 },
    })

    // g1 与 g2 都订阅 1245620（目标价 180 元），g1 再订阅 1091500（任意打折）
    await runCommand(plugin, 'steam 订阅', '1245620 180', { ctx, session: { targetId: 'g1' } })
    await runCommand(plugin, 'steam 订阅', '1245620 180', { ctx, session: { targetId: 'g2' } })
    await runCommand(plugin, 'steam 订阅', '1091500 打折', { ctx, session: { targetId: 'g1' } })

    // 超出 max_subs_per_target=2 时拦截
    const overLimit = await runCommand(plugin, 'steam 订阅', '367520', { ctx, session: { targetId: 'g1' } })
    expect(getText(overLimit.replies[0])).toContain('已达上限（2 个）')

    const listRes = await runCommand(plugin, 'steam 列表', '', { ctx, session: { targetId: 'g1' } })
    expect(getText(listRes.replies[0])).toContain('艾尔登法环')
    expect(getText(listRes.replies[0])).toContain('赛博朋克 2077')

    // Tick 1：1245620 降价到 178.80（触发 g1 & g2），1091500 为 149（触发 g1）；去重后仅 1 次批量 Steam 请求！
    price1245620 = { initial: 29800, final: 17880, discount_percent: 40 }
    const t0 = 1_770_000_000_000
    await runPollCron(ctx, t0)
    expect(batchRequests).toHaveLength(1)
    expect(batchRequests[0]).toContain('1245620')
    expect(batchRequests[0]).toContain('1091500')
    const sendsT0 = ctx.api.calls.filter((c) => c.path.startsWith('send:'))
    expect(sendsT0).toHaveLength(3)

    // Tick 1 + 1 分钟：未到轮询间隔 -> 零外部请求
    await runPollCron(ctx, t0 + 60_000)
    expect(batchRequests).toHaveLength(1)

    // Tick 2（+2h，冷却 24h 内）：价格不变 -> 不重复推送
    await runPollCron(ctx, t0 + 2 * 3600_000)
    expect(batchRequests).toHaveLength(2)
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(3)

    // Tick 3（+4h，冷却内）：1245620 价格继续降到 149 -> 立即推送给 g1 & g2！
    price1245620 = { initial: 29800, final: 14900, discount_percent: 50 }
    await runPollCron(ctx, t0 + 4 * 3600_000)
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(5)

    // Tick 4（+6h，冷却内）：1245620 价格反弹到 169（高于上次提醒 149）-> 冷却内不刷屏
    price1245620 = { initial: 29800, final: 16900, discount_percent: 43 }
    await runPollCron(ctx, t0 + 6 * 3600_000)
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(5)

    // Tick 5（+31h，超过 24h 冷却）：恢复推送
    await runPollCron(ctx, t0 + 31 * 3600_000)
    expect(ctx.api.calls.filter((c) => c.path.startsWith('send:'))).toHaveLength(8)

    // 退订验证（按名称与按 AppID）
    const unsub1 = await runCommand(plugin, 'steam 退订', '赛博朋克', { ctx, session: { targetId: 'g1' } })
    expect(getText(unsub1.replies[0])).toContain('已取消订阅')
    const unsub2 = await runCommand(plugin, 'steam 退订', '1245620', { ctx, session: { targetId: 'g1' } })
    expect(getText(unsub2.replies[0])).toContain('已取消订阅')
  })

  it('主动推送连续失败 5 次自动暂停 Steam 订阅并记录警告日志', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          '1245620': {
            success: true,
            data: {
              name: '艾尔登法环',
              is_free: false,
              price_overview: { currency: 'CNY', initial: 29800, final: 14900, discount_percent: 50 },
            },
          },
        }),
      ),
    )

    const baseApi = createRecordingApi()
    const failingApi: BotApi = {
      ...baseApi,
      async sendMessage(): Promise<SendResult> {
        return { ok: false, status: 403, error: '群已关闭主动消息权限', raw: null }
      },
    }

    const { ctx, warnings } = await setupContext({ config: { steam_poll_minutes: 15 }, api: failingApi })
    await runCommand(plugin, 'steam 订阅', '1245620 打折', { ctx, session: { targetId: 'g-revoked' } })

    const baseTime = 1_770_000_000_000
    for (let i = 0; i < 5; i++) {
      await runPollCron(ctx, baseTime + i * 20 * 60_000)
    }

    const row = await ctx.db.first<{ fail_count: number; paused: number }>(
      'SELECT fail_count, paused FROM {steam_subs} WHERE target_id = ?',
      'g-revoked',
    )
    expect(row).toEqual({ fail_count: 5, paused: 1 })
    expect(warnings.some((w) => w.message.includes('已自动暂停'))).toBe(true)
  })
})

describe('Game server queries (MC Java/Bedrock, Steam, HTTP, Probe)', () => {
  it('MC Java 主源成功与主源失败降级 mcsrvstat.us，正确清理 § 颜色码', async () => {
    let mcstatusStatus = 200
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.startsWith('https://api.mcstatus.io/v2/status/java/')) {
          if (mcstatusStatus !== 200) return new Response('unavailable', { status: mcstatusStatus })
          return Response.json({
            online: true,
            version: { name_clean: 'Paper 1.21.4' },
            players: { online: 3, max: 20, list: [{ name_clean: '§aSteve' }, { name_clean: 'Alex' }] },
            motd: { raw: '§6Welcome to §lCraftWorld' },
          })
        }
        if (url.startsWith('https://api.mcsrvstat.us/3/')) {
          return Response.json({
            online: true,
            version: '1.21.4',
            players: { online: 2, max: 20, list: [{ name: 'Herobrine' }] },
            motd: { clean: ['Fallback MOTD'] },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx } = await setupContext()

    const r1 = await runCommand(plugin, 'srv', 'mc.example.com', { ctx })
    const t1 = getText(r1.replies[0])
    expect(t1).toContain('🟢 在线')
    expect(t1).toContain('3/20')
    expect(t1).toContain('Steve、Alex')
    expect(t1).toContain('Welcome to CraftWorld')
    expect(t1).not.toContain('§')

    mcstatusStatus = 503
    const r2 = await runCommand(plugin, 'mc', 'mc.example.com', { ctx })
    const t2 = getText(r2.replies[0])
    expect(t2).toContain('2/20')
    expect(t2).toContain('Herobrine')
    expect(t2).toContain('Fallback MOTD')
  })

  it('支持 MC Bedrock、Steam（有/无 Web API Key）、HTTP JSON 与重定向 SSRF 拦截、自定义 Probe', async () => {
    let capturedProbeAuth = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.startsWith('https://api.mcstatus.io/v2/status/bedrock/')) {
          return Response.json({
            online: true,
            version: { name: '1.21.50' },
            players: { online: 5, max: 10 },
            motd: { clean: 'Bedrock Survival' },
          })
        }
        if (url.includes('IGameServersService/GetServerList')) {
          return Response.json({
            response: {
              servers: [
                { name: 'CS2 竞技服', map: 'de_mirage', players: 10, max_players: 12, version: '1.40', appid: 730 },
              ],
            },
          })
        }
        if (url.includes('ISteamApps/GetServersAtAddress')) {
          return Response.json({
            response: { success: true, servers: [{ appid: 730, gamedir: 'csgo' }] },
          })
        }
        if (url === 'https://status.example.com/health') {
          return Response.json({ status: 'ok', players: { online: 7, max: 32 }, version: 'v2.1' })
        }
        if (url === 'https://status.example.com/evil-redirect') {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          })
        }
        if (url === 'https://probe.example.com/query') {
          const headers = new Headers(init?.headers)
          capturedProbeAuth = headers.get('authorization') ?? ''
          return Response.json({ online: true, playersOnline: 4, playersMax: 16, map: 'Palpagos', version: '0.4.12' })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx: ctxKey } = await setupContext({
      config: {
        steam_web_api_key: 'steam-secret',
        custom_probe_url: 'https://probe.example.com/query',
        custom_probe_token: 'probe-tok',
      },
    })

    // Bedrock
    const be = await runCommand(plugin, 'srv', 'be.example.com:19132 bedrock', { ctx: ctxKey })
    expect(getText(be.replies[0])).toContain('MC Bedrock')
    expect(getText(be.replies[0])).toContain('5/10')

    // Steam（有 Key）
    const stKey = await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx: ctxKey })
    expect(getText(stKey.replies[0])).toContain('10/12')
    expect(getText(stKey.replies[0])).toContain('de_mirage')

    // Steam（无 Key 降级）
    const { ctx: ctxNoKey } = await setupContext()
    const stFree = await runCommand(plugin, 'srv', '1.1.1.1:27015 steam', { ctx: ctxNoKey })
    expect(getText(stFree.replies[0])).toContain('🟢 在线')
    expect(getText(stFree.replies[0])).toContain('Steam Web API Key')

    // HTTP JSON
    const httpOk = await runCommand(plugin, 'srv', 'https://status.example.com/health', { ctx: ctxKey })
    expect(getText(httpOk.replies[0])).toContain('7/32')

    // HTTP 重定向到云元数据 -> SSRF 拦截
    const httpRedirect = await runCommand(plugin, 'srv', 'https://status.example.com/evil-redirect', { ctx: ctxKey })
    expect(getText(httpRedirect.replies[0])).toContain('🔴 离线')
    expect(getText(httpRedirect.replies[0])).toContain('SSRF')

    // 自定义 Probe
    const probeRes = await runCommand(plugin, 'srv', '1.1.1.1:8211 probe', { ctx: ctxKey })
    expect(capturedProbeAuth).toBe('Bearer probe-tok')
    expect(getText(probeRes.replies[0])).toContain('4/16')
    expect(getText(probeRes.replies[0])).toContain('Palpagos')
  })
})

describe('Game server monitoring cron, debounce & round-robin cap', () => {
  it('2 次失败防抖、恢复告警、0->N 上线告警、N->0 空服告警与别名查询', async () => {
    let state: { online: boolean; players: number; names: string[] } = { online: true, players: 0, names: [] }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          online: state.online,
          version: { name_clean: '1.21.4' },
          players: {
            online: state.players,
            max: 20,
            list: state.names.map((n) => ({ name_clean: n })),
          },
          motd: { clean: 'My Server' },
        }),
      ),
    )

    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })

    // 使用 --type / --events 订阅
    const subRes = await runCommand(
      plugin,
      'srv sub',
      '我的MC mc.example.com --type mc_java --events status,join,empty',
      { ctx, session: { targetId: 'g1' } },
    )
    expect(getText(subRes.replies[0])).toContain('已订阅游戏服「我的MC」')

    // 按别名查询
    const aliasQuery = await runCommand(plugin, 'srv', '我的MC', { ctx, session: { targetId: 'g1' } })
    expect(getText(aliasQuery.replies[0])).toContain('我的MC（mc.example.com）')

    const base = 1_770_000_000_000
    const sentMessages = () =>
      ctx.api.calls.filter((c) => c.path === 'send:group:g1').map((c) => String((c.body as { message: string }).message))

    // 1) 单次瞬断失败 -> 防抖不告警
    state = { online: false, players: 0, names: [] }
    await runPollCron(ctx, base)
    expect(sentMessages()).toHaveLength(0)

    // 立即恢复 -> 零误报
    state = { online: true, players: 0, names: [] }
    await runPollCron(ctx, base + 5 * 60_000)
    expect(sentMessages()).toHaveLength(0)

    // 2) 连续 2 次失败 -> 确认离线，仅推送 1 次离线告警
    state = { online: false, players: 0, names: [] }
    await runPollCron(ctx, base + 10 * 60_000)
    expect(sentMessages()).toHaveLength(0)
    await runPollCron(ctx, base + 15 * 60_000)
    expect(sentMessages()).toHaveLength(1)
    expect(sentMessages()[0]).toContain('离线告警')
    // 第 3 次仍离线 -> 不重复推送
    await runPollCron(ctx, base + 20 * 60_000)
    expect(sentMessages()).toHaveLength(1)

    // 3) 恢复上线（0 人）-> 推送恢复通知
    state = { online: true, players: 0, names: [] }
    await runPollCron(ctx, base + 25 * 60_000)
    expect(sentMessages()).toHaveLength(2)
    expect(sentMessages()[1]).toContain('恢复上线')

    // 4) 0 -> 2 人上线 -> 推送有人上线通知
    state = { online: true, players: 2, names: ['Alice', 'Bob'] }
    await runPollCron(ctx, base + 30 * 60_000)
    expect(sentMessages()).toHaveLength(3)
    expect(sentMessages()[2]).toContain('有人上线啦')
    expect(sentMessages()[2]).toContain('Alice、Bob')

    // 2 -> 3 人 -> 不重复推送
    state = { online: true, players: 3, names: ['Alice', 'Bob', 'Carol'] }
    await runPollCron(ctx, base + 35 * 60_000)
    expect(sentMessages()).toHaveLength(3)

    // 5) 3 -> 0 人 -> 推送全员下线通知
    state = { online: true, players: 0, names: [] }
    await runPollCron(ctx, base + 40 * 60_000)
    expect(sentMessages()).toHaveLength(4)
    expect(sentMessages()[3]).toContain('全员下线了')

    // 列表与退订
    const listRes = await runCommand(plugin, 'srv 列表', '', { ctx, session: { targetId: 'g1' } })
    expect(getText(listRes.replies[0])).toContain('我的MC')
    const unsubRes = await runCommand(plugin, 'srv 退订', '我的MC', { ctx, session: { targetId: 'g1' } })
    expect(getText(unsubRes.replies[0])).toContain('已取消')
  })

  it('单次 cron 最多轮询 15 个去重游戏服，并按 last_checked_at 轮转覆盖剩余服', async () => {
    const probedUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        probedUrls.push(url)
        return Response.json({ online: true, players: { online: 0, max: 10 }, version: { name_clean: '1.21' } })
      }),
    )

    const { ctx } = await setupContext({ config: { server_poll_minutes: 5, max_subs_per_target: 30 } })
    for (let i = 1; i <= 18; i++) {
      const idx = String(i).padStart(2, '0')
      await ctx.db.run(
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

    const t0 = 1_770_000_000_000
    await runPollCron(ctx, t0)
    expect(probedUrls).toHaveLength(15)
    expect(probedUrls.some((u) => u.includes('s16.example.com'))).toBe(false)

    // 第 2 轮优先覆盖上次未探测的 s16, s17, s18
    probedUrls.length = 0
    await runPollCron(ctx, t0 + 5 * 60_000)
    expect(probedUrls).toHaveLength(15)
    expect(probedUrls.some((u) => u.includes('s16.example.com'))).toBe(true)
    expect(probedUrls.some((u) => u.includes('s17.example.com'))).toBe(true)
    expect(probedUrls.some((u) => u.includes('s18.example.com'))).toBe(true)
  })
})

describe('core.tools integration & idempotency', () => {
  it('全部 4 个 Agent 工具正常工作，add 支持 idempotencyKey 幂等去重且校验 SSRF', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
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

    const { ctx } = await setupContext({ config: { max_subs_per_target: 1 } })
    const actor: ToolActor = { userId: 'u-agent', scene: 'group', targetId: 'g-agent', memberRole: 'member', isBotAdmin: false }

    // 1. steam_price
    const priceRes = await invokeDeclaredTool(ctx, 'steam_price', { query: '1245620' }, actor)
    expect(priceRes.status).toBe('success')
    expect((priceRes.output as { card: { priceCents: number } }).card.priceCents).toBe(17880)

    // 2. steam_subscribe (add + 重复同 idempotencyKey 幂等去重，即使已达 max_subs_per_target=1 也不报错!)
    const stAdd1 = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'target_price', targetPrice: 150 },
      actor,
      'idem-steam-1',
    )
    expect(stAdd1.status).toBe('success')
    expect((stAdd1.output as { created: boolean; deduplicated: boolean }).created).toBe(true)

    const stAddDup = await invokeDeclaredTool(
      ctx,
      'steam_subscribe',
      { action: 'add', query: '1245620', mode: 'target_price', targetPrice: 150 },
      actor,
      'idem-steam-1',
    )
    expect(stAddDup.status).toBe('success')
    expect((stAddDup.output as { deduplicated: boolean }).deduplicated).toBe(true)

    const stList = await invokeDeclaredTool(ctx, 'steam_subscribe', { action: 'list' }, actor)
    expect((stList.output as { subscriptions: unknown[] }).subscriptions).toHaveLength(1)

    // 3. server_subscribe (SSRF 拒绝 + 合法 add + idempotencyKey 幂等去重)
    const ssrfDenied = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'add', alias: '内网', address: 'http://169.254.169.254/latest', type: 'http' },
      actor,
      'idem-ssrf',
    )
    expect(ssrfDenied.status).toBe('failed')
    expect(ssrfDenied.error?.code).toBe('SSRF_OR_INVALID_ADDRESS')

    const srvAdd1 = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'add', alias: '主服', address: 'mc.example.com', type: 'mc_java', events: ['status', 'join'] },
      actor,
      'idem-srv-1',
    )
    expect(srvAdd1.status).toBe('success')
    expect((srvAdd1.output as { created: boolean }).created).toBe(true)

    const srvAddDup = await invokeDeclaredTool(
      ctx,
      'server_subscribe',
      { action: 'add', alias: '主服', address: 'mc.example.com', type: 'mc_java', events: ['status', 'join'] },
      actor,
      'idem-srv-1',
    )
    expect(srvAddDup.status).toBe('success')
    expect((srvAddDup.output as { deduplicated: boolean }).deduplicated).toBe(true)

    // 4. server_status（直接传已订阅别名）
    const srvStatus = await invokeDeclaredTool(ctx, 'server_status', { target: '主服' }, actor)
    expect(srvStatus.status).toBe('success')
    expect((srvStatus.output as { alias: string; result: { online: boolean } }).alias).toBe('主服')
    expect((srvStatus.output as { result: { online: boolean } }).result.online).toBe(true)

    // 直接验证 service 导出与返回类型
    const svc = plugin.services!.gamewatch!(ctx) as GameWatchService
    const rmRes = await svc.manageServerSubscription({ action: 'remove', alias: '主服' }, actor)
    expect(rmRes.ok).toBe(true)
  })

  it('带按钮消息被平台拒绝时自动回退纯文本，且支持英文带数字游戏名与 30 分钟会话清理', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('storesearch')) {
          const term = new URL(url).searchParams.get('term') ?? ''
          if (term === 'Cyberpunk 2077') {
            return Response.json({
              items: [{ id: 1091500, name: 'Cyberpunk 2077', price: { currency: 'CNY', initial: 29800, final: 29800 } }],
            })
          }
          if (term === 'Elden Ring') {
            return Response.json({
              items: [
                { id: 1245620, name: 'ELDEN RING', price: { currency: 'CNY', initial: 29800, final: 17880 } },
                { id: 2778580, name: 'ELDEN RING DLC', price: { currency: 'CNY', initial: 19800, final: 19800 } },
              ],
            })
          }
          return Response.json({ items: [] })
        }
        if (url.includes('appids=1091500')) {
          return Response.json({
            '1091500': {
              success: true,
              data: { name: 'Cyberpunk 2077', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 29800, discount_percent: 0 } },
            },
          })
        }
        if (url.includes('appids=1245620')) {
          return Response.json({
            '1245620': {
              success: true,
              data: { name: 'ELDEN RING', is_free: false, price_overview: { currency: 'CNY', initial: 29800, final: 17880, discount_percent: 40 } },
            },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const { ctx, warnings } = await setupContext()

    // 1) 游戏名本身以数字结尾（Cyberpunk 2077）不被误拆为目标价；Elden Ring 150 自动拆出目标价 150
    const cp = await runCommand(plugin, 'steam sub', 'Cyberpunk 2077', { ctx, session: { targetId: 'g1' } })
    expect(getText(cp.replies[0])).toContain('Cyberpunk 2077')
    expect(getText(cp.replies[0])).toContain('任意打折')

    const er = await runCommand(plugin, 'steam sub', 'Elden Ring 150', { ctx, session: { targetId: 'g1' } })
    expect(getText(er.replies[0])).toContain('ELDEN RING')
    expect(getText(er.replies[0])).toContain('≤ ¥150')

    // 2) 搜索产生搜索会话，30 分钟后由 cron 清理过期会话
    await runCommand(plugin, 'steam', 'Elden Ring', { ctx, session: { targetId: 'g1' } })
    const beforeCleanup = await ctx.db.all<{ id: string }>('SELECT id FROM {search_sessions}')
    expect(beforeCleanup).toHaveLength(1)
    await runPollCron(ctx, Date.now() + 31 * 60_000)
    const afterCleanup = await ctx.db.all<{ id: string }>('SELECT id FROM {search_sessions}')
    expect(afterCleanup).toHaveLength(0)

    // 3) 带 keyboard 发送失败时自动回退纯文本
    const normalized = normalizePlugin(plugin)
    const steamCmd = normalized.commands.find((c) => c.name === 'steam')!
    const delivered: OutgoingMessage[] = []
    let attempts = 0
    const flakySession = {
      ...(await runCommand(plugin, 'steam', '', { ctx })),
      async reply(msg: OutgoingMessage): Promise<SendResult> {
        attempts += 1
        if (typeof msg !== 'string' && msg.keyboard) {
          return { ok: false, status: 400, code: 40054005, error: 'keyboard rejected', raw: null }
        }
        delivered.push(msg)
        return { ok: true, status: 200, messageId: 'ok', raw: {} }
      },
    }
    await steamCmd.handler({ session: flakySession, ctx, command: 'steam', args: [], argText: '' })
    expect(attempts).toBe(2)
    expect(delivered).toHaveLength(1)
    expect(typeof delivered[0]).toBe('string')
    expect(warnings.some((w) => w.message.includes('自动回退纯文本'))).toBe(true)
  })

  it('未订阅 empty 事件时人数归零静默复位状态，下次有人上线仍能触发 join；连续推送失败 5 次自动暂停游戏服订阅', async () => {
    let players = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          online: true,
          version: { name_clean: '1.21' },
          players: { online: players, max: 10, list: players > 0 ? [{ name_clean: 'Steve' }] : [] },
        }),
      ),
    )

    // A: 仅订阅 status,join（不含 empty）
    const { ctx } = await setupContext({ config: { server_poll_minutes: 5 } })
    await runCommand(plugin, 'srv sub', '纯上线 mc.example.com', { ctx, session: { targetId: 'g1' } })

    const base = 1_770_000_000_000
    const countSends = () => ctx.api.calls.filter((c) => c.path === 'send:group:g1').length

    // 0 -> 1：触发 join
    players = 1
    await runPollCron(ctx, base)
    expect(countSends()).toBe(1)

    // 1 -> 0：未订阅 empty，不发消息但复位内部占用态
    players = 0
    await runPollCron(ctx, base + 5 * 60_000)
    expect(countSends()).toBe(1)

    // 0 -> 1：再次触发 join！
    players = 1
    await runPollCron(ctx, base + 10 * 60_000)
    expect(countSends()).toBe(2)

    // B: 连续推送失败 5 次自动暂停游戏服订阅
    const baseApi = createRecordingApi()
    const failApi: BotApi = {
      ...baseApi,
      async sendMessage(): Promise<SendResult> {
        return { ok: false, status: 403, error: 'forbidden', raw: null }
      },
    }
    players = 0
    const { ctx: ctxFail, warnings } = await setupContext({ config: { server_poll_minutes: 5 }, api: failApi })
    await runCommand(plugin, 'srv sub', '失联服 mc2.example.com', { ctx: ctxFail, session: { targetId: 'g-bad' } })

    players = 2
    for (let i = 0; i < 5; i++) {
      await runPollCron(ctxFail, base + i * 5 * 60_000)
    }
    const row = await ctxFail.db.first<{ fail_count: number; paused: number }>(
      'SELECT fail_count, paused FROM {server_subs} WHERE target_id = ?',
      'g-bad',
    )
    expect(row).toEqual({ fail_count: 5, paused: 1 })
    expect(warnings.some((w) => w.message.includes('游戏服订阅连续推送失败'))).toBe(true)
  })
})
