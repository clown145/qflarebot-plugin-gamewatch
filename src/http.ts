import type { PluginContext } from '@qqbot/sdk'
import {
  clampInt,
  createAbortError,
  DEFAULT_CONFIG,
  MAX_PUSH_FAILURES,
  throwIfAborted,
  type ChatScene,
  type Config,
  type SubrequestBudget,
} from './types.js'

export async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {})
}

export async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return (await res.text()).slice(0, maxBytes)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const take = Math.min(value.byteLength, maxBytes - total)
      chunks.push(take < value.byteLength ? value.subarray(0, take) : value)
      total += take
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

/** 带超时的 fetch 封装，同时传播外部 AbortSignal（如 Agent 工具取消/超时） */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  throwIfAborted(externalSignal)
  const safeTimeout = clampInt(timeoutMs, DEFAULT_CONFIG.request_timeout_ms, 1500, 15000)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`请求超时（>${safeTimeout}ms）`))
  }, safeTimeout)

  const onExternalAbort = () => controller.abort(createAbortError(externalSignal?.reason))
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err) {
    if (externalSignal?.aborted) throw createAbortError(externalSignal.reason)
    if (timedOut) throw new Error(`请求超时（>${safeTimeout}ms）`)
    throw err
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

type FetchJsonResult<T> =
  | { ok: true; status: number; data: T; latencyMs: number }
  | { ok: false; status: number | null; error: string; latencyMs: number }

/** 统一 JSON 请求封装：自动传播 AbortSignal、释放非 2xx 响应体、可选响应体字节上限 */
export async function fetchJson<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    redirect?: RequestInit['redirect']
    timeoutMs: number
    signal?: AbortSignal
    maxBytes?: number
    label: string
  },
): Promise<FetchJsonResult<T>> {
  throwIfAborted(options.signal)
  const start = Date.now()
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: options.method ?? 'GET',
        headers: { accept: 'application/json', ...options.headers },
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.redirect ? { redirect: options.redirect } : {}),
      },
      options.timeoutMs,
      options.signal,
    )
    const latencyMs = Date.now() - start
    if (!res.ok) {
      await cancelBody(res)
      return { ok: false, status: res.status, error: `${options.label} HTTP ${res.status}`, latencyMs }
    }
    const data = options.maxBytes
      ? (JSON.parse(await readBoundedText(res, options.maxBytes)) as T)
      : ((await res.json()) as T)
    return { ok: true, status: res.status, data, latencyMs }
  } catch (err) {
    if (options.signal?.aborted) throw createAbortError(options.signal.reason)
    return {
      ok: false,
      status: null,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - start,
    }
  }
}

interface AlertDispatchItem {
  subKey: string
  scene: ChatScene
  targetId: string
  failCount: number
  message: string
  logMeta?: Record<string, unknown>
}

interface AlertDispatchOutcome<T extends AlertDispatchItem> {
  item: T
  ok: boolean
  nextFailCount: number
  shouldPause: boolean
}

/** 统一主动推送批量调度：受 SubrequestBudget 推送上限保护，连续失败 5 次自动标记暂停并记录告警日志 */
export async function sendAlertBatch<T extends AlertDispatchItem>(
  ctx: Pick<PluginContext<Config>, 'api' | 'logger'>,
  items: readonly T[],
  budget: SubrequestBudget,
  warnLabel: string,
): Promise<{
  outcomes: Array<AlertDispatchOutcome<T>>
  sent: number
  paused: number
  deferred: number
}> {
  const outcomes: Array<AlertDispatchOutcome<T>> = []
  let sent = 0
  let paused = 0
  let deferred = 0

  for (const item of items) {
    // 每次主动推送预留 2 个子请求（sendMessage 含潜在 token 刷新）
    if (!budget.tryReserveSend(2)) {
      deferred += 1
      continue
    }

    let ok = false
    let errorDetail: string | undefined
    try {
      const res = await ctx.api.sendMessage({ scene: item.scene, id: item.targetId }, item.message)
      ok = res.ok
      if (!res.ok) errorDetail = res.error ?? `HTTP ${res.status}`
    } catch (err) {
      errorDetail = err instanceof Error ? err.message : String(err)
    }

    if (ok) {
      sent += 1
      outcomes.push({ item, ok: true, nextFailCount: 0, shouldPause: false })
    } else {
      const nextFailCount = item.failCount + 1
      const shouldPause = nextFailCount >= MAX_PUSH_FAILURES
      outcomes.push({ item, ok: false, nextFailCount, shouldPause })
      if (shouldPause) {
        paused += 1
        ctx.logger.warn(`${warnLabel}连续推送失败达到上限，已自动暂停`, {
          subKey: item.subKey,
          scene: item.scene,
          targetId: item.targetId,
          failCount: nextFailCount,
          error: errorDetail,
          ...item.logMeta,
        })
      }
    }
  }

  return { outcomes, sent, paused, deferred }
}
