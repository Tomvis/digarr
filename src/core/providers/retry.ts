import pRetry, { AbortError } from 'p-retry'
import { redactSecrets } from '@/core/validation'

export { redactSecrets } from '@/core/validation'

export type RetriableFetchOptions = {
  /** Max retry attempts on top of the initial call. */
  retries?: number
  /** Exponential backoff base multiplier. */
  factor?: number
  /** Initial delay in ms (doubled each attempt by `factor`). */
  minTimeout?: number
  /** Upper bound on per-attempt delay. */
  maxTimeout?: number
  /**
   * Time limit in ms for one attempt, until the response headers arrive. A timed-out
   * attempt is retried like any other transient failure.
   */
  attemptTimeoutMs?: number
  /**
   * Optional label recorded in the returned metadata so callers can include
   * provider context in job logs without re-implementing the retry accounting.
   */
  providerLabel?: string
  /**
   * If set, invoked with the final AbortController just before the AbortError
   * path is taken. Unused by current callers but keeps the API flexible.
   */
  onAbort?: () => void
}

const MAX_RETRY_AFTER_MS = 30_000

const DEFAULTS: Required<Pick<RetriableFetchOptions, 'retries' | 'factor' | 'minTimeout'>> = {
  retries: 3,
  factor: 2,
  minTimeout: 1000,
}

/**
 * Wrap `fetch` with retry + exponential backoff that honours upstream
 * `Retry-After` headers. 4xx responses other than 429 raise an AbortError so
 * the retry loop stops immediately — there is nothing the retry can do about a
 * bad API key or a malformed request.
 *
 * `options.attemptTimeoutMs` limits one attempt, which is then retried.
 * `init.signal` is the caller's deadline for the whole call, including reading
 * the body, and ends the loop. Use `overallTimeoutMsFor` to size that deadline,
 * or the first slow attempt uses it up and no retry runs.
 *
 * Returns the successful `Response`; the caller still owns body parsing and
 * downstream error mapping.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: RetriableFetchOptions = {},
): Promise<Response> {
  const retries = options.retries ?? DEFAULTS.retries
  const factor = options.factor ?? DEFAULTS.factor
  const minTimeout = options.minTimeout ?? DEFAULTS.minTimeout
  const maxTimeout = options.maxTimeout
  const attemptTimeoutMs = options.attemptTimeoutMs
  const callerSignal = init.signal ?? undefined
  const secrets = requestSecrets(url, init)

  return pRetry(
    async () => {
      const attemptController = attemptTimeoutMs != null ? new AbortController() : undefined
      const attemptTimer =
        attemptController && attemptTimeoutMs != null
          ? setTimeout(() => attemptController.abort(), attemptTimeoutMs)
          : undefined
      const signal = attemptController
        ? callerSignal
          ? AbortSignal.any([callerSignal, attemptController.signal])
          : attemptController.signal
        : init.signal

      try {
        let res: Response
        try {
          res = await fetch(url, { ...init, signal })
        } catch (err) {
          // Retry when only this attempt's timer fired. A caller-side abort
          // (deadline or cancellation) must not loop; re-raise it as AbortError
          // so p-retry bails immediately.
          if (isAbortError(err)) {
            if (attemptController?.signal.aborted && !callerSignal?.aborted) {
              throw new Error(`attempt timed out after ${attemptTimeoutMs}ms`)
            }
            throw new AbortError((err as Error).message || 'aborted')
          }
          // Transient network errors bubble up and p-retry will retry them.
          throw err instanceof Error ? err : new Error(String(err))
        }

        // The Retry-After wait follows the caller's signal only, so this attempt's
        // timer cannot turn a retriable 429 into a final failure.
        return await handleResponse(res, maxTimeout, secrets, callerSignal)
      } finally {
        clearTimeout(attemptTimer)
      }
    },
    {
      retries,
      factor,
      minTimeout,
      signal: callerSignal,
      ...(maxTimeout ? { maxTimeout } : {}),
    },
  )
}

/** Deadline for the whole call: every attempt plus the backoff between them. */
export function overallTimeoutMsFor(
  attemptTimeoutMs: number,
  retries: number = DEFAULTS.retries,
  minTimeout: number = DEFAULTS.minTimeout,
  factor: number = DEFAULTS.factor,
): number {
  let backoff = 0
  for (let i = 0; i < retries; i++) backoff += minTimeout * factor ** i
  return attemptTimeoutMs * (retries + 1) + backoff
}

/**
 * Map one settled `Response` onto the retry contract: 5xx and 429 throw plain
 * Errors (retriable), other 4xx throw AbortError (terminal).
 */
async function handleResponse(
  res: Response,
  maxTimeout: number | undefined,
  secrets: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Response> {
  if (res.status === 429) {
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'))
    if (retryAfter && retryAfter > 0) {
      // Consume any pending body to avoid leaked connections.
      await res.arrayBuffer().catch(() => undefined)
      await delay(
        Math.min(retryAfter * 1000, maxTimeout ?? MAX_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS),
        signal,
      )
    }
    throw new Error(`rate limited (${res.status})`)
  }

  if (res.status >= 500 && res.status <= 599) {
    const snippet = await errorBodySnippet(res, secrets)
    throw new Error(`upstream ${res.status}${snippet ? `: ${snippet}` : ''}`)
  }

  if (!res.ok) {
    // 4xx (not 429): give up, but keep the body - a bare status code
    // ("client error 404") gives users nothing to act on, while provider
    // bodies name the missing model or malformed field.
    const snippet = await errorBodySnippet(res, secrets)
    throw new AbortError(`client error ${res.status}${snippet ? `: ${snippet}` : ''}`)
  }

  return res
}

/**
 * `Retry-After` is either a non-negative integer (seconds) or an HTTP-date.
 * We only handle the integer form - HTTP-dates are rare for API providers and
 * we fall back to the exponential backoff when we cannot parse.
 */
function parseRetryAfter(raw: string | null): number | null {
  if (!raw) return null
  const seconds = Number.parseInt(raw, 10)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  return null
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(new AbortError('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

const CREDENTIAL_NAME_RE = /auth|key|token|secret|sig/i

/** Credential values this request sends, so an echoing error body can be scrubbed exactly. */
function requestSecrets(url: string, init: RequestInit): string[] {
  const out: string[] = []
  for (const [name, value] of new Headers(init.headers)) {
    if (CREDENTIAL_NAME_RE.test(name)) out.push(value, value.replace(/^(?:Bearer|Basic)\s+/i, ''))
  }
  try {
    for (const [name, value] of new URL(url).searchParams) {
      if (CREDENTIAL_NAME_RE.test(name)) out.push(value)
    }
  } catch {
    // relative or invalid URL: fetch will reject it anyway
  }
  return out
}

/**
 * Read an error response body as a single-line snippet, capped for logs.
 * Snippets end up in thrown error messages that routes may echo to clients,
 * so credential-shaped substrings are redacted first.
 */
async function errorBodySnippet(res: Response, secrets: readonly string[]): Promise<string> {
  const text = await res.text().catch(() => '')
  return redactSecrets(text.replace(/\s+/g, ' ').trim(), secrets).slice(0, 200)
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  return name === 'AbortError' || name === 'TimeoutError'
}

export { AbortError }
