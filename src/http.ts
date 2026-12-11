import type { PluginContext } from '@qqbot/sdk'
import {
  createAbortError,
  MAX_PUSH_FAILURES,
  throwIfAborted,
  type ChatScene,
  type Config,
  type SubrequestBudget,
} from './types.js'

const DEFAULT_MAX_JSON_BYTES = 1024 * 1024

export async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {})
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  throwIfAborted(signal)
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason instanceof Error ? signal.reason : createAbortError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  void promise.catch(() => {})
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

/** 按字节上限读取响应体，并在读取全过程响应 AbortSignal/超时立即取消流并抛错 */
export async function readBoundedText(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  const reader = res.body?.getReader()
  if (!reader) {
    const text = await raceWithAbort(res.text(), signal)
    throwIfAborted(signal)
    return text.slice(0, maxBytes)
  }

  const chunks: Uint8Array[] = []
  let total = 0
  let onAbort: (() => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => {})
          reject(signal.reason instanceof Error ? signal.reason : createAbortError(signal.reason))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : null

  try {
    while (total < maxBytes) {
      throwIfAborted(signal)
      const readPromise = reader.read()
      if (abortPromise) void readPromise.catch(() => {})
      const { done, value } = abortPromise ? await Promise.race([readPromise, abortPromise]) : await readPromise
      if (done) break
      if (!value) continue
      const take = Math.min(value.byteLength, maxBytes - total)
      chunks.push(take < value.byteLength ? value.subarray(0, take) : value)
      total += take
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
  }

  throwIfAborted(signal)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

/**
 * 作用域化的带超时 fetch 封装：
 * 计时器与外部 AbortSignal 绑定会持续保持到 `consume(res, signal)` 完整消费/释放响应体后才清理，
 * 彻底防止慢速响应体（tarpit）或读取中途取消逃脱超时与中止保护。
 */
export async function withFetchTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  consume: (res: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  throwIfAborted(externalSignal)
  const safeTimeout = Math.max(1, Math.min(15_000, Math.trunc(timeoutMs)))
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`请求超时（>${safeTimeout}ms）`))
  }, safeTimeout)

  const onExternalAbort = () => controller.abort(createAbortError(externalSignal?.reason))
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  let res: Response | undefined
  try {
    res = await fetch(url, { ...init, signal: controller.signal })
    const out = await consume(res, controller.signal)
    if (externalSignal?.aborted) throw createAbortError(externalSignal.reason)
    if (timedOut) throw new Error(`请求超时（>${safeTimeout}ms）`)
    return out
  } catch (err) {
    if (res) await cancelBody(res)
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

/** 统一 JSON 请求封装：超时与 AbortSignal 贯穿连接与响应体读取，自动释放非 2xx 响应体 */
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
    return await withFetchTimeout(
      url,
      {
        method: options.method ?? 'GET',
        headers: { accept: 'application/json', ...options.headers },
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.redirect ? { redirect: options.redirect } : {}),
      },
      options.timeoutMs,
      options.signal,
      async (res, bodySignal) => {
        if (!res.ok) {
          await cancelBody(res)
          return {
            ok: false as const,
            status: res.status,
            error: `${options.label} HTTP ${res.status}`,
            latencyMs: Date.now() - start,
          }
        }
        const text = await readBoundedText(res, options.maxBytes ?? DEFAULT_MAX_JSON_BYTES, bodySignal)
        throwIfAborted(bodySignal)
        return {
          ok: true as const,
          status: res.status,
          data: JSON.parse(text) as T,
          latencyMs: Date.now() - start,
        }
      },
    )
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
