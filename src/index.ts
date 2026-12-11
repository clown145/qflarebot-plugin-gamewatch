import { definePlugin } from '@qqbot/sdk'
import type { ButtonHandler, OutgoingMessage, PluginContext, PluginToolResult, Session } from '@qqbot/sdk'
import {
  buildServerHelpMessage,
  buildServerStatusMessage,
  buildServerSubListMessage,
  buildSteamCandidatesMessage,
  buildSteamHelpMessage,
  buildSteamPriceCardMessage,
  buildSteamSubListMessage,
  formatSteamSubMode,
} from './cards.js'
import { pollServerSubscriptions } from './server.js'
import {
  createGameWatchService,
  parseAppId,
  type GameWatchService,
  type ServerStatusOutput,
  type ServerSubscribeOutput,
  type SteamPriceQueryOutput,
  type SteamSubscribeOutput,
} from './service.js'
import { fetchSteamPriceCard, pollSteamSubscriptions } from './steam.js'
import {
  getMetaNumbers,
  initStore,
  loadSearchSession,
  purgeExpiredRecords,
  saveSearchSession,
  setMetaNumber,
} from './store.js'
import {
  clampInt,
  CLEANUP_INTERVAL_MS,
  CONFIG_SCHEMA,
  countryCurrency,
  DEFAULT_CONFIG,
  generateShortId,
  MAX_PROACTIVE_SENDS_PER_TICK,
  MAX_SUBREQUESTS_PER_TICK,
  normalizeCountry,
  normalizeEvents,
  parseServerType,
  serverTypeLabel,
  SESSION_TTL_MS,
  SubrequestBudget,
  type Config,
  type ServerEventFlag,
  type ServerType,
  type SteamCountry,
  type SteamSubMode,
} from './types.js'

export type {
  GameWatchService,
  ServerStatusOutput,
  ServerSubscribeOutput,
  SteamPriceQueryOutput,
  SteamSubscribeOutput,
} from './service.js'
export type {
  Config,
  ServerEventFlag,
  ServerProbeResult,
  ServerSubscription,
  ServerType,
  SteamCountry,
  SteamPriceCardData,
  SteamSubMode,
  SteamSubscription,
} from './types.js'

const RETRYABLE_ERROR_CODES = new Set(['UPSTREAM_ERROR', 'TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMITED'])

function toToolResult<T extends { ok: boolean; error?: string; code?: string }>(result: T, allowRetry = false): PluginToolResult {
  if (result.ok) return { status: 'success', output: result }
  const code = result.code ?? 'OPERATION_FAILED'
  return { status: 'failed', error: { code, message: result.error ?? '操作失败', retryable: allowRetry && RETRYABLE_ERROR_CODES.has(code) } }
}

/** 统一回复封装：频道场景自动降级纯文本，带按钮失败时自动回退纯文本，失败均记告警日志 */
async function replySafe(session: Session, ctx: PluginContext<Config>, message: OutgoingMessage): Promise<void> {
  const payload: OutgoingMessage =
    session.scene === 'guild' || session.scene === 'guild_dm'
      ? typeof message === 'string'
        ? message
        : (message.text ?? message.markdown?.content ?? '')
      : message

  const res = await session.reply(payload)
  if (res.ok) return

  if (typeof payload !== 'string' && payload.keyboard && payload.text) {
    ctx.logger.warn('带按钮消息发送失败，自动回退纯文本', { status: res.status, code: res.code, error: res.error })
    const fallback = await session.reply(payload.text)
    if (!fallback.ok) {
      ctx.logger.warn('纯文本回退消息发送失败', { status: fallback.status, code: fallback.code, error: fallback.error })
    }
    return
  }
  ctx.logger.warn('回复消息发送失败', { scene: session.scene, status: res.status, code: res.code, error: res.error })
}

function parsePriceToken(token: string): { value: number; explicit: boolean } | null {
  const match = token.trim().match(/^(<=|≤|¥|￥|\$)?(\d+(?:\.(\d{1,2}))?)(元|块)?$/)
  if (!match) return null
  const value = Number(match[2])
  if (!Number.isFinite(value) || value <= 0 || value > 99999) return null
  return { value, explicit: Boolean(match[1] || match[3] || match[4]) }
}

function parseSteamSubArgs(argText: string): {
  query: string
  mode?: SteamSubMode
  targetPrice?: number
  fallbackNumericSplit?: { query: string; targetPrice: number }
} {
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
  if (tokens.length <= 1) return { query: tokens[0] ?? '' }

  const last = tokens[tokens.length - 1]!
  const lastLower = last.toLowerCase()
  const prefix = tokens.slice(0, -1).join(' ')

  if (lastLower === '史低' || lastLower === 'hist_low' || lastLower === 'low') return { query: prefix, mode: 'hist_low' }
  if (lastLower === '打折' || lastLower === '任意打折' || lastLower === 'any_sale' || lastLower === 'sale') return { query: prefix, mode: 'any_sale' }

  const parsedPrice = parsePriceToken(last)
  if (parsedPrice) {
    if (parseAppId(prefix) !== null || parsedPrice.explicit) {
      return { query: prefix, mode: 'target_price', targetPrice: parsedPrice.value }
    }
    // 裸整数尾词统一先搜完整游戏名（兼容「赛博朋克 2077」「生化危机 4」「Cyberpunk 2077」），无命中再回退拆目标价
    return { query: argText.trim(), fallbackNumericSplit: { query: prefix, targetPrice: parsedPrice.value } }
  }
  return { query: argText.trim() }
}

function parseServerSubArgs(args: readonly string[]):
  | { ok: true; alias: string; address: string; type?: ServerType; events?: ServerEventFlag[] }
  | { ok: false; error: string } {
  if (args.length < 2 || args.length > 4) {
    return {
      ok: false,
      error: '用法：`/srv 订阅 <别名> <地址> [类型] [events]`\n示例：`/srv 订阅 我的MC mc.example.com mc_java status,join`',
    }
  }
  const [alias, address, arg3, arg4] = args as [string, string, string?, string?]
  let type: ServerType | undefined
  let eventsRaw: string | undefined

  if (arg3) {
    const parsedType = parseServerType(arg3)
    if (parsedType) {
      type = parsedType
      eventsRaw = arg4
    } else if (!arg4) {
      eventsRaw = arg3
    } else {
      return { ok: false, error: `不支持的服务器类型：${arg3}（可选 mc_java、mc_bedrock、steam、http、probe）` }
    }
  }

  let events: ServerEventFlag[] | undefined
  if (eventsRaw) {
    const parsedEvents = normalizeEvents(eventsRaw)
    if (!parsedEvents.ok) {
      return { ok: false, error: `不支持的监控事件：${parsedEvents.invalid.join('、')}（可选 status、join、empty）` }
    }
    events = parsedEvents.events
  }
  return { ok: true, alias, address, ...(type ? { type } : {}), ...(events ? { events } : {}) }
}

const sessionActor = (session: Session) => ({ scene: session.scene, targetId: session.targetId, userId: session.userId })

const handleSteamPickButton: ButtonHandler<Config> = async ({ session, ctx, buttonData }) => {
  const sep = buttonData.lastIndexOf(':')
  const idx = sep > 0 ? Number(buttonData.slice(sep + 1)) : -1
  if (!Number.isInteger(idx) || idx < 0) return 1

  const searchSession = await loadSearchSession(ctx.db, buttonData.slice(0, sep))
  if (!searchSession) {
    await replySafe(session, ctx, '该搜索列表已过期，请重新发送 `/steam <游戏名>`。')
    return
  }
  const hit = searchSession.hits[idx]
  if (!hit) {
    await replySafe(session, ctx, '未找到对应候选游戏，请重新搜索。')
    return
  }
  const res = await fetchSteamPriceCard(ctx, hit.appid, { country: searchSession.country, knownName: hit.name })
  await replySafe(session, ctx, res.card ? buildSteamPriceCardMessage(res.card) : (res.error ?? '查询 Steam 价格失败，请稍后重试。'))
}

const handleSteamSubButton: ButtonHandler<Config> = async ({ session, ctx, buttonData }) => {
  const [modeRaw, appidRaw, countryRaw] = buttonData.split(':')
  const appid = parseAppId(appidRaw ?? '')
  const mode: SteamSubMode | null = modeRaw === 'hist_low' || modeRaw === 'any_sale' ? modeRaw : null
  if (!appid || !mode) return 1

  const country = normalizeCountry(countryRaw, normalizeCountry(ctx.config.steam_country, DEFAULT_CONFIG.steam_country))
  const res = await createGameWatchService(ctx).manageSteamSubscription(
    { action: 'add', query: String(appid), country, mode },
    sessionActor(session),
  )
  if (!res.ok || !res.subscription) {
    await replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)
    return
  }
  const sub = res.subscription
  const modeText = formatSteamSubMode(sub.mode, sub.targetCents, countryCurrency(sub.country))
  await replySafe(
    session,
    ctx,
    `✅ 已${res.created ? '订阅' : '更新订阅'}《${sub.gameName}》（AppID ${sub.appid} · ${sub.country}）\n触发条件：${modeText}\n后续降价将自动推送至本会话。`,
  )
}

export default definePlugin<Config>({
  name: 'gamewatch',
  apiVersion: 5,
  displayName: '游戏雷达',
  description: 'Steam 史低查询与降价订阅、MC/Steam/HTTP 游戏服状态查询与上下线监控，支持交互按钮与 Agent 工具',
  permissions: ['net', 'db', 'proactive'],
  configSchema: CONFIG_SCHEMA,
  defaultConfig: DEFAULT_CONFIG,

  hooks: {
    async onInstall(ctx) {
      await initStore(ctx.db)
    },
  },

  services: {
    gamewatch: (ctx) => createGameWatchService(ctx),
  },

  tools: {
    steam_price: {
      service: 'gamewatch',
      method: 'querySteamPrice',
      description:
        '查询 Steam 游戏现价、折扣与历史最低价（配置 ITAD Key 时含精确 Steam 史低，否则含本地追踪最低价）。输入关键词或数字 AppID，返回匹配游戏的价格详情、商店链接与候选列表。仅只读查询。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['query'],
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '游戏名称关键词或 Steam AppID（例如 1245620）。', minLength: 1, maxLength: 100 },
          country: { type: 'string', description: '可选 Steam 商店区域代码，默认取插件配置。', enum: ['CN', 'HK', 'TW', 'US', 'JP'] },
        },
      },
      mapInput: ({ input, signal }) => [input as { query: string; country?: SteamCountry }, signal],
      mapOutput: (output) => toToolResult(output as SteamPriceQueryOutput, true),
    },

    steam_subscribe: {
      service: 'gamewatch',
      method: 'manageSteamSubscription',
      description:
        '管理当前会话的 Steam 降价订阅（新增/更新、退订或列出）。action=add 需提供 query，可选 country、mode（any_sale/hist_low/target_price）与 targetPrice（元）；action=remove 需提供 query；action=list 返回订阅列表。',
      permission: 'member',
      sideEffect: 'workspace_write',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', description: '操作类型：add 新增或更新、remove 退订、list 查看列表。', enum: ['add', 'remove', 'list'] },
          query: { type: 'string', description: 'Steam 游戏名或 AppID（action 为 add/remove 时必填）。', minLength: 1, maxLength: 100 },
          country: { type: 'string', description: '可选 Steam 商店区域代码，默认取插件配置。', enum: ['CN', 'HK', 'TW', 'US', 'JP'] },
          mode: { type: 'string', description: '提醒条件：any_sale 任意打折、hist_low 平/新史低、target_price 低于目标价。', enum: ['any_sale', 'hist_low', 'target_price'] },
          targetPrice: { type: 'number', description: '目标价格（单位元，如 99 或 149.5），mode=target_price 时生效。', minimum: 0.01, maximum: 99999 },
        },
      },
      mapInput: ({ input, actor, idempotencyKey, signal }) => [
        input as { action: 'add' | 'remove' | 'list'; query?: string; country?: SteamCountry; mode?: SteamSubMode; targetPrice?: number },
        actor,
        idempotencyKey,
        signal,
      ],
      mapOutput: (output) => toToolResult(output as SteamSubscribeOutput, false),
    },

    server_status: {
      service: 'gamewatch',
      method: 'queryServerStatus',
      description:
        '查询游戏服务器实时在线状态、在线人数、版本与 MOTD。支持传入当前会话已订阅的服务器别名，或直接传入公网地址与类型（mc_java/mc_bedrock/steam/http/probe）。仅只读查询，自动拦截内网地址。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['target'],
        additionalProperties: false,
        properties: {
          target: { type: 'string', description: '已订阅服务器别名，或公网服务器地址（如 mc.example.com、1.2.3.4:27015、https://...）。', minLength: 1, maxLength: 200 },
          type: { type: 'string', description: '服务器类型，直接传地址时可选，默认 mc_java（URL 默认 http）。', enum: ['mc_java', 'mc_bedrock', 'steam', 'http', 'probe'] },
        },
      },
      mapInput: ({ input, actor, signal }) => [input as { target: string; type?: ServerType }, actor, signal],
      mapOutput: (output) => toToolResult(output as ServerStatusOutput, true),
    },

    server_subscribe: {
      service: 'gamewatch',
      method: 'manageServerSubscription',
      description:
        '管理当前会话的游戏服务器监控订阅（新增/更新、退订或列出）。action=add 需提供无空白的 alias 和公网 address，可选 type 与 events（status/join/empty）；action=remove 需提供 alias；自动校验防 SSRF。',
      permission: 'member',
      sideEffect: 'workspace_write',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', description: '操作类型：add 新增或更新、remove 退订、list 查看列表。', enum: ['add', 'remove', 'list'] },
          alias: { type: 'string', description: '服务器友好别名（add/remove 时必填，1-32 非空白字符）。', minLength: 1, maxLength: 32, pattern: '^\\S{1,32}$' },
          address: { type: 'string', description: '公网服务器地址或 HTTP(S) URL（action=add 时必填）。', minLength: 1, maxLength: 200 },
          type: { type: 'string', description: '服务器类型，默认 mc_java（URL 默认 http）。', enum: ['mc_java', 'mc_bedrock', 'steam', 'http', 'probe'] },
          events: {
            type: 'array',
            description: '告警事件集合，默认 ["status", "join"]。',
            items: { type: 'string', enum: ['status', 'join', 'empty'] },
            minItems: 1,
            maxItems: 3,
            uniqueItems: true,
          },
        },
      },
      mapInput: ({ input, actor, idempotencyKey, signal }) => [
        input as { action: 'add' | 'remove' | 'list'; alias?: string; address?: string; type?: ServerType; events?: ServerEventFlag[] },
        actor,
        idempotencyKey,
        signal,
      ],
      mapOutput: (output) => toToolResult(output as ServerSubscribeOutput, false),
    },
  },

  commands: {
    steam: {
      description: '查 Steam 现价与史低',
      usage: '/steam <游戏名|AppID>',
      async handler({ session, ctx, argText }) {
        const query = argText.trim()
        if (!query) return replySafe(session, ctx, buildSteamHelpMessage(ctx.config))

        const res = await createGameWatchService(ctx).querySteamPrice({ query }, undefined, { resolveTopCandidate: false })
        if (!res.ok) return replySafe(session, ctx, res.error ?? `未找到与「${query}」相关的 Steam 游戏。`)
        if (res.mode === 'single' && res.card) return replySafe(session, ctx, buildSteamPriceCardMessage(res.card))

        const searchSession = {
          id: generateShortId(8),
          country: res.country ?? normalizeCountry(ctx.config.steam_country),
          query,
          hits: res.candidates ?? [],
          createdAt: Date.now(),
        }
        await saveSearchSession(ctx.db, searchSession, SESSION_TTL_MS)
        await replySafe(session, ctx, buildSteamCandidatesMessage(searchSession))
      },
    },

    'steam 订阅': {
      aliases: ['steam sub'],
      description: '订阅 Steam 游戏降价',
      usage: '/steam 订阅 <游戏名|AppID> [目标价|史低|打折]',
      async handler({ session, ctx, argText }) {
        const parsed = parseSteamSubArgs(argText)
        if (!parsed.query) {
          return replySafe(
            session,
            ctx,
            '用法：`/steam 订阅 <游戏名|AppID> [目标价|史低|打折]`\n示例：`/steam 订阅 1245620 史低` 或 `/steam 订阅 艾尔登法环 150`',
          )
        }
        const svc = createGameWatchService(ctx)
        const actor = sessionActor(session)
        let res = await svc.manageSteamSubscription(
          { action: 'add', query: parsed.query, ...(parsed.mode ? { mode: parsed.mode } : {}), ...(parsed.targetPrice !== undefined ? { targetPrice: parsed.targetPrice } : {}) },
          actor,
        )
        if (!res.ok && res.code === 'NOT_FOUND' && parsed.fallbackNumericSplit) {
          res = await svc.manageSteamSubscription(
            { action: 'add', query: parsed.fallbackNumericSplit.query, mode: 'target_price', targetPrice: parsed.fallbackNumericSplit.targetPrice },
            actor,
          )
        }
        if (!res.ok || !res.subscription) return replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)

        const sub = res.subscription
        const modeText = formatSteamSubMode(sub.mode, sub.targetCents, countryCurrency(sub.country))
        await replySafe(session, ctx, `✅ 已${res.created ? '订阅' : '更新订阅'}《${sub.gameName}》（AppID ${sub.appid}）\n触发条件：${modeText}\n后续降价将自动推送至本会话。`)
      },
    },

    'steam 退订': {
      aliases: ['steam unsub', 'steam del'],
      description: '退订 Steam 降价提醒',
      usage: '/steam 退订 <AppID|游戏名>',
      async handler({ session, ctx, argText }) {
        const query = argText.trim()
        if (!query) return replySafe(session, ctx, '用法：`/steam 退订 <AppID|游戏名>`')
        const res = await createGameWatchService(ctx).manageSteamSubscription({ action: 'remove', query }, sessionActor(session))
        if (!res.ok) return replySafe(session, ctx, `退订失败：${res.error ?? '未知错误'}`)
        const label = res.subscription ? `《${res.subscription.gameName}》（${res.subscription.appid}）` : query
        await replySafe(session, ctx, `已取消订阅 ${label}。`)
      },
    },

    'steam 列表': {
      aliases: ['steam list'],
      description: '查看 Steam 订阅列表',
      usage: '/steam 列表',
      async handler({ session, ctx }) {
        const res = await createGameWatchService(ctx).manageSteamSubscription({ action: 'list' }, sessionActor(session))
        await replySafe(session, ctx, res.ok ? buildSteamSubListMessage(res.subscriptions ?? []) : (res.error ?? '无法查看订阅列表。'))
      },
    },

    srv: {
      aliases: ['服', 'mc'],
      description: '查询游戏服实时状态',
      usage: '/srv <别名|地址> [bedrock|steam|http|probe]',
      async handler({ session, ctx, args }) {
        if (args.length === 0) return replySafe(session, ctx, buildServerHelpMessage(ctx.config))
        let explicitType: ServerType | undefined
        if (args[1]) {
          const parsed = parseServerType(args[1])
          if (!parsed) return replySafe(session, ctx, `不支持的服务器类型：${args[1]}（可选 mc_java、mc_bedrock、steam、http、probe）`)
          explicitType = parsed
        }
        const res = await createGameWatchService(ctx).queryServerStatus(
          { target: args[0]!, ...(explicitType ? { type: explicitType } : {}) },
          sessionActor(session),
        )
        await replySafe(session, ctx, res.ok && res.result ? buildServerStatusMessage(res.result, res.alias) : `查询失败：${res.error ?? '未知错误'}`)
      },
    },

    'srv 订阅': {
      aliases: ['服 订阅', 'srv sub'],
      description: '订阅游戏服状态监控',
      usage: '/srv 订阅 <别名> <地址> [类型] [events]',
      async handler({ session, ctx, args }) {
        const parsed = parseServerSubArgs(args)
        if (!parsed.ok) return replySafe(session, ctx, parsed.error)

        const res = await createGameWatchService(ctx).manageServerSubscription(
          { action: 'add', alias: parsed.alias, address: parsed.address, ...(parsed.type ? { type: parsed.type } : {}), ...(parsed.events ? { events: parsed.events } : {}) },
          sessionActor(session),
        )
        if (!res.ok || !res.subscription) return replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)

        const sub = res.subscription
        const st = res.initialStatus
        const statusSummary = !st
          ? ''
          : st.online
            ? st.playersOnline !== null
              ? `🟢 当前在线（${st.playersOnline}${st.playersMax !== null ? `/${st.playersMax}` : ''} 人）`
              : '🟢 当前在线'
            : '🔴 当前离线（恢复上线后将通知）'
        await replySafe(
          session,
          ctx,
          [`✅ 已${res.created ? '订阅' : '更新监控'}游戏服「${sub.alias}」`, `类型：${serverTypeLabel(sub.serverType)} ｜ 地址：${sub.address}`, `告警事件：${sub.events.join(', ')}`, ...(statusSummary ? [statusSummary] : [])].join('\n'),
        )
      },
    },

    'srv 退订': {
      aliases: ['服 退订', 'srv unsub'],
      description: '取消游戏服状态监控',
      usage: '/srv 退订 <别名>',
      async handler({ session, ctx, argText }) {
        const alias = argText.trim()
        if (!alias) return replySafe(session, ctx, '用法：`/srv 退订 <别名>`')
        const res = await createGameWatchService(ctx).manageServerSubscription({ action: 'remove', alias }, sessionActor(session))
        await replySafe(session, ctx, res.ok ? `已取消游戏服「${alias}」的状态监控。` : `退订失败：${res.error ?? '未知错误'}`)
      },
    },

    'srv 列表': {
      aliases: ['服 列表', 'srv list'],
      description: '查看已订阅的游戏服',
      usage: '/srv 列表',
      async handler({ session, ctx }) {
        const res = await createGameWatchService(ctx).manageServerSubscription({ action: 'list' }, sessionActor(session))
        await replySafe(session, ctx, res.ok ? buildServerSubListMessage(res.subscriptions ?? []) : (res.error ?? '无法查看游戏服列表。'))
      },
    },
  },

  buttons: {
    gw_pick0: handleSteamPickButton,
    gw_pick1: handleSteamPickButton,
    gw_pick2: handleSteamPickButton,
    gw_pick3: handleSteamPickButton,
    gw_pick4: handleSteamPickButton,
    gw_sub: handleSteamSubButton,
    gw_sub_alt: handleSteamSubButton,
  },

  cron: {
    poll: {
      cron: '* * * * *',
      async handler({ ctx, scheduledAt }) {
        const meta = await getMetaNumbers(ctx.db, ['last_steam_poll_at', 'last_server_poll_at', 'last_cleanup_at'])
        const steamIntervalMs = clampInt(ctx.config.steam_poll_minutes, DEFAULT_CONFIG.steam_poll_minutes, 15, 720) * 60_000
        const serverIntervalMs = clampInt(ctx.config.server_poll_minutes, DEFAULT_CONFIG.server_poll_minutes, 2, 60) * 60_000

        const steamDue = scheduledAt - (meta['last_steam_poll_at'] ?? 0) >= steamIntervalMs
        const serverDue = scheduledAt - (meta['last_server_poll_at'] ?? 0) >= serverIntervalMs
        const cleanupDue = scheduledAt - (meta['last_cleanup_at'] ?? 0) >= CLEANUP_INTERVAL_MS
        if (!steamDue && !serverDue && !cleanupDue) return

        // 每次分钟调度至多执行一个阶段，先持久化游标再执行重活，避免 50 子请求超限及 1 分钟崩溃循环
        const budget = new SubrequestBudget(MAX_SUBREQUESTS_PER_TICK, MAX_PROACTIVE_SENDS_PER_TICK, 2)

        if (steamDue) {
          await setMetaNumber(ctx.db, 'last_steam_poll_at', scheduledAt)
          try {
            await pollSteamSubscriptions(ctx, scheduledAt, budget)
          } catch (err) {
            ctx.logger.error('Steam 订阅轮询异常', { error: err instanceof Error ? err.message : String(err) })
          }
        } else if (serverDue) {
          await setMetaNumber(ctx.db, 'last_server_poll_at', scheduledAt)
          try {
            await pollServerSubscriptions(ctx, scheduledAt, budget)
          } catch (err) {
            ctx.logger.error('游戏服监控轮询异常', { error: err instanceof Error ? err.message : String(err) })
          }
        } else {
          await setMetaNumber(ctx.db, 'last_cleanup_at', scheduledAt)
          try {
            await purgeExpiredRecords(ctx.db, scheduledAt)
          } catch (err) {
            ctx.logger.warn('清理过期搜索会话与幂等记录失败', { error: err instanceof Error ? err.message : String(err) })
          }
        }
      },
    },
  },
})
