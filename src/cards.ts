import { button, keyboard } from '@qqbot/sdk'
import type { Button, OutgoingMessage } from '@qqbot/sdk'
import {
  countryCurrency,
  formatDateUtc8,
  formatPriceCents,
  serverTypeLabel,
  type Config,
  type ServerProbeResult,
  type ServerSubscription,
  type SteamGameRecord,
  type SteamPriceCardData,
  type SteamSearchSession,
  type SteamSubMode,
  type SteamSubscription,
} from './types.js'

function clipButtonLabel(text: string, maxUnits = 10): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxUnits) return clean
  let out = ''
  const limit = Math.max(1, maxUnits - 1)
  for (const ch of clean) {
    if (out.length + ch.length > limit) break
    out += ch
  }
  return `${out}…`
}

function numberedButtonLabel(index: number, title: string): string {
  const prefix = `${index}.`
  return `${prefix}${clipButtonLabel(title, 10 - prefix.length)}`
}

/** QQ 客户端点击按钮后会切换为 visited_label；漏传会退成空串导致按钮文字变空白，统一显式填充 */
function cbButton(label: string, data: string, opts: Parameters<typeof button.callback>[2] = {}): Button {
  const text = clipButtonLabel(label)
  return button.callback(text, data, { ...opts, visitedLabel: clipButtonLabel(opts.visitedLabel ?? text) })
}

function cmdButton(label: string, data: string, opts: Parameters<typeof button.command>[2] = {}): Button {
  const text = clipButtonLabel(label)
  return button.command(text, data, { ...opts, visitedLabel: clipButtonLabel(opts.visitedLabel ?? text) })
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_~[\]()<>|])/g, '\\$1')
}

/** 从 Markdown 派生干净的纯文本回退，避免维护双份平行文案模板 */
function mdToPlain(md: string): string {
  return md
    .replace(/^```[^\n]*\n([\s\S]*?)\n```$/gm, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^---\s*$/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\\([\\`*_~[\]()<>|])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function pairRows(buttons: Button[]): Button[][] {
  const rows: Button[][] = []
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2))
  return rows
}

function formatPriceSummary(
  priceCents: number | null,
  originalCents: number | null,
  discountPct: number,
  currency: string,
  options: { isFree?: boolean; emptyLabel?: string; boldDiscount?: boolean } = {},
): string {
  if (options.isFree) return '免费游玩（Free to Play）'
  if (priceCents === null) return options.emptyLabel ?? '暂无定价'
  const cur = formatPriceCents(priceCents, currency)
  if (discountPct <= 0) return cur
  const disc = options.boldDiscount ? `**-${discountPct}%**` : `-${discountPct}%`
  if (originalCents !== null && originalCents > priceCents) {
    return `${cur}（原价 ${formatPriceCents(originalCents, currency)}，${disc}）`
  }
  return `${cur}（${disc}）`
}

function formatPlayers(online: number | null, max: number | null): string | null {
  if (online === null) return null
  return max !== null ? `${online}/${max}` : `${online}`
}

export function formatSteamSubMode(mode: SteamSubMode, targetCents: number | null, currency: string): string {
  if (mode === 'any_sale') return '任意打折'
  if (mode === 'hist_low') return '平/新史低'
  return targetCents !== null ? `≤ ${formatPriceCents(targetCents, currency)}` : '目标价'
}

export function buildSteamHelpMessage(config: Config): OutgoingMessage {
  const itadState = config.itad_api_key.trim() ? '已配置（精确史低）' : '未配置（仅现价与本地追踪）'
  const md = [
    '### 游戏雷达 · Steam 史低与降价订阅',
    '',
    '**常用指令**',
    '- `/steam <游戏名|AppID>` — 查询现价、折扣与史低',
    '- `/steam 订阅 <游戏名|AppID> [目标价|史低|打折]` — 订阅降价推送',
    '- `/steam 退订 <AppID|游戏名>` — 取消订阅',
    '- `/steam 列表` — 查看当前会话的订阅',
    '',
    '---',
    `当前商店区：${config.steam_country} ｜ ITAD：${itadState}`,
    `轮询间隔：${config.steam_poll_minutes} 分钟 ｜ 提醒冷却：${config.notify_cooldown_hours} 小时`,
  ].join('\n')

  return {
    markdown: { content: md },
    text: mdToPlain(md),
    keyboard: keyboard([
      [
        cmdButton('查游戏价格', '/steam ', { style: 1 }),
        cmdButton('订阅降价', '/steam 订阅 ', { style: 1 }),
        cmdButton('我的订阅', '/steam 列表', { style: 1, enter: true }),
      ],
    ]),
  }
}

export function buildSteamCandidatesMessage(session: SteamSearchSession): OutgoingMessage {
  const mdLines = [`### Steam 搜索结果：${escapeMarkdown(session.query)}`, '']
  const buttons: Button[] = []

  session.hits.slice(0, 5).forEach((hit, idx) => {
    const num = idx + 1
    const pricePart = hit.isFree
      ? '免费'
      : formatPriceSummary(hit.priceCents, null, hit.discountPct, hit.currency, { emptyLabel: '免费/暂无定价' })
    mdLines.push(`**${num}. ${escapeMarkdown(hit.name)}**（AppID \`${hit.appid}\`）`, `现价：${pricePart}`)
    buttons.push(
      cbButton(numberedButtonLabel(num, hit.name), `${session.id}:${idx}`, {
        id: `gw_pick${idx}`,
        style: 1,
      }),
    )
  })

  mdLines.push('', '点击下方按钮查看完整价格与史低详情，也可直接发送 `/steam <AppID>`。')
  const md = mdLines.join('\n')
  return { markdown: { content: md }, text: mdToPlain(md), keyboard: keyboard(pairRows(buttons)) }
}

export function buildSteamPriceCardMessage(card: SteamPriceCardData): OutgoingMessage {
  const priceLine = formatPriceSummary(card.priceCents, card.originalCents, card.discountPct, card.currency, {
    isFree: card.isFree,
    emptyLabel: '暂无定价（未发售或当前区不可购买）',
    boldDiscount: true,
  })

  let lowLine: string
  if (card.isFree) {
    lowLine = '免费游戏无需追踪史低'
  } else if (card.histLowCents !== null) {
    const dateStr = formatDateUtc8(card.histLowAt)
    const badge = card.histLowStatus === 'new_low' ? ' 🔥破新史低！' : card.histLowStatus === 'match_low' ? ' ✨当前平史低！' : ''
    lowLine = `${formatPriceCents(card.histLowCents, card.currency)}${dateStr ? `（${dateStr}）` : ''}${badge}`
  } else if (card.seenLowCents !== null) {
    lowLine = `${formatPriceCents(card.seenLowCents, card.currency)}（本地追踪最低）`
  } else {
    lowLine = '暂无史低数据'
  }

  const footerNote = card.isFree
    ? ''
    : card.itadError
      ? `提示：ITAD 史低查询暂时不可用（${card.itadError}），已降级显示 Steam 现价。`
      : !card.itadConfigured
        ? '提示：在插件配置填写免费 IsThereAnyDeal API Key 可解锁完整历史最低价。'
        : ''

  const md = [
    `### ${escapeMarkdown(card.name)}`,
    `AppID：\`${card.appid}\` ｜ 区域：${card.country}`,
    '',
    `当前价格：${priceLine}`,
    `史低参考：${lowLine}`,
    '',
    '商店链接',
    '```',
    card.storeUrl,
    '```',
    ...(footerNote ? ['', footerNote] : []),
  ].join('\n')

  if (card.isFree) return { markdown: { content: md }, text: mdToPlain(md) }

  const primaryMode: SteamSubMode = card.itadConfigured ? 'hist_low' : 'any_sale'
  const altMode: SteamSubMode = card.itadConfigured ? 'any_sale' : 'hist_low'
  return {
    markdown: { content: md },
    text: mdToPlain(md),
    keyboard: keyboard([
      [
        cbButton(card.itadConfigured ? '订阅史低' : '订阅降价', `${primaryMode}:${card.appid}:${card.country}`, {
          id: 'gw_sub',
          style: 1,
        }),
        cbButton(card.itadConfigured ? '订阅打折' : '订阅追踪低价', `${altMode}:${card.appid}:${card.country}`, {
          id: 'gw_sub_alt',
          style: 1,
        }),
        cmdButton('设目标价', `/steam 订阅 ${card.appid} `, { style: 0 }),
      ],
    ]),
  }
}

export function buildSteamSubListMessage(
  subs: ReadonlyArray<SteamSubscription & { priceCents: number | null; discountPct: number; currency: string | null }>,
): string {
  if (subs.length === 0) {
    return '当前会话还没有 Steam 降价订阅。\n发送 `/steam 订阅 <游戏名|AppID> [目标价|史低|打折]` 即可添加。'
  }
  const lines = [`Steam 降价订阅列表（共 ${subs.length} 个）：`]
  subs.forEach((sub, idx) => {
    const curCurrency = sub.currency ?? countryCurrency(sub.country)
    const rule = formatSteamSubMode(sub.mode, sub.targetCents, curCurrency)
    const curPrice =
      sub.priceCents !== null ? formatPriceSummary(sub.priceCents, null, sub.discountPct, curCurrency) : '待轮询'
    lines.push(`${idx + 1}. ${sub.gameName} (${sub.appid}) · 条件：${rule} · 现价：${curPrice}${sub.paused ? ' [已暂停]' : ''}`)
  })
  lines.push('发送 `/steam 退订 <AppID|游戏名>` 可取消订阅。')
  return lines.join('\n')
}

export function buildServerHelpMessage(config: Config): OutgoingMessage {
  const steamKeyState = config.steam_web_api_key.trim() ? '已配置（含人数/地图）' : '未配置（仅可达性）'
  const probeState = config.custom_probe_url.trim() ? '已配置' : '未配置'
  const md = [
    '### 游戏雷达 · 游戏服状态与监控',
    '',
    '**常用指令**',
    '- `/srv <别名|地址> [bedrock|steam|http|probe]` — 立即查询状态（别名 `/服`、`/mc`）',
    '- `/srv 订阅 <别名> <地址> [类型] [events]` — 订阅上下线/人数监控',
    '- `/srv 退订 <别名>` — 取消监控',
    '- `/srv 列表` — 查看已订阅游戏服',
    '',
    '支持事件：`status`（上下线，2次失败防抖）、`join`（有人上线）、`empty`（全员下线）',
    '',
    '---',
    `轮询间隔：${config.server_poll_minutes} 分钟 ｜ Steam Key：${steamKeyState} ｜ Probe：${probeState}`,
  ].join('\n')

  return {
    markdown: { content: md },
    text: mdToPlain(md),
    keyboard: keyboard([
      [
        cmdButton('查MC服', '/srv ', { style: 1 }),
        cmdButton('订阅游戏服', '/srv 订阅 ', { style: 1 }),
        cmdButton('已订阅列表', '/srv 列表', { style: 1, enter: true }),
      ],
    ]),
  }
}

export function buildServerStatusMessage(probe: ServerProbeResult, alias?: string): string {
  const title = alias ? `${alias}（${probe.address}）` : probe.address
  const lines = [`游戏服状态：${title}`, `类型：${serverTypeLabel(probe.serverType)} ｜ 状态：${probe.online ? '🟢 在线' : '🔴 离线'}`]

  if (probe.online) {
    const count = formatPlayers(probe.playersOnline, probe.playersMax)
    if (count) lines.push(`在线人数：${count} 人`)
    if (probe.samplePlayers.length > 0) lines.push(`在线玩家：${probe.samplePlayers.slice(0, 12).join('、')}`)
    if (probe.map) lines.push(`当前地图：${probe.map}`)
    if (probe.version) lines.push(`版本：${probe.version}`)
    if (probe.motd) lines.push(`简介：${probe.motd.slice(0, 160)}`)
    if (probe.httpStatus !== null && probe.serverType === 'http') lines.push(`HTTP 状态：${probe.httpStatus}`)
    if (probe.latencyMs !== null) lines.push(`探测耗时：${probe.latencyMs} ms`)
    if (probe.note) lines.push(`提示：${probe.note}`)
  } else if (probe.error) {
    lines.push(`详情：${probe.error}`)
  }
  return lines.join('\n')
}

export function buildServerSubListMessage(
  subs: ReadonlyArray<ServerSubscription & { online: boolean | null; playersOnline: number | null; playersMax: number | null }>,
): string {
  if (subs.length === 0) {
    return '当前会话还没有订阅任何游戏服。\n发送 `/srv 订阅 <别名> <地址> [类型] [status,join,empty]` 即可添加。'
  }
  const lines = [`已订阅游戏服列表（共 ${subs.length} 个）：`]
  subs.forEach((sub, idx) => {
    const players = formatPlayers(sub.playersOnline, sub.playersMax)
    const statusStr =
      sub.online === null ? '⚪ 待探测' : sub.online ? (players ? `🟢 ${players}人` : '🟢 在线') : '🔴 离线'
    lines.push(
      `${idx + 1}. ${sub.alias} [${serverTypeLabel(sub.serverType)}] ${sub.address} · ${statusStr} · 监控：${sub.events.join(',')}${sub.paused ? ' [已暂停]' : ''}`,
    )
  })
  lines.push('发送 `/srv <别名>` 可随时查实时状态，`/srv 退订 <别名>` 可取消监控。')
  return lines.join('\n')
}

// ---------- Proactive Alert Formatters ----------

/** 主动推送文案避免裸露未加白名单的 https:// 外链，防止被 QQ 开放平台拦截 */
export function formatSteamAlertMessage(sub: SteamSubscription, game: SteamGameRecord, reason: string): string {
  const priceLine = formatPriceSummary(game.priceCents, game.originalCents, game.discountPct, game.currency)
  const lowLine =
    game.histLowCents !== null
      ? `史低价：${formatPriceCents(game.histLowCents, game.currency)}${formatDateUtc8(game.histLowAt) ? `（${formatDateUtc8(game.histLowAt)}）` : ''}`
      : game.seenLowCents !== null
        ? `本地追踪最低：${formatPriceCents(game.seenLowCents, game.currency)}`
        : ''

  return [
    `🎮 Steam 降价提醒：${game.name}`,
    `触发条件：${reason}`,
    `当前价格：${priceLine}`,
    ...(lowLine ? [lowLine] : []),
    `Steam AppID：${sub.appid}（发送 /steam ${sub.appid} 查看商店链接与详情）`,
  ].join('\n')
}

export function formatServerOfflineAlert(sub: ServerSubscription): string {
  return [
    `🔴 游戏服离线告警：${sub.alias}`,
    `类型：${serverTypeLabel(sub.serverType)}`,
    `地址：${sub.address}`,
    '状态：连续 2 次探测未响应，已判定为离线。',
  ].join('\n')
}

export function formatServerRecoveredAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  const count = formatPlayers(probe.playersOnline, probe.playersMax)
  const sample = probe.samplePlayers.length > 0 ? `（${probe.samplePlayers.slice(0, 8).join('、')}）` : ''
  return [
    `🟢 游戏服恢复上线：${sub.alias}`,
    `类型：${serverTypeLabel(sub.serverType)}`,
    `地址：${sub.address}`,
    `状态：已恢复在线${count ? `，当前在线 ${count} 人${sample}` : ''}`,
    ...(probe.map ? [`地图：${probe.map}`] : []),
    ...(probe.version ? [`版本：${probe.version}`] : []),
  ].join('\n')
}

export function formatServerJoinAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  const count = formatPlayers(probe.playersOnline, probe.playersMax) ?? '?'
  return [
    `🎮 有人上线啦！${sub.alias}`,
    `当前在线：${count} 人`,
    ...(probe.samplePlayers.length > 0 ? [`在线玩家：${probe.samplePlayers.slice(0, 10).join('、')}`] : []),
    `地址：${sub.address}`,
  ].join('\n')
}

export function formatServerEmptyAlert(sub: ServerSubscription, probe: ServerProbeResult): string {
  return [
    `🌙 全员下线了：${sub.alias}`,
    `当前在线：${formatPlayers(0, probe.playersMax) ?? '0'} 人`,
    `地址：${sub.address}`,
  ].join('\n')
}
