import type { DBStatement, PluginDB } from '@qqbot/sdk'
import {
  IDEM_TTL_MS,
  makeProbeKey,
  makeServerSubKey,
  makeSteamCacheKey,
  makeSteamSubKey,
  normalizeCountry,
  parseEventsMask,
  type ChatScene,
  type ServerEventFlag,
  type ServerStateRecord,
  type ServerSubscription,
  type ServerType,
  type SteamCountry,
  type SteamGameRecord,
  type SteamSearchSession,
  type SteamSubMode,
  type SteamSubscription,
} from './types.js'

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS {steam_games} (
  cache_key TEXT PRIMARY KEY,
  appid INTEGER NOT NULL,
  country TEXT NOT NULL,
  name TEXT NOT NULL,
  itad_id TEXT,
  price_cents INTEGER,
  original_cents INTEGER,
  discount_pct INTEGER NOT NULL,
  currency TEXT NOT NULL,
  hist_low_cents INTEGER,
  hist_low_at INTEGER,
  seen_low_cents INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS {steam_subs} (
  sub_key TEXT PRIMARY KEY,
  scene TEXT NOT NULL,
  target_id TEXT NOT NULL,
  appid INTEGER NOT NULL,
  country TEXT NOT NULL,
  game_name TEXT NOT NULL,
  mode TEXT NOT NULL,
  target_cents INTEGER,
  last_notified_cents INTEGER,
  last_notified_at INTEGER,
  fail_count INTEGER NOT NULL,
  paused INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS {steam_subs_target} ON {steam_subs}(scene, target_id);

CREATE TABLE IF NOT EXISTS {server_states} (
  probe_key TEXT PRIMARY KEY,
  server_type TEXT NOT NULL,
  address TEXT NOT NULL,
  online INTEGER NOT NULL,
  fail_streak INTEGER NOT NULL,
  players_online INTEGER,
  players_max INTEGER,
  version TEXT,
  motd TEXT,
  sample_players_json TEXT,
  last_checked_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS {server_subs} (
  sub_key TEXT PRIMARY KEY,
  scene TEXT NOT NULL,
  target_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  server_type TEXT NOT NULL,
  address TEXT NOT NULL,
  probe_key TEXT NOT NULL,
  events_mask TEXT NOT NULL,
  last_announced_online INTEGER,
  last_announced_occupied INTEGER,
  fail_count INTEGER NOT NULL,
  paused INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS {server_subs_target} ON {server_subs}(scene, target_id);

CREATE TABLE IF NOT EXISTS {idem_keys} (
  scene TEXT NOT NULL,
  target_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  action TEXT NOT NULL,
  result_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scene, target_id, idem_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS {search_sessions} (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS {meta} (
  key TEXT PRIMARY KEY,
  val TEXT NOT NULL
) WITHOUT ROWID;
`

export async function initStore(db: PluginDB): Promise<void> {
  await db.exec(SCHEMA_SQL)
}

// ---------- Meta ----------

export type MetaKey = 'last_steam_poll_at' | 'last_server_poll_at' | 'last_cleanup_at'

export async function getMetaNumbers(db: PluginDB, keys: readonly MetaKey[]): Promise<Record<string, number>> {
  if (keys.length === 0) return {}
  const placeholders = keys.map(() => '?').join(', ')
  const rows = await db.all<{ key: string; val: string }>(
    `SELECT key, val FROM {meta} WHERE key IN (${placeholders})`,
    ...keys,
  )
  const out: Record<string, number> = {}
  for (const row of rows) {
    const n = Number(row.val)
    if (Number.isFinite(n)) out[row.key] = n
  }
  return out
}

export async function setMetaNumbers(db: PluginDB, entries: ReadonlyArray<readonly [MetaKey, number]>): Promise<void> {
  if (entries.length === 0) return
  const tuples = entries.map(() => '(?, ?)').join(', ')
  const params: unknown[] = []
  for (const [k, v] of entries) {
    params.push(k, String(v))
  }
  await db.run(
    `INSERT INTO {meta} (key, val) VALUES ${tuples} ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
    ...params,
  )
}

// ---------- Scoped Idempotency Keys (add & remove, cross-tenant isolated) ----------

export async function loadIdempotencyRecord<T>(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
  idemKey: string,
  now = Date.now(),
): Promise<{ action: string; result: T } | null> {
  if (!idemKey) return null
  const row = await db.first<{ action: string; result_json: string; expires_at: number }>(
    'SELECT action, result_json, expires_at FROM {idem_keys} WHERE scene = ? AND target_id = ? AND idem_key = ?',
    scene,
    targetId,
    idemKey,
  )
  if (!row || row.expires_at <= now) return null
  try {
    return { action: row.action, result: JSON.parse(row.result_json) as T }
  } catch {
    return null
  }
}

export async function saveIdempotencyRecord(
  db: PluginDB,
  params: {
    scene: ChatScene
    targetId: string
    idemKey: string
    action: string
    result: unknown
    ttlMs?: number
    now?: number
  },
): Promise<void> {
  const now = params.now ?? Date.now()
  const expiresAt = now + Math.max(60_000, params.ttlMs ?? IDEM_TTL_MS)
  await db.run(
    `INSERT INTO {idem_keys} (scene, target_id, idem_key, action, result_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(scene, target_id, idem_key) DO UPDATE SET
       action = excluded.action,
       result_json = excluded.result_json,
       expires_at = excluded.expires_at`,
    params.scene,
    params.targetId,
    params.idemKey,
    params.action,
    JSON.stringify(params.result),
    expiresAt,
  )
}

export async function purgeExpiredIdemKeys(db: PluginDB, now = Date.now()): Promise<number> {
  const res = await db.run('DELETE FROM {idem_keys} WHERE expires_at <= ?', now)
  return res.changes
}

// ---------- Search Sessions ----------

export async function saveSearchSession(
  db: PluginDB,
  session: SteamSearchSession,
  ttlMs: number,
  now = Date.now(),
): Promise<void> {
  const expiresAt = now + Math.max(60_000, ttlMs)
  await db.run(
    'INSERT INTO {search_sessions} (id, payload, expires_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at',
    session.id,
    JSON.stringify(session),
    expiresAt,
  )
}

export async function loadSearchSession(
  db: PluginDB,
  id: string,
  now = Date.now(),
): Promise<SteamSearchSession | null> {
  if (!id || !/^[a-z0-9]{4,24}$/.test(id)) return null
  const row = await db.first<{ payload: string; expires_at: number }>(
    'SELECT payload, expires_at FROM {search_sessions} WHERE id = ?',
    id,
  )
  if (!row || row.expires_at <= now) return null
  try {
    return JSON.parse(row.payload) as SteamSearchSession
  } catch {
    return null
  }
}

export async function purgeExpiredSessions(db: PluginDB, now = Date.now()): Promise<number> {
  const res = await db.run('DELETE FROM {search_sessions} WHERE expires_at <= ?', now)
  return res.changes
}

// ---------- Steam Games Cache ----------

interface SteamGameRow {
  cache_key: string
  appid: number
  country: string
  name: string
  itad_id: string | null
  price_cents: number | null
  original_cents: number | null
  discount_pct: number
  currency: string
  hist_low_cents: number | null
  hist_low_at: number | null
  seen_low_cents: number | null
  updated_at: number
}

function mapSteamGameRow(row: SteamGameRow): SteamGameRecord {
  return {
    cacheKey: row.cache_key,
    appid: row.appid,
    country: normalizeCountry(row.country),
    name: row.name,
    itadId: row.itad_id,
    priceCents: row.price_cents,
    originalCents: row.original_cents,
    discountPct: row.discount_pct,
    currency: row.currency,
    histLowCents: row.hist_low_cents,
    histLowAt: row.hist_low_at,
    seenLowCents: row.seen_low_cents,
    updatedAt: row.updated_at,
  }
}

export async function getSteamGameCache(
  db: PluginDB,
  country: SteamCountry,
  appid: number,
): Promise<SteamGameRecord | null> {
  const row = await db.first<SteamGameRow>(
    'SELECT * FROM {steam_games} WHERE cache_key = ?',
    makeSteamCacheKey(country, appid),
  )
  return row ? mapSteamGameRow(row) : null
}

export async function getSteamGamesCacheBatch(
  db: PluginDB,
  cacheKeys: readonly string[],
): Promise<Map<string, SteamGameRecord>> {
  const map = new Map<string, SteamGameRecord>()
  if (cacheKeys.length === 0) return map
  for (let i = 0; i < cacheKeys.length; i += 80) {
    const chunk = cacheKeys.slice(i, i + 80)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await db.all<SteamGameRow>(
      `SELECT * FROM {steam_games} WHERE cache_key IN (${placeholders})`,
      ...chunk,
    )
    for (const row of rows) {
      map.set(row.cache_key, mapSteamGameRow(row))
    }
  }
  return map
}

export async function upsertSteamGames(db: PluginDB, games: readonly SteamGameRecord[]): Promise<number> {
  if (games.length === 0) return 0
  let statementsExecuted = 0
  // 13 列/行，7 行 = 91 绑定参数（安全低于 D1 100 绑定限制）
  for (let i = 0; i < games.length; i += 7) {
    const chunk = games.slice(i, i + 7)
    const tuples = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
    const params: unknown[] = []
    for (const g of chunk) {
      params.push(
        g.cacheKey,
        g.appid,
        g.country,
        g.name,
        g.itadId,
        g.priceCents,
        g.originalCents,
        g.discountPct,
        g.currency,
        g.histLowCents,
        g.histLowAt,
        g.seenLowCents,
        g.updatedAt,
      )
    }
    await db.run(
      `INSERT INTO {steam_games} (cache_key, appid, country, name, itad_id, price_cents, original_cents, discount_pct, currency, hist_low_cents, hist_low_at, seen_low_cents, updated_at)
       VALUES ${tuples}
       ON CONFLICT(cache_key) DO UPDATE SET
         name = excluded.name,
         itad_id = COALESCE(excluded.itad_id, itad_id),
         price_cents = excluded.price_cents,
         original_cents = excluded.original_cents,
         discount_pct = excluded.discount_pct,
         currency = excluded.currency,
         hist_low_cents = COALESCE(excluded.hist_low_cents, hist_low_cents),
         hist_low_at = COALESCE(excluded.hist_low_at, hist_low_at),
         seen_low_cents = CASE
           WHEN excluded.seen_low_cents IS NULL THEN seen_low_cents
           WHEN seen_low_cents IS NULL THEN excluded.seen_low_cents
           WHEN excluded.seen_low_cents < seen_low_cents THEN excluded.seen_low_cents
           ELSE seen_low_cents
         END,
         updated_at = excluded.updated_at`,
      ...params,
    )
    statementsExecuted += 1
  }
  return statementsExecuted
}

// ---------- Steam Subscriptions ----------

interface SteamSubRow {
  sub_key: string
  scene: ChatScene
  target_id: string
  appid: number
  country: string
  game_name: string
  mode: SteamSubMode
  target_cents: number | null
  last_notified_cents: number | null
  last_notified_at: number | null
  fail_count: number
  paused: number
  created_by: string
  idempotency_key: string | null
  created_at: number
}

function mapSteamSubRow(row: SteamSubRow): SteamSubscription {
  return {
    subKey: row.sub_key,
    scene: row.scene,
    targetId: row.target_id,
    appid: row.appid,
    country: normalizeCountry(row.country),
    gameName: row.game_name,
    mode: row.mode,
    targetCents: row.target_cents,
    lastNotifiedCents: row.last_notified_cents,
    lastNotifiedAt: row.last_notified_at,
    failCount: row.fail_count,
    paused: row.paused !== 0,
    createdBy: row.created_by,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
  }
}

export async function getSteamSubByKey(db: PluginDB, subKey: string): Promise<SteamSubscription | null> {
  const row = await db.first<SteamSubRow>('SELECT * FROM {steam_subs} WHERE sub_key = ?', subKey)
  return row ? mapSteamSubRow(row) : null
}

export async function countSteamSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<number> {
  const row = await db.first<{ n: number }>(
    'SELECT COUNT(*) AS n FROM {steam_subs} WHERE scene = ? AND target_id = ?',
    scene,
    targetId,
  )
  return row?.n ?? 0
}

export async function listSteamSubsForTarget(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
): Promise<SteamSubscription[]> {
  const rows = await db.all<SteamSubRow>(
    'SELECT * FROM {steam_subs} WHERE scene = ? AND target_id = ? ORDER BY created_at ASC',
    scene,
    targetId,
  )
  return rows.map(mapSteamSubRow)
}

export async function listActiveSteamSubs(db: PluginDB): Promise<SteamSubscription[]> {
  const rows = await db.all<SteamSubRow>('SELECT * FROM {steam_subs} WHERE paused = 0 ORDER BY created_at ASC')
  return rows.map(mapSteamSubRow)
}

export async function upsertSteamSub(
  db: PluginDB,
  input: {
    scene: ChatScene
    targetId: string
    appid: number
    country: SteamCountry
    gameName: string
    mode: SteamSubMode
    targetCents: number | null
    createdBy: string
    idempotencyKey?: string | null
    now?: number
  },
): Promise<SteamSubscription> {
  const now = input.now ?? Date.now()
  const subKey = makeSteamSubKey(input.scene, input.targetId, input.appid)
  // 若商店区域、提醒模式或目标价变更，清空旧提醒状态，使新规则能立即评估生效
  await db.run(
    `INSERT INTO {steam_subs} (
       sub_key, scene, target_id, appid, country, game_name, mode, target_cents,
       last_notified_cents, last_notified_at, fail_count, paused, created_by, idempotency_key, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?, ?)
     ON CONFLICT(sub_key) DO UPDATE SET
       country = excluded.country,
       game_name = excluded.game_name,
       mode = excluded.mode,
       target_cents = excluded.target_cents,
       last_notified_cents = CASE
         WHEN country != excluded.country
           OR mode != excluded.mode
           OR COALESCE(target_cents, -1) != COALESCE(excluded.target_cents, -1)
         THEN NULL
         ELSE last_notified_cents
       END,
       last_notified_at = CASE
         WHEN country != excluded.country
           OR mode != excluded.mode
           OR COALESCE(target_cents, -1) != COALESCE(excluded.target_cents, -1)
         THEN NULL
         ELSE last_notified_at
       END,
       fail_count = 0,
       paused = 0,
       idempotency_key = COALESCE(excluded.idempotency_key, idempotency_key)`,
    subKey,
    input.scene,
    input.targetId,
    input.appid,
    input.country,
    input.gameName,
    input.mode,
    input.targetCents,
    input.createdBy,
    input.idempotencyKey ?? null,
    now,
  )
  return (await getSteamSubByKey(db, subKey))!
}

export async function deleteSteamSub(db: PluginDB, subKey: string): Promise<boolean> {
  const res = await db.run('DELETE FROM {steam_subs} WHERE sub_key = ?', subKey)
  return res.changes > 0
}

export type SteamSubBatchUpdate =
  | { kind: 'notified'; subKey: string; priceCents: number; now: number }
  | { kind: 'failed'; subKey: string; nextFailCount: number; pause: boolean }

/** 批量应用 Steam 订阅推送结果与退促周期复位，减少 D1 往返次数 */
export async function applySteamSubUpdates(
  db: PluginDB,
  updates: readonly SteamSubBatchUpdate[],
  resetPriceSubKeys: readonly string[],
): Promise<void> {
  const stmts: DBStatement[] = []
  if (resetPriceSubKeys.length > 0) {
    // 促销结束时仅清空 last_notified_cents，保留 last_notified_at 供冷却窗口防止短暂抖动重复提醒
    for (let i = 0; i < resetPriceSubKeys.length; i += 80) {
      const chunk = resetPriceSubKeys.slice(i, i + 80)
      const placeholders = chunk.map(() => '?').join(', ')
      stmts.push({
        sql: `UPDATE {steam_subs} SET last_notified_cents = NULL WHERE sub_key IN (${placeholders})`,
        params: chunk,
      })
    }
  }
  for (const u of updates) {
    if (u.kind === 'notified') {
      stmts.push({
        sql: 'UPDATE {steam_subs} SET last_notified_cents = ?, last_notified_at = ?, fail_count = 0 WHERE sub_key = ?',
        params: [u.priceCents, u.now, u.subKey],
      })
    } else {
      stmts.push({
        sql: 'UPDATE {steam_subs} SET fail_count = ?, paused = ? WHERE sub_key = ?',
        params: [u.nextFailCount, u.pause ? 1 : 0, u.subKey],
      })
    }
  }
  if (stmts.length > 0) {
    await db.batch(stmts)
  }
}

// ---------- Server States ----------

interface ServerStateRow {
  probe_key: string
  server_type: ServerType
  address: string
  online: number
  fail_streak: number
  players_online: number | null
  players_max: number | null
  version: string | null
  motd: string | null
  sample_players_json: string | null
  last_checked_at: number
}

function mapServerStateRow(row: ServerStateRow): ServerStateRecord {
  let samplePlayers: string[] = []
  if (row.sample_players_json) {
    try {
      const parsed = JSON.parse(row.sample_players_json) as unknown
      if (Array.isArray(parsed)) {
        samplePlayers = parsed.filter((x): x is string => typeof x === 'string')
      }
    } catch {
      samplePlayers = []
    }
  }
  return {
    probeKey: row.probe_key,
    serverType: row.server_type,
    address: row.address,
    online: row.online !== 0,
    failStreak: row.fail_streak,
    playersOnline: row.players_online,
    playersMax: row.players_max,
    version: row.version,
    motd: row.motd,
    samplePlayers,
    lastCheckedAt: row.last_checked_at,
  }
}

export async function getServerStatesBatch(
  db: PluginDB,
  probeKeys: readonly string[],
): Promise<Map<string, ServerStateRecord>> {
  const map = new Map<string, ServerStateRecord>()
  if (probeKeys.length === 0) return map
  for (let i = 0; i < probeKeys.length; i += 80) {
    const chunk = probeKeys.slice(i, i + 80)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await db.all<ServerStateRow>(
      `SELECT * FROM {server_states} WHERE probe_key IN (${placeholders})`,
      ...chunk,
    )
    for (const row of rows) {
      map.set(row.probe_key, mapServerStateRow(row))
    }
  }
  return map
}

export async function upsertServerStates(db: PluginDB, states: readonly ServerStateRecord[]): Promise<number> {
  if (states.length === 0) return 0
  let statementsExecuted = 0
  // 11 列/行，8 行 = 88 绑定参数（<= 100）
  for (let i = 0; i < states.length; i += 8) {
    const chunk = states.slice(i, i + 8)
    const tuples = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
    const params: unknown[] = []
    for (const s of chunk) {
      params.push(
        s.probeKey,
        s.serverType,
        s.address,
        s.online ? 1 : 0,
        s.failStreak,
        s.playersOnline,
        s.playersMax,
        s.version,
        s.motd,
        s.samplePlayers.length > 0 ? JSON.stringify(s.samplePlayers.slice(0, 20)) : null,
        s.lastCheckedAt,
      )
    }
    await db.run(
      `INSERT INTO {server_states} (probe_key, server_type, address, online, fail_streak, players_online, players_max, version, motd, sample_players_json, last_checked_at)
       VALUES ${tuples}
       ON CONFLICT(probe_key) DO UPDATE SET
         online = excluded.online,
         fail_streak = excluded.fail_streak,
         players_online = excluded.players_online,
         players_max = excluded.players_max,
         version = excluded.version,
         motd = excluded.motd,
         sample_players_json = excluded.sample_players_json,
         last_checked_at = excluded.last_checked_at`,
      ...params,
    )
    statementsExecuted += 1
  }
  return statementsExecuted
}

// ---------- Server Subscriptions ----------

interface ServerSubRow {
  sub_key: string
  scene: ChatScene
  target_id: string
  alias: string
  server_type: ServerType
  address: string
  probe_key: string
  events_mask: string
  last_announced_online: number | null
  last_announced_occupied: number | null
  fail_count: number
  paused: number
  created_by: string
  idempotency_key: string | null
  created_at: number
}

function mapServerSubRow(row: ServerSubRow): ServerSubscription {
  return {
    subKey: row.sub_key,
    scene: row.scene,
    targetId: row.target_id,
    alias: row.alias,
    serverType: row.server_type,
    address: row.address,
    probeKey: row.probe_key,
    events: parseEventsMask(row.events_mask),
    eventsMask: row.events_mask,
    lastAnnouncedOnline: row.last_announced_online === null ? null : row.last_announced_online !== 0,
    lastAnnouncedOccupied: row.last_announced_occupied === null ? null : row.last_announced_occupied !== 0,
    failCount: row.fail_count,
    paused: row.paused !== 0,
    createdBy: row.created_by,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
  }
}

export async function getServerSubByAlias(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
  alias: string,
): Promise<ServerSubscription | null> {
  const row = await db.first<ServerSubRow>(
    'SELECT * FROM {server_subs} WHERE sub_key = ?',
    makeServerSubKey(scene, targetId, alias),
  )
  return row ? mapServerSubRow(row) : null
}

export async function countServerSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<number> {
  const row = await db.first<{ n: number }>(
    'SELECT COUNT(*) AS n FROM {server_subs} WHERE scene = ? AND target_id = ?',
    scene,
    targetId,
  )
  return row?.n ?? 0
}

export async function listServerSubsForTarget(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
): Promise<ServerSubscription[]> {
  const rows = await db.all<ServerSubRow>(
    'SELECT * FROM {server_subs} WHERE scene = ? AND target_id = ? ORDER BY created_at ASC',
    scene,
    targetId,
  )
  return rows.map(mapServerSubRow)
}

export async function upsertServerSub(
  db: PluginDB,
  input: {
    scene: ChatScene
    targetId: string
    alias: string
    serverType: ServerType
    address: string
    events: readonly ServerEventFlag[]
    lastAnnouncedOnline: boolean | null
    lastAnnouncedOccupied: boolean | null
    createdBy: string
    idempotencyKey?: string | null
    now?: number
  },
): Promise<ServerSubscription> {
  const now = input.now ?? Date.now()
  const alias = input.alias.trim()
  const subKey = makeServerSubKey(input.scene, input.targetId, alias)
  const probeKey = makeProbeKey(input.serverType, input.address)
  const eventsMask = input.events.join(',')

  await db.run(
    `INSERT INTO {server_subs} (
       sub_key, scene, target_id, alias, server_type, address, probe_key, events_mask,
       last_announced_online, last_announced_occupied, fail_count, paused, created_by, idempotency_key, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
     ON CONFLICT(sub_key) DO UPDATE SET
       alias = excluded.alias,
       server_type = excluded.server_type,
       address = excluded.address,
       probe_key = excluded.probe_key,
       events_mask = excluded.events_mask,
       last_announced_online = excluded.last_announced_online,
       last_announced_occupied = excluded.last_announced_occupied,
       fail_count = 0,
       paused = 0,
       idempotency_key = COALESCE(excluded.idempotency_key, idempotency_key)`,
    subKey,
    input.scene,
    input.targetId,
    alias,
    input.serverType,
    input.address,
    probeKey,
    eventsMask,
    input.lastAnnouncedOnline === null ? null : input.lastAnnouncedOnline ? 1 : 0,
    input.lastAnnouncedOccupied === null ? null : input.lastAnnouncedOccupied ? 1 : 0,
    input.createdBy,
    input.idempotencyKey ?? null,
    now,
  )
  return (await getServerSubByAlias(db, input.scene, input.targetId, alias))!
}

export async function deleteServerSub(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
  alias: string,
): Promise<boolean> {
  const res = await db.run('DELETE FROM {server_subs} WHERE sub_key = ?', makeServerSubKey(scene, targetId, alias))
  return res.changes > 0
}

export interface ServerPollTarget {
  probeKey: string
  serverType: ServerType
  address: string
  lastCheckedAt: number
}

/** 轮询按去重后的 probe_key 分批选取最久未检的服务器，保证单次 cron 不超出 Workers 免费版子请求限额 */
export async function listDueServerProbes(db: PluginDB, limit: number): Promise<ServerPollTarget[]> {
  const rows = await db.all<{
    probe_key: string
    server_type: ServerType
    address: string
    last_checked_at: number
  }>(
    `SELECT DISTINCT s.probe_key, s.server_type, s.address, COALESCE(st.last_checked_at, 0) AS last_checked_at
     FROM {server_subs} s
     LEFT JOIN {server_states} st ON st.probe_key = s.probe_key
     WHERE s.paused = 0
     ORDER BY COALESCE(st.last_checked_at, 0) ASC, s.probe_key ASC
     LIMIT ?`,
    limit,
  )
  return rows.map((r) => ({
    probeKey: r.probe_key,
    serverType: r.server_type,
    address: r.address,
    lastCheckedAt: r.last_checked_at,
  }))
}

export async function listActiveServerSubsByProbeKeys(
  db: PluginDB,
  probeKeys: readonly string[],
): Promise<ServerSubscription[]> {
  if (probeKeys.length === 0) return []
  const out: ServerSubscription[] = []
  for (let i = 0; i < probeKeys.length; i += 80) {
    const chunk = probeKeys.slice(i, i + 80)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = await db.all<ServerSubRow>(
      `SELECT * FROM {server_subs} WHERE paused = 0 AND probe_key IN (${placeholders}) ORDER BY created_at ASC`,
      ...chunk,
    )
    for (const row of rows) out.push(mapServerSubRow(row))
  }
  return out
}

export interface ServerSubAnnouncementUpdate {
  subKey: string
  lastAnnouncedOnline: boolean | null
  lastAnnouncedOccupied: boolean | null
  failCount: number
  paused: boolean
}

export async function applyServerSubUpdates(
  db: PluginDB,
  updates: readonly ServerSubAnnouncementUpdate[],
): Promise<void> {
  if (updates.length === 0) return
  const stmts: DBStatement[] = updates.map((u) => ({
    sql: `UPDATE {server_subs}
          SET last_announced_online = ?, last_announced_occupied = ?, fail_count = ?, paused = ?
          WHERE sub_key = ?`,
    params: [
      u.lastAnnouncedOnline === null ? null : u.lastAnnouncedOnline ? 1 : 0,
      u.lastAnnouncedOccupied === null ? null : u.lastAnnouncedOccupied ? 1 : 0,
      u.failCount,
      u.paused ? 1 : 0,
      u.subKey,
    ],
  }))
  await db.batch(stmts)
}
