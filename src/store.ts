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

const SCHEMA_SQL = `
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

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** 统一按 80 个绑定上限分片执行 `IN (?, ...)` 查询，返回所有行与实际查询次数 */
async function queryByInChunks<R>(
  db: PluginDB,
  sqlPrefix: string,
  keys: readonly string[],
  sqlSuffix = '',
): Promise<{ rows: R[]; queries: number }> {
  if (keys.length === 0) return { rows: [], queries: 0 }
  const chunks = chunk(keys, 80)
  const rows: R[] = []
  for (const part of chunks) {
    const ph = part.map(() => '?').join(', ')
    rows.push(...(await db.all<R>(`${sqlPrefix} (${ph})${sqlSuffix}`, ...part)))
  }
  return { rows, queries: chunks.length }
}

// ---------- Meta ----------

type MetaKey = 'last_steam_poll_at' | 'last_server_poll_at' | 'last_cleanup_at'

export async function getMetaNumbers(db: PluginDB, keys: readonly MetaKey[]): Promise<Record<string, number>> {
  const { rows } = await queryByInChunks<{ key: string; val: string }>(db, 'SELECT key, val FROM {meta} WHERE key IN', keys)
  const out: Record<string, number> = {}
  for (const row of rows) {
    const n = Number(row.val)
    if (Number.isFinite(n)) out[row.key] = n
  }
  return out
}

export async function setMetaNumber(db: PluginDB, key: MetaKey, val: number): Promise<void> {
  await db.run(
    'INSERT INTO {meta} (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val',
    key,
    String(val),
  )
}

// ---------- Scoped Idempotency Keys ----------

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
  params: { scene: ChatScene; targetId: string; idemKey: string; action: string; result: unknown; ttlMs?: number; now?: number },
): Promise<void> {
  const now = params.now ?? Date.now()
  await db.run(
    `INSERT INTO {idem_keys} (scene, target_id, idem_key, action, result_json, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(scene, target_id, idem_key) DO UPDATE SET
       action = excluded.action, result_json = excluded.result_json, expires_at = excluded.expires_at`,
    params.scene,
    params.targetId,
    params.idemKey,
    params.action,
    JSON.stringify(params.result),
    now + Math.max(60_000, params.ttlMs ?? IDEM_TTL_MS),
  )
}

export async function purgeExpiredRecords(db: PluginDB, now = Date.now()): Promise<void> {
  await db.batch([
    { sql: 'DELETE FROM {search_sessions} WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM {idem_keys} WHERE expires_at <= ?', params: [now] },
  ])
}

// ---------- Search Sessions ----------

export async function saveSearchSession(
  db: PluginDB,
  session: SteamSearchSession,
  ttlMs: number,
  now = Date.now(),
): Promise<void> {
  await db.run(
    'INSERT INTO {search_sessions} (id, payload, expires_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at',
    session.id,
    JSON.stringify(session),
    now + Math.max(60_000, ttlMs),
  )
}

export async function loadSearchSession(db: PluginDB, id: string, now = Date.now()): Promise<SteamSearchSession | null> {
  if (!/^[a-z0-9]{4,24}$/.test(id)) return null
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

const mapSteamGame = (r: SteamGameRow): SteamGameRecord => ({
  cacheKey: r.cache_key,
  appid: r.appid,
  country: normalizeCountry(r.country),
  name: r.name,
  itadId: r.itad_id,
  priceCents: r.price_cents,
  originalCents: r.original_cents,
  discountPct: r.discount_pct,
  currency: r.currency,
  histLowCents: r.hist_low_cents,
  histLowAt: r.hist_low_at,
  seenLowCents: r.seen_low_cents,
  updatedAt: r.updated_at,
})

export async function getSteamGameCache(db: PluginDB, country: SteamCountry, appid: number): Promise<SteamGameRecord | null> {
  const row = await db.first<SteamGameRow>(
    'SELECT * FROM {steam_games} WHERE cache_key = ?',
    makeSteamCacheKey(country, appid),
  )
  return row ? mapSteamGame(row) : null
}

export async function getSteamGamesCacheBatch(
  db: PluginDB,
  cacheKeys: readonly string[],
): Promise<Map<string, SteamGameRecord>> {
  const { rows } = await queryByInChunks<SteamGameRow>(db, 'SELECT * FROM {steam_games} WHERE cache_key IN', cacheKeys)
  return new Map(rows.map((r) => [r.cache_key, mapSteamGame(r)]))
}

export async function upsertSteamGames(db: PluginDB, games: readonly SteamGameRecord[]): Promise<number> {
  const parts = chunk(games, 7) // 13 列/行，7 行 = 91 绑定参数 <= 100
  for (const part of parts) {
    const tuples = part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
    const params = part.flatMap((g) => [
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
    ])
    // 币种变更时直接以新币种的史低/追踪低价覆盖，避免跨币种残留旧分值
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
         hist_low_cents = CASE
           WHEN currency != excluded.currency THEN excluded.hist_low_cents
           ELSE COALESCE(excluded.hist_low_cents, hist_low_cents)
         END,
         hist_low_at = CASE
           WHEN currency != excluded.currency THEN excluded.hist_low_at
           ELSE COALESCE(excluded.hist_low_at, hist_low_at)
         END,
         seen_low_cents = CASE
           WHEN currency != excluded.currency THEN excluded.seen_low_cents
           WHEN excluded.seen_low_cents IS NULL THEN seen_low_cents
           WHEN seen_low_cents IS NULL THEN excluded.seen_low_cents
           WHEN excluded.seen_low_cents < seen_low_cents THEN excluded.seen_low_cents
           ELSE seen_low_cents
         END,
         updated_at = excluded.updated_at`,
      ...params,
    )
  }
  return parts.length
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
  created_at: number
}

const mapSteamSub = (r: SteamSubRow): SteamSubscription => ({
  subKey: r.sub_key,
  scene: r.scene,
  targetId: r.target_id,
  appid: r.appid,
  country: normalizeCountry(r.country),
  gameName: r.game_name,
  mode: r.mode,
  targetCents: r.target_cents,
  lastNotifiedCents: r.last_notified_cents,
  lastNotifiedAt: r.last_notified_at,
  failCount: r.fail_count,
  paused: r.paused !== 0,
  createdBy: r.created_by,
  createdAt: r.created_at,
})

export async function getSteamSubByKey(db: PluginDB, subKey: string): Promise<SteamSubscription | null> {
  const row = await db.first<SteamSubRow>('SELECT * FROM {steam_subs} WHERE sub_key = ?', subKey)
  return row ? mapSteamSub(row) : null
}

export async function countSteamSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM {steam_subs} WHERE scene = ? AND target_id = ?', scene, targetId)
  return row?.n ?? 0
}

export async function listSteamSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<SteamSubscription[]> {
  const rows = await db.all<SteamSubRow>('SELECT * FROM {steam_subs} WHERE scene = ? AND target_id = ? ORDER BY created_at ASC', scene, targetId)
  return rows.map(mapSteamSub)
}

export async function listActiveSteamSubs(db: PluginDB): Promise<SteamSubscription[]> {
  return (await db.all<SteamSubRow>('SELECT * FROM {steam_subs} WHERE paused = 0 ORDER BY created_at ASC')).map(mapSteamSub)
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
    now?: number
  },
): Promise<SteamSubscription> {
  const row = await db.first<SteamSubRow>(
    `INSERT INTO {steam_subs} (
       sub_key, scene, target_id, appid, country, game_name, mode, target_cents,
       last_notified_cents, last_notified_at, fail_count, paused, created_by, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)
     ON CONFLICT(sub_key) DO UPDATE SET
       country = excluded.country,
       game_name = excluded.game_name,
       mode = excluded.mode,
       target_cents = excluded.target_cents,
       last_notified_cents = CASE
         WHEN country != excluded.country OR mode != excluded.mode OR COALESCE(target_cents, -1) != COALESCE(excluded.target_cents, -1)
         THEN NULL ELSE last_notified_cents
       END,
       last_notified_at = CASE
         WHEN country != excluded.country OR mode != excluded.mode OR COALESCE(target_cents, -1) != COALESCE(excluded.target_cents, -1)
         THEN NULL ELSE last_notified_at
       END,
       fail_count = 0,
       paused = 0
     RETURNING *`,
    makeSteamSubKey(input.scene, input.targetId, input.appid),
    input.scene,
    input.targetId,
    input.appid,
    input.country,
    input.gameName,
    input.mode,
    input.targetCents,
    input.createdBy,
    input.now ?? Date.now(),
  )
  return mapSteamSub(row!)
}

export async function deleteSteamSub(db: PluginDB, subKey: string): Promise<boolean> {
  return (await db.run('DELETE FROM {steam_subs} WHERE sub_key = ?', subKey)).changes > 0
}

export type SteamSubBatchUpdate =
  | { kind: 'notified'; subKey: string; priceCents: number; now: number }
  | { kind: 'failed'; subKey: string; nextFailCount: number; pause: boolean }

export async function applySteamSubUpdates(
  db: PluginDB,
  updates: readonly SteamSubBatchUpdate[],
  resetPriceSubKeys: readonly string[],
): Promise<number> {
  const stmts: DBStatement[] = [
    ...chunk(resetPriceSubKeys, 80).map((part) => ({
      sql: `UPDATE {steam_subs} SET last_notified_cents = NULL WHERE sub_key IN (${part.map(() => '?').join(', ')})`,
      params: part,
    })),
    ...updates.map((u) =>
      u.kind === 'notified'
        ? {
            sql: 'UPDATE {steam_subs} SET last_notified_cents = ?, last_notified_at = ?, fail_count = 0 WHERE sub_key = ?',
            params: [u.priceCents, u.now, u.subKey],
          }
        : {
            sql: 'UPDATE {steam_subs} SET fail_count = ?, paused = ? WHERE sub_key = ?',
            params: [u.nextFailCount, u.pause ? 1 : 0, u.subKey],
          },
    ),
  ]
  const batches = chunk(stmts, 50)
  for (const part of batches) await db.batch(part)
  return batches.length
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

function parseSamplePlayers(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const mapServerState = (r: ServerStateRow): ServerStateRecord => ({
  probeKey: r.probe_key,
  serverType: r.server_type,
  address: r.address,
  online: r.online !== 0,
  failStreak: r.fail_streak,
  playersOnline: r.players_online,
  playersMax: r.players_max,
  version: r.version,
  motd: r.motd,
  samplePlayers: parseSamplePlayers(r.sample_players_json),
  lastCheckedAt: r.last_checked_at,
})

export async function getServerStatesBatch(
  db: PluginDB,
  probeKeys: readonly string[],
): Promise<Map<string, ServerStateRecord>> {
  const { rows } = await queryByInChunks<ServerStateRow>(db, 'SELECT * FROM {server_states} WHERE probe_key IN', probeKeys)
  return new Map(rows.map((r) => [r.probe_key, mapServerState(r)]))
}

export async function upsertServerStates(db: PluginDB, states: readonly ServerStateRecord[]): Promise<number> {
  const parts = chunk(states, 8) // 11 列/行，8 行 = 88 绑定参数 <= 100
  for (const part of parts) {
    const tuples = part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')
    const params = part.flatMap((s) => [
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
    ])
    await db.run(
      `INSERT INTO {server_states} (probe_key, server_type, address, online, fail_streak, players_online, players_max, version, motd, sample_players_json, last_checked_at)
       VALUES ${tuples}
       ON CONFLICT(probe_key) DO UPDATE SET
         online = excluded.online, fail_streak = excluded.fail_streak,
         players_online = excluded.players_online, players_max = excluded.players_max,
         version = excluded.version, motd = excluded.motd,
         sample_players_json = excluded.sample_players_json, last_checked_at = excluded.last_checked_at`,
      ...params,
    )
  }
  return parts.length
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
  created_at: number
}

const mapServerSub = (r: ServerSubRow): ServerSubscription => ({
  subKey: r.sub_key,
  scene: r.scene,
  targetId: r.target_id,
  alias: r.alias,
  serverType: r.server_type,
  address: r.address,
  probeKey: r.probe_key,
  events: parseEventsMask(r.events_mask),
  lastAnnouncedOnline: r.last_announced_online === null ? null : r.last_announced_online !== 0,
  lastAnnouncedOccupied: r.last_announced_occupied === null ? null : r.last_announced_occupied !== 0,
  failCount: r.fail_count,
  paused: r.paused !== 0,
  createdBy: r.created_by,
  createdAt: r.created_at,
})

const boolToSqlInt = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0)

export async function getServerSubByAlias(
  db: PluginDB,
  scene: ChatScene,
  targetId: string,
  alias: string,
): Promise<ServerSubscription | null> {
  const row = await db.first<ServerSubRow>('SELECT * FROM {server_subs} WHERE sub_key = ?', makeServerSubKey(scene, targetId, alias))
  return row ? mapServerSub(row) : null
}

export async function countServerSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM {server_subs} WHERE scene = ? AND target_id = ?', scene, targetId)
  return row?.n ?? 0
}

export async function listServerSubsForTarget(db: PluginDB, scene: ChatScene, targetId: string): Promise<ServerSubscription[]> {
  const rows = await db.all<ServerSubRow>('SELECT * FROM {server_subs} WHERE scene = ? AND target_id = ? ORDER BY created_at ASC', scene, targetId)
  return rows.map(mapServerSub)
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
    now?: number
  },
): Promise<ServerSubscription> {
  const alias = input.alias.trim()
  const row = await db.first<ServerSubRow>(
    `INSERT INTO {server_subs} (
       sub_key, scene, target_id, alias, server_type, address, probe_key, events_mask,
       last_announced_online, last_announced_occupied, fail_count, paused, created_by, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
     ON CONFLICT(sub_key) DO UPDATE SET
       alias = excluded.alias, server_type = excluded.server_type,
       address = excluded.address, probe_key = excluded.probe_key, events_mask = excluded.events_mask,
       last_announced_online = excluded.last_announced_online, last_announced_occupied = excluded.last_announced_occupied,
       fail_count = 0, paused = 0
     RETURNING *`,
    makeServerSubKey(input.scene, input.targetId, alias),
    input.scene,
    input.targetId,
    alias,
    input.serverType,
    input.address,
    makeProbeKey(input.serverType, input.address),
    input.events.join(','),
    boolToSqlInt(input.lastAnnouncedOnline),
    boolToSqlInt(input.lastAnnouncedOccupied),
    input.createdBy,
    input.now ?? Date.now(),
  )
  return mapServerSub(row!)
}

export async function deleteServerSub(db: PluginDB, scene: ChatScene, targetId: string, alias: string): Promise<boolean> {
  return (await db.run('DELETE FROM {server_subs} WHERE sub_key = ?', makeServerSubKey(scene, targetId, alias))).changes > 0
}

interface ServerPollTarget {
  probeKey: string
  serverType: ServerType
  address: string
}

export async function listDueServerProbes(db: PluginDB, limit: number): Promise<ServerPollTarget[]> {
  const rows = await db.all<{ probe_key: string; server_type: ServerType; address: string }>(
    `SELECT DISTINCT s.probe_key, s.server_type, s.address
     FROM {server_subs} s
     LEFT JOIN {server_states} st ON st.probe_key = s.probe_key
     WHERE s.paused = 0
     ORDER BY COALESCE(st.last_checked_at, 0) ASC, s.probe_key ASC
     LIMIT ?`,
    limit,
  )
  return rows.map((r) => ({ probeKey: r.probe_key, serverType: r.server_type, address: r.address }))
}

export async function listActiveServerSubsByProbeKeys(
  db: PluginDB,
  probeKeys: readonly string[],
): Promise<ServerSubscription[]> {
  const { rows } = await queryByInChunks<ServerSubRow>(
    db,
    'SELECT * FROM {server_subs} WHERE paused = 0 AND probe_key IN',
    probeKeys,
    ' ORDER BY created_at ASC',
  )
  return rows.map(mapServerSub)
}

export interface ServerSubAnnouncementUpdate {
  subKey: string
  lastAnnouncedOnline: boolean | null
  lastAnnouncedOccupied: boolean | null
  failCount: number
  paused: boolean
}

export async function applyServerSubUpdates(db: PluginDB, updates: readonly ServerSubAnnouncementUpdate[]): Promise<number> {
  const stmts: DBStatement[] = updates.map((u) => ({
    sql: 'UPDATE {server_subs} SET last_announced_online = ?, last_announced_occupied = ?, fail_count = ?, paused = ? WHERE sub_key = ?',
    params: [boolToSqlInt(u.lastAnnouncedOnline), boolToSqlInt(u.lastAnnouncedOccupied), u.failCount, u.paused ? 1 : 0, u.subKey],
  }))
  const batches = chunk(stmts, 50)
  for (const part of batches) await db.batch(part)
  return batches.length
}
