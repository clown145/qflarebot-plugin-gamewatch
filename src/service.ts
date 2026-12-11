import type { PluginContext, ToolActor } from '@qqbot/sdk'
import { probeGameServer, validateServerAddress } from './server.js'
import { fetchSteamPriceCard, searchSteamStore } from './steam.js'
import {
  countServerSubsForTarget,
  countSteamSubsForTarget,
  deleteServerSub,
  deleteSteamSub,
  getServerStatesBatch,
  getServerSubByAlias,
  getServerSubByIdempotencyKey,
  getSteamGamesCacheBatch,
  getSteamSubByIdempotencyKey,
  getSteamSubByKey,
  listServerSubsForTarget,
  listSteamSubsForTarget,
  upsertServerStates,
  upsertServerSub,
  upsertSteamSub,
} from './store.js'
import {
  clampInt,
  DEFAULT_CONFIG,
  isValidChatScene,
  makeProbeKey,
  makeSteamSubKey,
  normalizeCountry,
  normalizeEvents,
  type ChatScene,
  type Config,
  type ServerEventFlag,
  type ServerProbeResult,
  type ServerSubscription,
  type ServerType,
  type SteamCountry,
  type SteamPriceCardData,
  type SteamSearchHit,
  type SteamSubMode,
  type SteamSubscription,
} from './types.js'

export interface SteamPriceQueryOutput {
  ok: boolean
  mode: 'single' | 'candidates' | 'not_found'
  card?: SteamPriceCardData
  candidates?: SteamSearchHit[]
  error?: string
  code?: string
}

export interface SteamSubscribeOutput {
  ok: boolean
  action: 'add' | 'remove' | 'list'
  created?: boolean
  deduplicated?: boolean
  removed?: boolean
  subscription?: SteamSubscription
  subscriptions?: Array<SteamSubscription & { priceCents: number | null; discountPct: number; currency: string | null }>
  error?: string
  code?: string
}

export interface ServerStatusOutput {
  ok: boolean
  alias?: string
  result?: ServerProbeResult
  error?: string
  code?: string
}

export interface ServerSubscribeOutput {
  ok: boolean
  action: 'add' | 'remove' | 'list'
  created?: boolean
  deduplicated?: boolean
  removed?: boolean
  subscription?: ServerSubscription
  initialStatus?: ServerProbeResult
  subscriptions?: Array<
    ServerSubscription & {
      online: boolean | null
      playersOnline: number | null
      playersMax: number | null
    }
  >
  error?: string
  code?: string
}

export type ActorScope = Pick<ToolActor, 'scene' | 'targetId' | 'userId'>

export interface GameWatchService {
  querySteamPrice(
    input: { query: string; country?: SteamCountry },
    signal?: AbortSignal,
  ): Promise<SteamPriceQueryOutput>
  manageSteamSubscription(
    input: {
      action: 'add' | 'remove' | 'list'
      query?: string
      mode?: SteamSubMode
      targetPrice?: number
    },
    actor: ActorScope,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<SteamSubscribeOutput>
  queryServerStatus(
    input: { target: string; type?: ServerType },
    actor: Pick<ActorScope, 'scene' | 'targetId'>,
    signal?: AbortSignal,
  ): Promise<ServerStatusOutput>
  manageServerSubscription(
    input: {
      action: 'add' | 'remove' | 'list'
      alias?: string
      address?: string
      type?: ServerType
      events?: ServerEventFlag[]
    },
    actor: ActorScope,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<ServerSubscribeOutput>
}

export function inferDefaultServerType(address: string): ServerType {
  if (/^https?:\/\//i.test(address.trim())) return 'http'
  return 'mc_java'
}

export function parseAppId(raw: string): number | null {
  const clean = raw.trim()
  if (!/^\d{1,10}$/.test(clean)) return null
  const n = Number(clean)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function assertActorScene(actor: Pick<ActorScope, 'scene' | 'targetId'>): { ok: true; scene: ChatScene; targetId: string } | { ok: false; error: string } {
  if (!isValidChatScene(actor.scene) || !actor.targetId.trim()) {
    return { ok: false, error: '当前会话不支持持久化订阅（缺少有效会话标识）' }
  }
  return { ok: true, scene: actor.scene, targetId: actor.targetId.trim() }
}

export function createGameWatchService(ctx: PluginContext<Config>): GameWatchService {
  const timeoutMs = () => clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const maxSubs = () => clampInt(ctx.config.max_subs_per_target, DEFAULT_CONFIG.max_subs_per_target, 1, 100)

  return {
    async querySteamPrice(input, signal) {
      const query = String(input.query ?? '').trim()
      if (!query) {
        return { ok: false, mode: 'not_found', code: 'INVALID_ARGUMENT', error: '请提供游戏名称或 Steam AppID' }
      }
      const country = normalizeCountry(input.country ?? ctx.config.steam_country, DEFAULT_CONFIG.steam_country)

      const directAppId = parseAppId(query)
      if (directAppId !== null) {
        const res = await fetchSteamPriceCard(ctx, directAppId, { country, signal })
        if (!res.card) {
          return { ok: false, mode: 'not_found', code: 'NOT_FOUND', error: res.error ?? '未找到对应 Steam 游戏' }
        }
        return { ok: true, mode: 'single', card: res.card }
      }

      const search = await searchSteamStore(query, country, timeoutMs(), signal)
      if (search.error) {
        return { ok: false, mode: 'not_found', code: 'UPSTREAM_ERROR', error: search.error }
      }
      if (search.hits.length === 0) {
        return { ok: false, mode: 'not_found', code: 'NOT_FOUND', error: `未找到与「${query}」相关的 Steam 游戏` }
      }

      if (search.hits.length === 1) {
        const first = search.hits[0]!
        const res = await fetchSteamPriceCard(ctx, first.appid, { country, knownName: first.name, signal })
        if (res.card) return { ok: true, mode: 'single', card: res.card }
      }

      // 优先检查是否存在精确同名命中；即便返回多候选，也附带首位完整卡片信息便于 Agent 直接作答
      const top5 = search.hits.slice(0, 5)
      const exact = top5.find((h) => h.name.toLowerCase() === query.toLowerCase())
      const primary = exact ?? top5[0]!
      const primaryCardRes = await fetchSteamPriceCard(ctx, primary.appid, {
        country,
        knownName: primary.name,
        signal,
      })

      return {
        ok: true,
        mode: exact ? 'single' : 'candidates',
        ...(primaryCardRes.card ? { card: primaryCardRes.card } : {}),
        candidates: top5,
      }
    },

    async manageSteamSubscription(input, actor, idempotencyKey, signal) {
      const scope = assertActorScene(actor)
      if (!scope.ok) {
        return { ok: false, action: input.action, code: 'UNSUPPORTED_SCENE', error: scope.error }
      }
      const { scene, targetId } = scope
      const country = normalizeCountry(ctx.config.steam_country, DEFAULT_CONFIG.steam_country)

      if (input.action === 'list') {
        const subs = await listSteamSubsForTarget(ctx.db, scene, targetId)
        const cacheMap = await getSteamGamesCacheBatch(
          ctx.db,
          subs.map((s) => `${s.country}:${s.appid}`),
        )
        return {
          ok: true,
          action: 'list',
          subscriptions: subs.map((s) => {
            const g = cacheMap.get(`${s.country}:${s.appid}`)
            return {
              ...s,
              priceCents: g?.priceCents ?? null,
              discountPct: g?.discountPct ?? 0,
              currency: g?.currency ?? null,
            }
          }),
        }
      }

      if (input.action === 'remove') {
        const query = String(input.query ?? '').trim()
        if (!query) {
          return { ok: false, action: 'remove', code: 'INVALID_ARGUMENT', error: '退订时请提供 AppID 或游戏名' }
        }
        const appid = parseAppId(query)
        if (appid !== null) {
          const removed = await deleteSteamSub(ctx.db, makeSteamSubKey(scene, targetId, appid))
          if (!removed) {
            return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `当前会话未订阅 AppID ${appid}` }
          }
          return { ok: true, action: 'remove', removed: true }
        }
        const subs = await listSteamSubsForTarget(ctx.db, scene, targetId)
        const lower = query.toLowerCase()
        const exact = subs.find((s) => s.gameName.toLowerCase() === lower)
        const matched = exact ? [exact] : subs.filter((s) => s.gameName.toLowerCase().includes(lower))
        if (matched.length === 0) {
          return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `未找到名称包含「${query}」的订阅` }
        }
        if (matched.length > 1) {
          const hints = matched.map((m) => `${m.gameName}(${m.appid})`).join('、')
          return {
            ok: false,
            action: 'remove',
            code: 'AMBIGUOUS',
            error: `匹配到多个订阅，请改用具体 AppID 退订：${hints}`,
          }
        }
        const targetSub = matched[0]!
        await deleteSteamSub(ctx.db, targetSub.subKey)
        return { ok: true, action: 'remove', removed: true, subscription: targetSub }
      }

      // action === 'add'
      const cleanIdem = idempotencyKey?.trim() || null
      if (cleanIdem) {
        const existingByIdem = await getSteamSubByIdempotencyKey(ctx.db, cleanIdem)
        if (existingByIdem && existingByIdem.scene === scene && existingByIdem.targetId === targetId) {
          return {
            ok: true,
            action: 'add',
            created: false,
            deduplicated: true,
            subscription: existingByIdem,
          }
        }
      }

      const query = String(input.query ?? '').trim()
      if (!query) {
        return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '订阅时请提供游戏名称或 Steam AppID' }
      }

      let mode: SteamSubMode = input.mode ?? (input.targetPrice !== undefined ? 'target_price' : 'any_sale')
      let targetCents: number | null = null
      if (input.targetPrice !== undefined) {
        if (typeof input.targetPrice !== 'number' || !Number.isFinite(input.targetPrice) || input.targetPrice <= 0) {
          return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '目标价格必须是大于 0 的数字' }
        }
        mode = 'target_price'
        targetCents = Math.round(input.targetPrice * 100)
      } else if (mode === 'target_price') {
        return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: 'mode 为 target_price 时必须提供 targetPrice' }
      }

      let appid = parseAppId(query)
      let knownName: string | undefined
      if (appid === null) {
        const search = await searchSteamStore(query, country, timeoutMs(), signal)
        if (search.error) {
          return { ok: false, action: 'add', code: 'UPSTREAM_ERROR', error: search.error }
        }
        const best =
          search.hits.find((h) => h.name.toLowerCase() === query.toLowerCase()) ?? search.hits[0]
        if (!best) {
          return { ok: false, action: 'add', code: 'NOT_FOUND', error: `未找到与「${query}」相关的 Steam 游戏` }
        }
        appid = best.appid
        knownName = best.name
      }

      const cardRes = await fetchSteamPriceCard(ctx, appid, { country, knownName, signal })
      if (!cardRes.card) {
        return { ok: false, action: 'add', code: 'NOT_FOUND', error: cardRes.error ?? `未找到 AppID ${appid}` }
      }
      if (cardRes.card.isFree) {
        return {
          ok: false,
          action: 'add',
          code: 'FREE_GAME',
          error: `《${cardRes.card.name}》是免费游戏，无需订阅降价提醒`,
        }
      }

      const subKey = makeSteamSubKey(scene, targetId, appid)
      const existing = await getSteamSubByKey(ctx.db, subKey)
      if (!existing) {
        const currentCount = await countSteamSubsForTarget(ctx.db, scene, targetId)
        if (currentCount >= maxSubs()) {
          return {
            ok: false,
            action: 'add',
            code: 'LIMIT_EXCEEDED',
            error: `当前会话 Steam 订阅已达上限（${maxSubs()} 个），请先退订部分游戏`,
          }
        }
      }

      try {
        const subscription = await upsertSteamSub(ctx.db, {
          scene,
          targetId,
          appid,
          country,
          gameName: cardRes.card.name,
          mode,
          targetCents,
          createdBy: actor.userId,
          idempotencyKey: cleanIdem,
        })
        return {
          ok: true,
          action: 'add',
          created: !existing,
          deduplicated: false,
          subscription,
        }
      } catch (err) {
        if (cleanIdem) {
          const raced = await getSteamSubByIdempotencyKey(ctx.db, cleanIdem)
          if (raced && raced.scene === scene && raced.targetId === targetId) {
            return { ok: true, action: 'add', created: false, deduplicated: true, subscription: raced }
          }
        }
        return {
          ok: false,
          action: 'add',
          code: 'STORE_ERROR',
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },

    async queryServerStatus(input, actor, signal) {
      const target = String(input.target ?? '').trim()
      if (!target) {
        return { ok: false, code: 'INVALID_ARGUMENT', error: '请提供服务器别名或公网地址' }
      }

      // 先尝试按当前会话已订阅的别名匹配
      if (!input.type && isValidChatScene(actor.scene) && actor.targetId) {
        const sub = await getServerSubByAlias(ctx.db, actor.scene, actor.targetId, target)
        if (sub) {
          const probed = await probeGameServer(ctx, sub.serverType, sub.address, signal)
          if (!probed.ok) return { ok: false, alias: sub.alias, code: 'INVALID_ADDRESS', error: probed.error }
          return { ok: true, alias: sub.alias, result: probed.result }
        }
      }

      const serverType = input.type ?? inferDefaultServerType(target)
      const probed = await probeGameServer(ctx, serverType, target, signal)
      if (!probed.ok) {
        return { ok: false, code: 'SSRF_OR_INVALID_ADDRESS', error: probed.error }
      }
      return { ok: true, result: probed.result }
    },

    async manageServerSubscription(input, actor, idempotencyKey, signal) {
      const scope = assertActorScene(actor)
      if (!scope.ok) {
        return { ok: false, action: input.action, code: 'UNSUPPORTED_SCENE', error: scope.error }
      }
      const { scene, targetId } = scope

      if (input.action === 'list') {
        const subs = await listServerSubsForTarget(ctx.db, scene, targetId)
        const stateMap = await getServerStatesBatch(
          ctx.db,
          subs.map((s) => s.probeKey),
        )
        return {
          ok: true,
          action: 'list',
          subscriptions: subs.map((s) => {
            const st = stateMap.get(s.probeKey)
            return {
              ...s,
              online: st ? st.online : null,
              playersOnline: st?.playersOnline ?? null,
              playersMax: st?.playersMax ?? null,
            }
          }),
        }
      }

      if (input.action === 'remove') {
        const alias = String(input.alias ?? '').trim()
        if (!alias) {
          return { ok: false, action: 'remove', code: 'INVALID_ARGUMENT', error: '退订时请提供服务器别名' }
        }
        const removed = await deleteServerSub(ctx.db, scene, targetId, alias)
        if (!removed) {
          return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `当前会话未找到名为「${alias}」的游戏服订阅` }
        }
        return { ok: true, action: 'remove', removed: true }
      }

      // action === 'add'
      const cleanIdem = idempotencyKey?.trim() || null
      if (cleanIdem) {
        const existingByIdem = await getServerSubByIdempotencyKey(ctx.db, cleanIdem)
        if (existingByIdem && existingByIdem.scene === scene && existingByIdem.targetId === targetId) {
          return {
            ok: true,
            action: 'add',
            created: false,
            deduplicated: true,
            subscription: existingByIdem,
          }
        }
      }

      const alias = String(input.alias ?? '').trim()
      const rawAddress = String(input.address ?? '').trim()
      if (!alias || alias.length > 32 || /[\r\n\t]/.test(alias)) {
        return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '服务器别名需为 1–32 个有效字符' }
      }
      if (!rawAddress) {
        return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '订阅游戏服时必须提供公网服务器地址' }
      }

      const serverType = input.type ?? inferDefaultServerType(rawAddress)
      const addrCheck = validateServerAddress(serverType, rawAddress)
      if (!addrCheck.ok) {
        return { ok: false, action: 'add', code: 'SSRF_OR_INVALID_ADDRESS', error: addrCheck.reason }
      }
      const eventsRes = normalizeEvents(input.events)
      if (!eventsRes.ok) {
        return {
          ok: false,
          action: 'add',
          code: 'INVALID_ARGUMENT',
          error: `不支持的事件类型：${eventsRes.invalid.join('、')}（可选 status、join、empty）`,
        }
      }

      const existing = await getServerSubByAlias(ctx.db, scene, targetId, alias)
      if (!existing) {
        const count = await countServerSubsForTarget(ctx.db, scene, targetId)
        if (count >= maxSubs()) {
          return {
            ok: false,
            action: 'add',
            code: 'LIMIT_EXCEEDED',
            error: `当前会话游戏服订阅已达上限（${maxSubs()} 个），请先退订部分服务器`,
          }
        }
      }

      // 执行一次即时探测建立初始状态基线
      const now = Date.now()
      const probeRes = await probeGameServer(ctx, serverType, addrCheck.normalized, signal)
      if (!probeRes.ok) {
        return { ok: false, action: 'add', code: 'SSRF_OR_INVALID_ADDRESS', error: probeRes.error }
      }
      const initial = probeRes.result
      const probeKey = makeProbeKey(serverType, addrCheck.normalized)

      await upsertServerStates(ctx.db, [
        {
          probeKey,
          serverType,
          address: addrCheck.normalized,
          online: initial.online,
          failStreak: initial.online ? 0 : 2,
          playersOnline: initial.online ? initial.playersOnline : 0,
          playersMax: initial.playersMax,
          version: initial.version,
          motd: initial.motd,
          samplePlayers: initial.samplePlayers,
          lastCheckedAt: now,
        },
      ])

      try {
        const subscription = await upsertServerSub(ctx.db, {
          scene,
          targetId,
          alias,
          serverType,
          address: addrCheck.normalized,
          events: eventsRes.events,
          lastAnnouncedOnline: initial.online,
          lastAnnouncedOccupied: initial.online && initial.playersOnline !== null ? initial.playersOnline > 0 : initial.online ? null : false,
          createdBy: actor.userId,
          idempotencyKey: cleanIdem,
          now,
        })
        return {
          ok: true,
          action: 'add',
          created: !existing,
          deduplicated: false,
          subscription,
          initialStatus: initial,
        }
      } catch (err) {
        if (cleanIdem) {
          const raced = await getServerSubByIdempotencyKey(ctx.db, cleanIdem)
          if (raced && raced.scene === scene && raced.targetId === targetId) {
            return { ok: true, action: 'add', created: false, deduplicated: true, subscription: raced }
          }
        }
        return {
          ok: false,
          action: 'add',
          code: 'STORE_ERROR',
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}
