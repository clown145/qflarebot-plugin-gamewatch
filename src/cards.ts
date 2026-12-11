import { button, keyboard } from '@qqbot/sdk'
import type { Button, OutgoingMessage } from '@qqbot/sdk'
import {
  countryCurrency,
  formatDateUtc8,
  formatPriceCents,
  serverTypeLabel,
  steamStoreUrl,
  type Config,
  type ServerProbeResult,
  type ServerStateRecord,
  type ServerSubscription,
  type SteamGameRecord,
  type SteamPriceCardData,
  type SteamSearchSession,
  type SteamSubMode,
  type SteamSubscription,
} from './types.js'

/** 按 UTF-16 长度安全截断按钮文字，确保不超过 QQ 10 字符上限 */
export function clipButtonLabel(text: string, maxUnits = 10): string {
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

export function numberedButtonLabel(index: number, title: string): string {
  const prefix = `${index}.`
  return `${prefix}${clipButtonLabel(title, 10 - prefix.length)}`
}

export function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_~[\]()<>|])/g, '\\$1')
}

function pairRows(buttons: Button[]): Button[][] {
  const rows: Button[][] = []
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2))
  }
  return rows
}

export function formatSteamSubMode(mode: SteamSubMode, targetCents: number | null, currency: string): string {
  switch (mode) {
    case 'any_sale':
      return '任意打折'
    case 'hist_low':
      return '平/新史低'
    case 'target_price':
      return targetCents !== null ? `≤ ${formatPriceCents(targetCents, currency)}` : '目标价'
  }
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

  const plain = [
    '游戏雷达 · Steam 史低与降价订阅',
    '/steam <游戏名|AppID> — 查询现价与史低',
    '/steam 订阅 <游戏名|AppID> [目标价|史低|打折] — 订阅降价',
    '/steam 退订 <AppID|游戏名> — 退订',
    '/steam 列表 — 查看订阅列表',
    `区域：${config.steam_country} | ITAD：${itadState}`,
  ].join('\n')

  const kb = keyboard([
    [
      button.command('查游戏价格', '/steam ', { style: 1 }),
      button.command('订阅降价', '/steam 订阅 ', { style: 0 }),
      button.command('我的订阅', '/steam 列表', { style: 0 }),
    ],
  ])

  return { markdown: { content: md }, text: plain, keyboard: kb }
}

export function buildSteamCandidatesMessage(session: SteamSearchSession): OutgoingMessage {
  const mdLines = [`### Steam 搜索结果：${escapeMarkdown(session.query)}`, '']
  const plainLines = [`Steam 搜索结果：${session.query}`]

  const buttons: Button[] = []
  session.hits.slice(0, 5).forEach((hit, idx) => {
    const num = idx + 1
    const pricePart = hit.isFree
      ? '免费'
      : hit.priceCents !== null
        ? hit.discountPct > 0
          ? `${formatPriceCents(hit.priceCents, hit.currency)} (-${hit.discountPct}%)`
          : formatPriceCents(hit.priceCents, hit.currency)
        : '免费/暂无定价'

    mdLines.push(`**${num}. ${escapeMarkdown(hit.name)}**（AppID \`${hit.appid}\`）`)
    mdLines.push(`现价：${pricePart}`)
    plainLines.push(`${num}. ${hit.name} (AppID ${hit.appid}) - ${pricePart}`)

    buttons.push(
      button.callback(numberedButtonLabel(num, hit.name), `${session.id}:${idx}`, {
        id: `gw_pick${idx}`,
        style: idx === 0 ? 1 : 0,
      }),
    )
  })

  mdLines.push('', '点击下方按钮查看完整价格与史低详情，也可直接发送 `/steam <AppID>`。')
  plainLines.push('发送 /steam <AppID> 查看完整价格与史低详情。')

  return {
    markdown: { content: mdLines.join('\n') },
    text: plainLines.join('\n'),
    keyboard: keyboard(pairRows(buttons)),
  }
}

export function buildSteamPriceCardMessage(card: SteamPriceCardData): OutgoingMessage {
  const priceLine = card.isFree
    ? '免费游玩（Free to Play）'
    : card.priceCents !== null
      ? card.discountPct > 0 && card.originalCents !== null
        ? `${formatPriceCents(card.priceCents, card.currency)}（原价 ${formatPriceCents(card.originalCents, card.currency)}，**-${card.discountPct}%**）`
        : formatPriceCents(card.priceCents, card.currency)
      : '暂无定价（未发售或当前区不可购买）'

  const plainPriceLine = card.isFree
    ? '免费游玩 (Free to Play)'
    : card.priceCents !== null
      ? card.discountPct > 0 && card.originalCents !== null
        ? `${formatPriceCents(card.priceCents, card.currency)}（原价 ${formatPriceCents(card.originalCents, card.currency)}，-${card.discountPct}%）`
        : formatPriceCents(card.priceCents, card.currency)
      : '暂无定价'

  let lowLine: string
  if (card.isFree) {
    lowLine = '免费游戏无需追踪史低'
  } else if (card.histLowCents !== null) {
    const dateStr = formatDateUtc8(card.histLowAt)
    const badge =
      card.histLowStatus === 'new_low'
        ? ' 🔥破新史低！'
        : card.histLowStatus === 'match_low'
          ? ' ✨当前平史低！'
          : ''
    lowLine = `${formatPriceCents(card.histLowCents, card.currency)}${dateStr ? `（${dateStr}）` : ''}${badge}`
  } else if (card.seenLowCents !== null) {
    lowLine = `${formatPriceCents(card.seenLowCents, card.currency)}（本地追踪最低）`
  } else {
    lowLine = '暂无史低数据'
  }

  let footerNote = ''
  if (!card.isFree) {
    if (card.itadError) {
      footerNote = `提示：ITAD 史低查询暂时不可用（${card.itadError}），已降级显示 Steam 现价。`
    } else if (!card.itadConfigured) {
      footerNote = '提示：在插件配置填写免费 IsThereAnyDeal API Key 可解锁完整历史最低价。'
    }
  }

  const mdLines = [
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
  ]

  const plainLines = [
    `${card.name} (AppID ${card.appid} · ${card.country})`,
    `现价：${plainPriceLine}`,
    `史低：${lowLine}`,
    `链接：${card.storeUrl}`,
    ...(footerNote ? [footerNote] : []),
  ]

  if (card.isFree) {
    return { markdown: { content: mdLines.join('\n') }, text: plainLines.join('\n') }
  }

  const primaryMode: SteamSubMode = card.itadConfigured ? 'hist_low' : 'any_sale'
  const primaryLabel = card.itadConfigured ? '订阅史低' : '订阅降价'
  const altMode: SteamSubMode = card.itadConfigured ? 'any_sale' : 'hist_low'
  const altLabel = card.itadConfigured ? '订阅打折' : '订阅追踪低价'

  const kb = keyboard([
    [
      button.callback(primaryLabel, `${primaryMode}:${card.appid}:${card.country}`, {
        id: 'gw_sub',
        style: 1,
      }),
      button.callback(altLabel, `${altMode}:${card.appid}:${card.country}`, {
        id: 'gw_sub_alt',
        style: 0,
      }),
      button.command('设目标价', `/steam 订阅 ${card.appid} `, { style: 0 }),
    ],
  ])

  return { markdown: { content: mdLines.join('\n') }, text: plainLines.join('\n'), keyboard: kb }
}

export function buildSteamSubListMessage(
  subs: readonly SteamSubscription[],
  cacheMap: ReadonlyMap<string, SteamGameRecord>,
): string {
  if (subs.length === 0) {
    return '当前会话还没有 Steam 降价订阅。\n发送 `/steam 订阅 <游戏名|AppID> [目标价|史低|打折]` 即可添加。'
  }
  const lines = [`Steam 降价订阅列表（共 ${subs.length} 个）：`]
  subs.forEach((sub, idx) => {
    const cached = cacheMap.get(`${sub.country}:${sub.appid}`)
    const curCurrency = cached?.currency ?? countryCurrency(sub.country)
    const rule = formatSteamSubMode(sub.mode, sub.targetCents, curCurrency)
    const curPrice =
      cached && cached.priceCents !== null
        ? cached.discountPct > 0
          ? `${formatPriceCents(cached.priceCents, cached.currency)} (-${cached.discountPct}%)`
          : formatPriceCents(cached.priceCents, cached.currency)
        : '待轮询'
    const pausedTag = sub.paused ? ' [已暂停]' : ''
    lines.push(`${idx + 1}. ${sub.gameName} (${sub.appid}) · 条件：${rule} · 现价：${curPrice}${pausedTag}`)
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

  const plain = [
    '游戏雷达 · 游戏服状态与监控',
    '/srv <别名|地址> [bedrock|steam|http|probe] — 查询实时状态',
    '/srv 订阅 <别名> <地址> [类型] [events] — 订阅监控（events: status,join,empty）',
    '/srv 退订 <别名> — 取消订阅',
    '/srv 列表 — 查看已订阅游戏服',
    `轮询间隔：${config.server_poll_minutes} 分钟 | Steam Key：${steamKeyState} | Probe：${probeState}`,
  ].join('\n')

  const kb = keyboard([
    [
      button.command('查MC服', '/srv ', { style: 1 }),
      button.command('订阅游戏服', '/srv 订阅 ', { style: 0 }),
      button.command('已订阅列表', '/srv 列表', { style: 0 }),
    ],
  ])

  return { markdown: { content: md }, text: plain, keyboard: kb }
}

export function buildServerStatusMessage(probe: ServerProbeResult, alias?: string): string {
  const title = alias ? `${alias}（${probe.address}）` : probe.address
  const icon = probe.online ? '🟢 在线' : '🔴 离线'
  const lines = [`游戏服状态：${title}`, `类型：${serverTypeLabel(probe.serverType)} ｜ 状态：${icon}`]

  if (probe.online) {
    if (probe.playersOnline !== null) {
      const cap = probe.playersMax !== null ? `${probe.playersOnline}/${probe.playersMax}` : `${probe.playersOnline}`
      lines.push(`在线人数：${cap} 人`)
    }
    if (probe.samplePlayers.length > 0) {
      lines.push(`在线玩家：${probe.samplePlayers.slice(0, 12).join('、')}`)
    }
    if (probe.map) lines.push(`当前地图：${probe.map}`)
    if (probe.version) lines.push(`版本：${probe.version}`)
    if (probe.motd) lines.push(`简介：${probe.motd.slice(0, 160)}`)
    if (probe.httpStatus !== null && probe.serverType === 'http') {
      lines.push(`HTTP 状态：${probe.httpStatus}`)
    }
    if (probe.latencyMs !== null) lines.push(`探测耗时：${probe.latencyMs} ms`)
    if (probe.note) lines.push(`提示：${probe.note}`)
  } else {
    if (probe.error) lines.push(`详情：${probe.error}`)
  }

  return lines.join('\n')
}

export function buildServerSubListMessage(
  subs: readonly ServerSubscription[],
  stateMap: ReadonlyMap<string, ServerStateRecord>,
): string {
  if (subs.length === 0) {
    return '当前会话还没有订阅任何游戏服。\n发送 `/srv 订阅 <别名> <地址> [类型] [status,join,empty]` 即可添加。'
  }
  const lines = [`已订阅游戏服列表（共 ${subs.length} 个）：`]
  subs.forEach((sub, idx) => {
    const st = stateMap.get(sub.probeKey)
    const statusStr = !st
      ? '⚪ 待探测'
      : st.online
        ? st.playersOnline !== null
          ? `🟢 ${st.playersOnline}${st.playersMax !== null ? `/${st.playersMax}` : ''}人`
          : '🟢 在线'
        : '🔴 离线'
    const pausedTag = sub.paused ? ' [已暂停]' : ''
    lines.push(
      `${idx + 1}. ${sub.alias} [${serverTypeLabel(sub.serverType)}] ${sub.address} · ${statusStr} · 监控：${sub.events.join(',')}${pausedTag}`,
    )
  })
  lines.push('发送 `/srv <别名>` 可随时查实时状态，`/srv 退订 <别名>` 可取消监控。')
  return lines.join('\n')
}
