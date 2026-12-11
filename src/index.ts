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
  inferDefaultServerType,
  parseAppId,
  type GameWatchService,
  type ServerStatusOutput,
  type ServerSubscribeOutput,
  type SteamPriceQueryOutput,
  type SteamSubscribeOutput,
} from './service.js'
import { fetchSteamPriceCard, pollSteamSubscriptions, searchSteamStore } from './steam.js'
import {
  getMetaNumbers,
  getServerStatesBatch,
  getSteamGamesCacheBatch,
  initStore,
  listServerSubsForTarget,
  listSteamSubsForTarget,
  loadSearchSession,
  purgeExpiredSessions,
  saveSearchSession,
  setMetaNumbers,
  type MetaKey,
} from './store.js'
import {
  clampInt,
  CLEANUP_INTERVAL_MS,
  CONFIG_SCHEMA,
  countryCurrency,
  DEFAULT_CONFIG,
  generateShortId,
  isValidChatScene,
  normalizeCountry,
  normalizeEvents,
  parseServerType,
  serverTypeLabel,
  SESSION_TTL_MS,
  type Config,
  type ServerEventFlag,
  type ServerType,
  type SteamCountry,
  type SteamSearchSession,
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

/** 统一回复封装：频道场景自动降级纯文本，群聊/单聊带按钮失败时自动回退纯文本 */
async function replySafe(session: Session, ctx: PluginContext<Config>, message: OutgoingMessage): Promise<void> {
  const payload: OutgoingMessage =
    session.scene === 'guild' || session.scene === 'guild_dm'
      ? typeof message === 'string'
        ? message
        : (message.text ?? message.markdown?.content ?? '')
      : message

  const res = await session.reply(payload)
  if (!res.ok && typeof payload !== 'string' && payload.keyboard && payload.text) {
    ctx.logger.warn('带按钮消息发送失败，自动回退纯文本', {
      status: res.status,
      code: res.code,
      error: res.error,
    })
    await session.reply(payload.text)
  }
}

function parseExplicitTargetPrice(token: string): number | null {
  const match = token.trim().match(/^(?:<=|≤|¥|￥|\$)?(\d+(?:\.\d{1,2})?)(?:元|块)?$/)
  if (!match) return null
  const val = Number(match[1])
  if (!Number.isFinite(val) || val <= 0 || val > 99999) return null
  return val
}

function isExplicitPriceToken(token: string): boolean {
  return /^(?:<=|≤|¥|￥|\$)\d+(?:\.\d{1,2})?(?:元|块)?$/.test(token.trim()) || /^\d+(?:\.\d{1,2})?(?:元|块)$/.test(token.trim()) || /^\d+\.\d{1,2}$/.test(token.trim())
}

function parseSteamSubArgs(argText: string): {
  query: string
  mode?: SteamSubMode
  targetPrice?: number
  fallbackNumericSplit?: { query: string; targetPrice: number }
} {
  const tokens = argText.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return { query: '' }
  if (tokens.length === 1) return { query: tokens[0]! }

  const last = tokens[tokens.length - 1]!
  const lastLower = last.toLowerCase()
  const prefix = tokens.slice(0, -1).join(' ')

  if (lastLower === '史低' || lastLower === 'hist_low' || lastLower === 'low') {
    return { query: prefix, mode: 'hist_low' }
  }
  if (lastLower === '打折' || lastLower === '任意打折' || lastLower === 'any_sale' || lastLower === 'sale') {
    return { query: prefix, mode: 'any_sale' }
  }

  const priceVal = parseExplicitTargetPrice(last)
  if (priceVal !== null) {
    // 首位是数字 AppID，或尾词带明确货币/比较符/小数，或前缀无 ASCII 字母（如「艾尔登法环 150」），直接按目标价解析
    if (parseAppId(prefix) !== null || isExplicitPriceToken(last) || !/[a-zA-Z]/.test(prefix)) {
      return { query: prefix, mode: 'target_price', targetPrice: priceVal }
    }
    // 兼容英文名带数字（如 Cyberpunk 2077 vs Elden Ring 150）：先搜全称，搜不到再拆尾数为目标价
    return { query: argText.trim(), fallbackNumericSplit: { query: prefix, targetPrice: priceVal } }
  }

  return { query: argText.trim() }
}

interface ParsedServerSubArgs {
  ok: true
  alias: string
  address: string
  type?: ServerType
  events?: ServerEventFlag[]
}

function parseServerSubArgs(args: readonly string[]): ParsedServerSubArgs | { ok: false; error: string } {
  const positional: string[] = []
  let flagType: string | undefined
  let flagEvents: string | undefined

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!
    if (tok === '--type' || tok === '-t') {
      flagType = args[++i]
      if (!flagType) return { ok: false, error: '参数 `--type` 缺少取值（可选 mc_java/mc_bedrock/steam/http/probe）' }
    } else if (tok.startsWith('--type=')) {
      flagType = tok.slice('--type='.length)
    } else if (tok === '--events' || tok === '-e') {
      flagEvents = args[++i]
      if (!flagEvents) return { ok: false, error: '参数 `--events` 缺少取值（可选 status,join,empty）' }
    } else if (tok.startsWith('--events=')) {
      flagEvents = tok.slice('--events='.length)
    } else {
      positional.push(tok)
    }
  }

  if (positional.length < 2) {
    return {
      ok: false,
      error: '用法：`/srv 订阅 <别名> <地址> [类型] [events]`\n示例：`/srv 订阅 我的MC mc.example.com mc_java status,join`',
    }
  }

  const alias = positional[0]!
  const address = positional[1]!
  let typeRaw = flagType
  let eventsRaw = flagEvents

  for (const extra of positional.slice(2)) {
    if (!typeRaw && parseServerType(extra) !== null) {
      typeRaw = extra
    } else if (!eventsRaw) {
      eventsRaw = extra
    } else {
      return { ok: false, error: `无法识别的多余参数：${extra}` }
    }
  }

  let serverType: ServerType | undefined
  if (typeRaw !== undefined) {
    const parsed = parseServerType(typeRaw)
    if (!parsed) {
      return {
        ok: false,
        error: `不支持的服务器类型：${typeRaw}（可选 mc_java、mc_bedrock、steam、http、probe）`,
      }
    }
    serverType = parsed
  }

  let events: ServerEventFlag[] | undefined
  if (eventsRaw !== undefined) {
    const parsedEvents = normalizeEvents(eventsRaw)
    if (!parsedEvents.ok) {
      return {
        ok: false,
        error: `不支持的监控事件：${parsedEvents.invalid.join('、')}（可选 status、join、empty）`,
      }
    }
    events = parsedEvents.events
  }

  return { ok: true, alias, address, type: serverType, events }
}

function toToolResult<T extends { ok: boolean; error?: string; code?: string }>(
  result: T,
  retryable = false,
): PluginToolResult {
  if (result.ok) {
    return { status: 'success', output: result }
  }
  return {
    status: 'failed',
    error: {
      code: result.code ?? 'OPERATION_FAILED',
      message: result.error ?? '操作失败',
      retryable,
    },
  }
}

const handleSteamPickButton: ButtonHandler<Config> = async ({ session, ctx, buttonData }) => {
  const sep = buttonData.lastIndexOf(':')
  if (sep <= 0) return 1
  const sid = buttonData.slice(0, sep)
  const idx = Number(buttonData.slice(sep + 1))
  if (!Number.isInteger(idx) || idx < 0) return 1

  const searchSession = await loadSearchSession(ctx.db, sid)
  if (!searchSession) {
    await replySafe(session, ctx, '该搜索列表已过期，请重新发送 `/steam <游戏名>`。')
    return
  }
  const hit = searchSession.hits[idx]
  if (!hit) {
    await replySafe(session, ctx, '未找到对应候选游戏，请重新搜索。')
    return
  }

  const res = await fetchSteamPriceCard(ctx, hit.appid, {
    country: searchSession.country,
    knownName: hit.name,
  })
  if (!res.card) {
    await replySafe(session, ctx, res.error ?? '查询 Steam 价格失败，请稍后重试。')
    return
  }
  await replySafe(session, ctx, buildSteamPriceCardMessage(res.card))
}

const handleSteamSubButton: ButtonHandler<Config> = async ({ session, ctx, buttonData }) => {
  const [modeRaw, appidRaw, countryRaw] = buttonData.split(':')
  const appid = parseAppId(appidRaw ?? '')
  const mode: SteamSubMode | null =
    modeRaw === 'hist_low' || modeRaw === 'any_sale' ? modeRaw : null
  if (!appid || !mode) return 1

  const svc = createGameWatchService(ctx)
  const res = await svc.manageSteamSubscription(
    { action: 'add', query: String(appid), mode },
    { scene: session.scene, targetId: session.targetId, userId: session.userId },
  )
  if (!res.ok || !res.subscription) {
    await replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)
    return
  }
  const country: SteamCountry = normalizeCountry(countryRaw ?? res.subscription.country)
  const modeText = formatSteamSubMode(res.subscription.mode, res.subscription.targetCents, countryCurrency(country))
  await replySafe(
    session,
    ctx,
    `✅ 已${res.created ? '订阅' : '更新订阅'}《${res.subscription.gameName}》（AppID ${res.subscription.appid}）\n触发条件：${modeText}\n后续降价将自动推送至本会话。`,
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
        '查询 Steam 游戏现价、折扣与历史最低价（配置 ITAD Key 时含精确史低，否则含本地追踪最低价）。输入关键词或数字 AppID，返回匹配游戏的价格详情、商店链接与候选列表。仅只读查询。',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['query'],
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            description: '游戏名称关键词或 Steam AppID（例如 1245620）。',
            minLength: 1,
            maxLength: 100,
          },
          country: {
            type: 'string',
            description: '可选 Steam 商店区域代码，默认取插件配置。',
            enum: ['CN', 'HK', 'TW', 'US', 'JP'],
          },
        },
      },
      mapInput: ({ input, signal }) => [input as { query: string; country?: SteamCountry }, signal],
      mapOutput: (output) => toToolResult(output as SteamPriceQueryOutput, true),
    },

    steam_subscribe: {
      service: 'gamewatch',
      method: 'manageSteamSubscription',
      description:
        '管理当前会话的 Steam 降价订阅（新增/更新、退订或列出）。action=add 需提供 query，可选 mode（any_sale/hist_low/target_price）与 targetPrice（元）；action=remove 需提供 query；action=list 返回订阅列表。',
      permission: 'member',
      sideEffect: 'workspace_write',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            description: '操作类型：add 新增或更新、remove 退订、list 查看列表。',
            enum: ['add', 'remove', 'list'],
          },
          query: {
            type: 'string',
            description: 'Steam 游戏名或 AppID（action 为 add/remove 时必填）。',
            minLength: 1,
            maxLength: 100,
          },
          mode: {
            type: 'string',
            description: '提醒条件：any_sale 任意打折、hist_low 平/新史低、target_price 低于目标价。',
            enum: ['any_sale', 'hist_low', 'target_price'],
          },
          targetPrice: {
            type: 'number',
            description: '目标价格（单位元，如 99 或 149.5），mode=target_price 时生效。',
            minimum: 0.01,
            maximum: 99999,
          },
        },
      },
      mapInput: ({ input, actor, idempotencyKey, signal }) => [
        input as { action: 'add' | 'remove' | 'list'; query?: string; mode?: SteamSubMode; targetPrice?: number },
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
          target: {
            type: 'string',
            description: '已订阅服务器别名，或公网服务器地址（如 mc.example.com、1.2.3.4:27015、https://...）。',
            minLength: 1,
            maxLength: 200,
          },
          type: {
            type: 'string',
            description: '服务器类型，直接传地址时可选，默认 mc_java（URL 默认 http）。',
            enum: ['mc_java', 'mc_bedrock', 'steam', 'http', 'probe'],
          },
        },
      },
      mapInput: ({ input, actor, signal }) => [
        input as { target: string; type?: ServerType },
        actor,
        signal,
      ],
      mapOutput: (output) => toToolResult(output as ServerStatusOutput, true),
    },

    server_subscribe: {
      service: 'gamewatch',
      method: 'manageServerSubscription',
      description:
        '管理当前会话的游戏服务器监控订阅（新增/更新、退订或列出）。action=add 需提供 alias 和公网 address，可选 type 与 events（status/join/empty）；action=remove 需提供 alias；自动校验防 SSRF。',
      permission: 'member',
      sideEffect: 'workspace_write',
      version: 1,
      timeoutMs: 12_000,
      inputSchema: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            description: '操作类型：add 新增或更新、remove 退订、list 查看列表。',
            enum: ['add', 'remove', 'list'],
          },
          alias: {
            type: 'string',
            description: '服务器友好别名（add/remove 时必填，1-32 字符）。',
            minLength: 1,
            maxLength: 32,
          },
          address: {
            type: 'string',
            description: '公网服务器地址或 HTTP(S) URL（action=add 时必填）。',
            minLength: 1,
            maxLength: 200,
          },
          type: {
            type: 'string',
            description: '服务器类型，默认 mc_java（URL 默认 http）。',
            enum: ['mc_java', 'mc_bedrock', 'steam', 'http', 'probe'],
          },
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
        input as {
          action: 'add' | 'remove' | 'list'
          alias?: string
          address?: string
          type?: ServerType
          events?: ServerEventFlag[]
        },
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
        if (!query) {
          await replySafe(session, ctx, buildSteamHelpMessage(ctx.config))
          return
        }

        const country = normalizeCountry(ctx.config.steam_country, DEFAULT_CONFIG.steam_country)
        const directAppId = parseAppId(query)
        if (directAppId !== null) {
          const res = await fetchSteamPriceCard(ctx, directAppId, { country })
          if (!res.card) {
            await replySafe(session, ctx, res.error ?? `未找到 Steam AppID ${directAppId}`)
            return
          }
          await replySafe(session, ctx, buildSteamPriceCardMessage(res.card))
          return
        }

        const timeoutMs = clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
        const search = await searchSteamStore(query, country, timeoutMs)
        if (search.error) {
          await replySafe(session, ctx, `Steam 查询失败：${search.error}`)
          return
        }
        if (search.hits.length === 0) {
          await replySafe(session, ctx, `未找到与「${query}」相关的 Steam 游戏。`)
          return
        }
        if (search.hits.length === 1) {
          const only = search.hits[0]!
          const res = await fetchSteamPriceCard(ctx, only.appid, { country, knownName: only.name })
          if (!res.card) {
            await replySafe(session, ctx, res.error ?? '获取 Steam 游戏详情失败。')
            return
          }
          await replySafe(session, ctx, buildSteamPriceCardMessage(res.card))
          return
        }

        const searchSession: SteamSearchSession = {
          id: generateShortId(8),
          country,
          query,
          ownerId: session.userId,
          hits: search.hits.slice(0, 5),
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
          await replySafe(
            session,
            ctx,
            '用法：`/steam 订阅 <游戏名|AppID> [目标价|史低|打折]`\n示例：`/steam 订阅 1245620 史低` 或 `/steam 订阅 艾尔登法环 150`',
          )
          return
        }

        const svc = createGameWatchService(ctx)
        let res = await svc.manageSteamSubscription(
          {
            action: 'add',
            query: parsed.query,
            ...(parsed.mode ? { mode: parsed.mode } : {}),
            ...(parsed.targetPrice !== undefined ? { targetPrice: parsed.targetPrice } : {}),
          },
          { scene: session.scene, targetId: session.targetId, userId: session.userId },
        )

        if (!res.ok && res.code === 'NOT_FOUND' && parsed.fallbackNumericSplit) {
          res = await svc.manageSteamSubscription(
            {
              action: 'add',
              query: parsed.fallbackNumericSplit.query,
              mode: 'target_price',
              targetPrice: parsed.fallbackNumericSplit.targetPrice,
            },
            { scene: session.scene, targetId: session.targetId, userId: session.userId },
          )
        }

        if (!res.ok || !res.subscription) {
          await replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)
          return
        }
        const sub = res.subscription
        const modeText = formatSteamSubMode(sub.mode, sub.targetCents, countryCurrency(sub.country))
        await replySafe(
          session,
          ctx,
          `✅ 已${res.created ? '订阅' : '更新订阅'}《${sub.gameName}》（AppID ${sub.appid}）\n触发条件：${modeText}\n后续降价将自动推送至本会话。`,
        )
      },
    },

    'steam 退订': {
      aliases: ['steam unsub', 'steam del'],
      description: '退订 Steam 降价提醒',
      usage: '/steam 退订 <AppID|游戏名>',
      async handler({ session, ctx, argText }) {
        const query = argText.trim()
        if (!query) {
          await replySafe(session, ctx, '用法：`/steam 退订 <AppID|游戏名>`')
          return
        }
        const svc = createGameWatchService(ctx)
        const res = await svc.manageSteamSubscription(
          { action: 'remove', query },
          { scene: session.scene, targetId: session.targetId, userId: session.userId },
        )
        if (!res.ok) {
          await replySafe(session, ctx, `退订失败：${res.error ?? '未知错误'}`)
          return
        }
        const label = res.subscription ? `《${res.subscription.gameName}》（${res.subscription.appid}）` : query
        await replySafe(session, ctx, `已取消订阅 ${label}。`)
      },
    },

    'steam 列表': {
      aliases: ['steam list'],
      description: '查看 Steam 订阅列表',
      usage: '/steam 列表',
      async handler({ session, ctx }) {
        if (!isValidChatScene(session.scene) || !session.targetId) {
          await replySafe(session, ctx, '当前会话不支持查看订阅列表。')
          return
        }
        const subs = await listSteamSubsForTarget(ctx.db, session.scene, session.targetId)
        const cacheMap = await getSteamGamesCacheBatch(
          ctx.db,
          subs.map((s) => `${s.country}:${s.appid}`),
        )
        await replySafe(session, ctx, buildSteamSubListMessage(subs, cacheMap))
      },
    },

    srv: {
      aliases: ['服', 'mc'],
      description: '查询游戏服实时状态',
      usage: '/srv <别名|地址> [bedrock|steam|http|probe]',
      async handler({ session, ctx, command, args }) {
        if (args.length === 0) {
          await replySafe(session, ctx, buildServerHelpMessage(ctx.config))
          return
        }
        const target = args[0]!
        let explicitType: ServerType | undefined
        if (args[1]) {
          const parsed = parseServerType(args[1])
          if (!parsed) {
            await replySafe(
              session,
              ctx,
              `不支持的服务器类型：${args[1]}（可选 mc_java、mc_bedrock、steam、http、probe）`,
            )
            return
          }
          explicitType = parsed
        } else if (command.toLowerCase() === 'mc' && !/^https?:\/\//i.test(target)) {
          explicitType = undefined // 仍优先查已订阅别名，未命中则默认 mc_java
        }

        const svc = createGameWatchService(ctx)
        const res = await svc.queryServerStatus(
          { target, ...(explicitType ? { type: explicitType } : {}) },
          { scene: session.scene, targetId: session.targetId },
        )
        if (!res.ok || !res.result) {
          await replySafe(session, ctx, `查询失败：${res.error ?? '未知错误'}`)
          return
        }
        await replySafe(session, ctx, buildServerStatusMessage(res.result, res.alias))
      },
    },

    'srv 订阅': {
      aliases: ['服 订阅', 'srv sub'],
      description: '订阅游戏服状态监控',
      usage: '/srv 订阅 <别名> <地址> [类型] [events]',
      async handler({ session, ctx, args }) {
        const parsed = parseServerSubArgs(args)
        if (!parsed.ok) {
          await replySafe(session, ctx, parsed.error)
          return
        }
        const svc = createGameWatchService(ctx)
        const res = await svc.manageServerSubscription(
          {
            action: 'add',
            alias: parsed.alias,
            address: parsed.address,
            ...(parsed.type ? { type: parsed.type } : { type: inferDefaultServerType(parsed.address) }),
            ...(parsed.events ? { events: parsed.events } : {}),
          },
          { scene: session.scene, targetId: session.targetId, userId: session.userId },
        )
        if (!res.ok || !res.subscription) {
          await replySafe(session, ctx, `订阅失败：${res.error ?? '未知错误'}`)
          return
        }
        const sub = res.subscription
        const statusSummary = res.initialStatus
          ? res.initialStatus.online
            ? res.initialStatus.playersOnline !== null
              ? `🟢 当前在线（${res.initialStatus.playersOnline}${res.initialStatus.playersMax !== null ? `/${res.initialStatus.playersMax}` : ''} 人）`
              : '🟢 当前在线'
            : '🔴 当前离线（恢复上线后将通知）'
          : ''
        await replySafe(
          session,
          ctx,
          [
            `✅ 已${res.created ? '订阅' : '更新监控'}游戏服「${sub.alias}」`,
            `类型：${serverTypeLabel(sub.serverType)} ｜ 地址：${sub.address}`,
            `告警事件：${sub.events.join(', ')}`,
            ...(statusSummary ? [statusSummary] : []),
          ].join('\n'),
        )
      },
    },

    'srv 退订': {
      aliases: ['服 退订', 'srv unsub'],
      description: '取消游戏服状态监控',
      usage: '/srv 退订 <别名>',
      async handler({ session, ctx, argText }) {
        const alias = argText.trim()
        if (!alias) {
          await replySafe(session, ctx, '用法：`/srv 退订 <别名>`')
          return
        }
        const svc = createGameWatchService(ctx)
        const res = await svc.manageServerSubscription(
          { action: 'remove', alias },
          { scene: session.scene, targetId: session.targetId, userId: session.userId },
        )
        if (!res.ok) {
          await replySafe(session, ctx, `退订失败：${res.error ?? '未知错误'}`)
          return
        }
        await replySafe(session, ctx, `已取消游戏服「${alias}」的状态监控。`)
      },
    },

    'srv 列表': {
      aliases: ['服 列表', 'srv list'],
      description: '查看已订阅的游戏服',
      usage: '/srv 列表',
      async handler({ session, ctx }) {
        if (!isValidChatScene(session.scene) || !session.targetId) {
          await replySafe(session, ctx, '当前会话不支持查看游戏服列表。')
          return
        }
        const subs = await listServerSubsForTarget(ctx.db, session.scene, session.targetId)
        const stateMap = await getServerStatesBatch(
          ctx.db,
          subs.map((s) => s.probeKey),
        )
        await replySafe(session, ctx, buildServerSubListMessage(subs, stateMap))
      },
    },
  },

  buttons: {
    gw_pick: handleSteamPickButton,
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
        const steamIntervalMs =
          clampInt(ctx.config.steam_poll_minutes, DEFAULT_CONFIG.steam_poll_minutes, 15, 720) * 60_000
        const serverIntervalMs =
          clampInt(ctx.config.server_poll_minutes, DEFAULT_CONFIG.server_poll_minutes, 2, 60) * 60_000

        const steamDue = scheduledAt - (meta['last_steam_poll_at'] ?? 0) >= steamIntervalMs
        const serverDue = scheduledAt - (meta['last_server_poll_at'] ?? 0) >= serverIntervalMs
        const cleanupDue = scheduledAt - (meta['last_cleanup_at'] ?? 0) >= CLEANUP_INTERVAL_MS

        if (!steamDue && !serverDue && !cleanupDue) return

        const updates: Array<readonly [MetaKey, number]> = []

        if (steamDue) {
          try {
            await pollSteamSubscriptions(ctx, scheduledAt)
          } catch (err) {
            ctx.logger.error('Steam 订阅轮询异常', { error: err instanceof Error ? err.message : String(err) })
          }
          updates.push(['last_steam_poll_at', scheduledAt])
        }

        if (serverDue) {
          try {
            await pollServerSubscriptions(ctx, scheduledAt)
          } catch (err) {
            ctx.logger.error('游戏服监控轮询异常', { error: err instanceof Error ? err.message : String(err) })
          }
          updates.push(['last_server_poll_at', scheduledAt])
        }

        if (cleanupDue) {
          try {
            await purgeExpiredSessions(ctx.db, scheduledAt)
          } catch (err) {
            ctx.logger.warn('清理过期搜索会话失败', { error: err instanceof Error ? err.message : String(err) })
          }
          updates.push(['last_cleanup_at', scheduledAt])
        }

        await setMetaNumbers(ctx.db, updates)
      },
    },
  },
})
