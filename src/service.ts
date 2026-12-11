import type { PluginContext, PluginDB, ToolActor } from '@qqbot/sdk'
import { computeNextServerState, probeGameServer, validateServerAddress } from './server.js'
import { fetchSteamPriceCard, searchSteamStore } from './steam.js'
import {
  countServerSubsForTarget,
  countSteamSubsForTarget,
  deleteServerSub,
  deleteSteamSub,
  getServerStatesBatch,
  getServerSubByAlias,
  getSteamGamesCacheBatch,
  getSteamSubByKey,
  listServerSubsForTarget,
  listSteamSubsForTarget,
  loadIdempotencyRecord,
  saveIdempotencyRecord,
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
  throwIfAborted,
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
  country?: SteamCountry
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
  subscriptions?: Array<ServerSubscription & { online: boolean | null; playersOnline: number | null; playersMax: number | null }>
  error?: string
  code?: string
}

type ActorScope = Pick<ToolActor, 'scene' | 'targetId' | 'userId'>

export interface GameWatchService {
  querySteamPrice(
    input: { query: string; country?: SteamCountry },
    signal?: AbortSignal,
    options?: { resolveTopCandidate?: boolean },
  ): Promise<SteamPriceQueryOutput>
  manageSteamSubscription(
    input: { action: 'add' | 'remove' | 'list'; query?: string; country?: SteamCountry; mode?: SteamSubMode; targetPrice?: number },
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
    input: { action: 'add' | 'remove' | 'list'; alias?: string; address?: string; type?: ServerType; events?: ServerEventFlag[] },
    actor: ActorScope,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<ServerSubscribeOutput>
}

export function parseAppId(raw: string): number | null {
  const clean = raw.trim()
  if (!/^\d{1,10}$/.test(clean)) return null
  const n = Number(clean)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function inferDefaultServerType(address: string): ServerType {
  return /^https?:\/\//i.test(address.trim()) ? 'http' : 'mc_java'
}

function classifySteamError(error?: string): string {
  return error && (error.includes('HTTP') || error.includes('超时')) ? 'UPSTREAM_ERROR' : 'NOT_FOUND'
}

function assertActorScene(
  actor: Pick<ActorScope, 'scene' | 'targetId'>,
): { ok: true; scene: ChatScene; targetId: string } | { ok: false; error: string } {
  if (!isValidChatScene(actor.scene) || !actor.targetId.trim()) {
    return { ok: false, error: '当前会话不支持持久化订阅（缺少有效会话标识）' }
  }
  return { ok: true, scene: actor.scene, targetId: actor.targetId.trim() }
}

/** 统一的跨群隔离幂等包装：覆盖 add 与 remove，永不被后续更新覆盖 */
async function withScopedIdempotency<T extends { ok: boolean; deduplicated?: boolean; created?: boolean }>(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
  domain: 'steam' | 'server',
  action: 'add' | 'remove',
  rawKey: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const scopedKey = rawKey?.trim() ? `${domain}:${action}:${rawKey.trim()}` : null
  if (scopedKey) {
    const hit = await loadIdempotencyRecord<T>(db, scene, targetId, scopedKey)
    if (hit && hit.action === action) {
      return { ...hit.result, deduplicated: true, ...(action === 'add' ? { created: false } : {}) }
    }
  }
  const result = await fn()
  if (scopedKey && result.ok) {
    await saveIdempotencyRecord(db, { scene, targetId, idemKey: scopedKey, action, result })
  }
  return result
}

export function createGameWatchService(ctx: PluginContext<Config>): GameWatchService {
  const timeoutMs = () => clampInt(ctx.config.request_timeout_ms, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const maxSubs = () => clampInt(ctx.config.max_subs_per_target, DEFAULT_CONFIG.max_subs_per_target, 1, 100)

  async function listSteamSubs(scene: ChatScene, targetId: string): Promise<SteamSubscribeOutput> {
    const subs = await listSteamSubsForTarget(ctx.db, scene, targetId)
    const cacheMap = await getSteamGamesCacheBatch(ctx.db, subs.map((s) => `${s.country}:${s.appid}`))
    return {
      ok: true,
      action: 'list',
      subscriptions: subs.map((s) => {
        const g = cacheMap.get(`${s.country}:${s.appid}`)
        return { ...s, priceCents: g?.priceCents ?? null, discountPct: g?.discountPct ?? 0, currency: g?.currency ?? null }
      }),
    }
  }

  async function removeSteamSub(scene: ChatScene, targetId: string, rawQuery: string, signal?: AbortSignal): Promise<SteamSubscribeOutput> {
    const query = rawQuery.trim()
    if (!query) return { ok: false, action: 'remove', code: 'INVALID_ARGUMENT', error: '退订时请提供 AppID 或游戏名' }

    const appid = parseAppId(query)
    if (appid !== null) {
      const existing = await getSteamSubByKey(ctx.db, makeSteamSubKey(scene, targetId, appid))
      if (!existing) return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `当前会话未订阅 AppID ${appid}` }
      throwIfAborted(signal)
      await deleteSteamSub(ctx.db, existing.subKey)
      return { ok: true, action: 'remove', removed: true, deduplicated: false, subscription: existing }
    }

    const subs = await listSteamSubsForTarget(ctx.db, scene, targetId)
    const lower = query.toLowerCase()
    const exact = subs.find((s) => s.gameName.toLowerCase() === lower)
    const matched = exact ? [exact] : subs.filter((s) => s.gameName.toLowerCase().includes(lower))
    if (matched.length === 0) return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `未找到名称包含「${query}」的订阅` }
    if (matched.length > 1) {
      return { ok: false, action: 'remove', code: 'AMBIGUOUS', error: `匹配到多个订阅，请改用具体 AppID 退订：${matched.map((m) => `${m.gameName}(${m.appid})`).join('、')}` }
    }
    throwIfAborted(signal)
    await deleteSteamSub(ctx.db, matched[0]!.subKey)
    return { ok: true, action: 'remove', removed: true, deduplicated: false, subscription: matched[0]! }
  }

  async function addSteamSub(
    scene: ChatScene,
    targetId: string,
    userId: string,
    input: { query?: string; country?: SteamCountry; mode?: SteamSubMode; targetPrice?: number },
    signal?: AbortSignal,
  ): Promise<SteamSubscribeOutput> {
    const query = String(input.query ?? '').trim()
    if (!query) return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '订阅时请提供游戏名称或 Steam AppID' }

    const country = normalizeCountry(input.country ?? ctx.config.steam_country, DEFAULT_CONFIG.steam_country)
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
      if (search.error) return { ok: false, action: 'add', code: 'UPSTREAM_ERROR', error: search.error }
      const best = search.hits.find((h) => h.name.toLowerCase() === query.toLowerCase()) ?? search.hits[0]
      if (!best) return { ok: false, action: 'add', code: 'NOT_FOUND', error: `未找到与「${query}」相关的 Steam 游戏` }
      appid = best.appid
      knownName = best.name
    }

    const cardRes = await fetchSteamPriceCard(ctx, appid, { country, knownName, signal })
    if (!cardRes.card) {
      return { ok: false, action: 'add', code: classifySteamError(cardRes.error), error: cardRes.error ?? `未找到 AppID ${appid}` }
    }
    if (cardRes.card.isFree) {
      return { ok: false, action: 'add', code: 'FREE_GAME', error: `《${cardRes.card.name}》是免费游戏，无需订阅降价提醒` }
    }

    throwIfAborted(signal)
    const existing = await getSteamSubByKey(ctx.db, makeSteamSubKey(scene, targetId, appid))
    if (!existing && (await countSteamSubsForTarget(ctx.db, scene, targetId)) >= maxSubs()) {
      return { ok: false, action: 'add', code: 'LIMIT_EXCEEDED', error: `当前会话 Steam 订阅已达上限（${maxSubs()} 个），请先退订部分游戏` }
    }

    throwIfAborted(signal)
    const subscription = await upsertSteamSub(ctx.db, {
      scene,
      targetId,
      appid,
      country,
      gameName: cardRes.card.name,
      mode,
      targetCents,
      createdBy: userId,
    })
    return { ok: true, action: 'add', created: !existing, deduplicated: false, subscription }
  }

  async function listServerSubs(scene: ChatScene, targetId: string): Promise<ServerSubscribeOutput> {
    const subs = await listServerSubsForTarget(ctx.db, scene, targetId)
    const stateMap = await getServerStatesBatch(ctx.db, subs.map((s) => s.probeKey))
    return {
      ok: true,
      action: 'list',
      subscriptions: subs.map((s) => {
        const st = stateMap.get(s.probeKey)
        return { ...s, online: st ? st.online : null, playersOnline: st?.playersOnline ?? null, playersMax: st?.playersMax ?? null }
      }),
    }
  }

  async function removeServerSub(scene: ChatScene, targetId: string, rawAlias: string, signal?: AbortSignal): Promise<ServerSubscribeOutput> {
    const alias = rawAlias.trim()
    if (!alias) return { ok: false, action: 'remove', code: 'INVALID_ARGUMENT', error: '退订时请提供服务器别名' }
    const existing = await getServerSubByAlias(ctx.db, scene, targetId, alias)
    if (!existing) return { ok: false, action: 'remove', code: 'NOT_FOUND', error: `当前会话未找到名为「${alias}」的游戏服订阅` }
    throwIfAborted(signal)
    await deleteServerSub(ctx.db, scene, targetId, alias)
    return { ok: true, action: 'remove', removed: true, deduplicated: false, subscription: existing }
  }

  async function addServerSub(
    scene: ChatScene,
    targetId: string,
    userId: string,
    input: { alias?: string; address?: string; type?: ServerType; events?: ServerEventFlag[] },
    signal?: AbortSignal,
  ): Promise<ServerSubscribeOutput> {
    const alias = String(input.alias ?? '').trim()
    const rawAddress = String(input.address ?? '').trim()
    if (!alias || alias.length > 32 || /\s/.test(alias)) {
      return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '服务器别名需为 1–32 个非空白字符（不能包含空格或换行）' }
    }
    if (!rawAddress) return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: '订阅游戏服时必须提供公网服务器地址' }

    const serverType = input.type ?? inferDefaultServerType(rawAddress)
    const addrCheck = validateServerAddress(serverType, rawAddress)
    if (!addrCheck.ok) return { ok: false, action: 'add', code: 'SSRF_OR_INVALID_ADDRESS', error: addrCheck.reason }

    const eventsRes = normalizeEvents(input.events)
    if (!eventsRes.ok) {
      return { ok: false, action: 'add', code: 'INVALID_ARGUMENT', error: `不支持的事件类型：${eventsRes.invalid.join('、')}（可选 status、join、empty）` }
    }

    const existing = await getServerSubByAlias(ctx.db, scene, targetId, alias)
    if (!existing && (await countServerSubsForTarget(ctx.db, scene, targetId)) >= maxSubs()) {
      return { ok: false, action: 'add', code: 'LIMIT_EXCEEDED', error: `当前会话游戏服订阅已达上限（${maxSubs()} 个），请先退订部分服务器` }
    }

    const probeKey = makeProbeKey(serverType, addrCheck.normalized)
    const existingState = (await getServerStatesBatch(ctx.db, [probeKey])).get(probeKey)

    const probeRes = await probeGameServer(ctx, serverType, addrCheck.normalized, { signal })
    throwIfAborted(signal)
    if (!probeRes.ok) return { ok: false, action: 'add', code: probeRes.code, error: probeRes.error }

    const now = Date.now()
    const nextState = computeNextServerState(existingState, probeRes.result, now)
    throwIfAborted(signal)
    await upsertServerStates(ctx.db, [nextState])

    const initOccupied = nextState.online ? (nextState.playersOnline !== null ? nextState.playersOnline > 0 : null) : false
    const subscription = await upsertServerSub(ctx.db, {
      scene,
      targetId,
      alias,
      serverType,
      address: addrCheck.normalized,
      events: eventsRes.events,
      lastAnnouncedOnline: nextState.online,
      lastAnnouncedOccupied: initOccupied,
      createdBy: userId,
      now,
    })
    return { ok: true, action: 'add', created: !existing, deduplicated: false, subscription, initialStatus: probeRes.result }
  }

  return {
    async querySteamPrice(input, signal, options = {}) {
      throwIfAborted(signal)
      const query = String(input.query ?? '').trim()
      if (!query) return { ok: false, mode: 'not_found', code: 'INVALID_ARGUMENT', error: '请提供游戏名称或 Steam AppID' }
      const country = normalizeCountry(input.country ?? ctx.config.steam_country, DEFAULT_CONFIG.steam_country)

      const directAppId = parseAppId(query)
      if (directAppId !== null) {
        const res = await fetchSteamPriceCard(ctx, directAppId, { country, signal })
        if (!res.card) return { ok: false, mode: 'not_found', code: classifySteamError(res.error), error: res.error ?? '未找到对应 Steam 游戏' }
        return { ok: true, mode: 'single', country, card: res.card }
      }

      const search = await searchSteamStore(query, country, timeoutMs(), signal)
      if (search.error) return { ok: false, mode: 'not_found', code: 'UPSTREAM_ERROR', error: search.error }
      if (search.hits.length === 0) return { ok: false, mode: 'not_found', code: 'NOT_FOUND', error: `未找到与「${query}」相关的 Steam 游戏` }

      if (search.hits.length === 1) {
        const only = search.hits[0]!
        const res = await fetchSteamPriceCard(ctx, only.appid, { country, knownName: only.name, signal })
        if (res.card) return { ok: true, mode: 'single', country, card: res.card }
        return { ok: false, mode: 'not_found', code: classifySteamError(res.error), error: res.error ?? '获取 Steam 游戏详情失败' }
      }

      const top5 = search.hits.slice(0, 5)
      if (options.resolveTopCandidate === false) {
        return { ok: true, mode: 'candidates', country, candidates: top5 }
      }

      const exact = top5.find((h) => h.name.toLowerCase() === query.toLowerCase())
      const primary = exact ?? top5[0]!
      const primaryCardRes = await fetchSteamPriceCard(ctx, primary.appid, { country, knownName: primary.name, signal })
      return {
        ok: true,
        mode: exact ? 'single' : 'candidates',
        country,
        ...(primaryCardRes.card ? { card: primaryCardRes.card } : {}),
        candidates: top5,
      }
    },

    async manageSteamSubscription(input, actor, idempotencyKey, signal) {
      throwIfAborted(signal)
      const scope = assertActorScene(actor)
      if (!scope.ok) return { ok: false, action: input.action, code: 'UNSUPPORTED_SCENE', error: scope.error }
      if (input.action === 'list') return listSteamSubs(scope.scene, scope.targetId)
      return withScopedIdempotency(ctx.db, scope.scene, scope.targetId, 'steam', input.action, idempotencyKey, () =>
        input.action === 'remove'
          ? removeSteamSub(scope.scene, scope.targetId, String(input.query ?? ''), signal)
          : addSteamSub(scope.scene, scope.targetId, actor.userId, input, signal),
      )
    },

    async queryServerStatus(input, actor, signal) {
      throwIfAborted(signal)
      const target = String(input.target ?? '').trim()
      if (!target) return { ok: false, code: 'INVALID_ARGUMENT', error: '请提供服务器别名或公网地址' }

      if (!input.type && isValidChatScene(actor.scene) && actor.targetId) {
        const sub = await getServerSubByAlias(ctx.db, actor.scene, actor.targetId, target)
        if (sub) {
          const probed = await probeGameServer(ctx, sub.serverType, sub.address, { signal })
          return probed.ok ? { ok: true, alias: sub.alias, result: probed.result } : { ok: false, alias: sub.alias, code: probed.code, error: probed.error }
        }
      }

      const probed = await probeGameServer(ctx, input.type ?? inferDefaultServerType(target), target, { signal })
      return probed.ok ? { ok: true, result: probed.result } : { ok: false, code: probed.code, error: probed.error }
    },

    async manageServerSubscription(input, actor, idempotencyKey, signal) {
      throwIfAborted(signal)
      const scope = assertActorScene(actor)
      if (!scope.ok) return { ok: false, action: input.action, code: 'UNSUPPORTED_SCENE', error: scope.error }
      if (input.action === 'list') return listServerSubs(scope.scene, scope.targetId)
      return withScopedIdempotency(ctx.db, scope.scene, scope.targetId, 'server', input.action, idempotencyKey, () =>
        input.action === 'remove'
          ? removeServerSub(scope.scene, scope.targetId, String(input.alias ?? ''), signal)
          : addServerSub(scope.scene, scope.targetId, actor.userId, input, signal),
      )
    },
  }
}
