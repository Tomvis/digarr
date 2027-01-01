import { debuglog } from 'node:util'
import PQueue from 'p-queue'
import { z } from 'zod'
import { envConfig } from '@/config/env'
import { sleep } from '@/core/sleep'
import { errMsg } from '@/core/validation'
import { VERSION } from '@/version'
import {
  getMusicBrainzCacheStore,
  type MusicBrainzCacheEntry,
  type MusicBrainzCacheHit,
  type MusicBrainzCacheKind,
  type MusicBrainzCacheStore,
} from './musicbrainz-cache'
import { isSpecialPurposeArtist } from './musicbrainz-special-purpose'
import {
  CATALOG_REFRESH_PRIORITY,
  type CatalogRequestPriority,
  type ReleaseGroupCache,
  releaseGroupCache,
} from './release-group-cache'

const BASE_URL = envConfig.musicbrainzUrl
const USER_AGENT = `Digarr/${VERSION} (https://github.com/iuliandita/digarr)`

export class MusicBrainzHttpError extends Error {
  constructor(
    public status: number,
    path: string,
  ) {
    super(`MusicBrainz HTTP ${status} for ${path}`)
    this.name = 'MusicBrainzHttpError'
  }
}

export type MBArtist = {
  id: string
  name: string
  aliases?: Array<{ name: string }>
  disambiguation?: string
  'life-span'?: {
    begin?: string
    end?: string
    ended?: boolean
  }
  tags?: Array<{ name: string; count: number }>
  relations?: MBRelation[]
}

/** Extract year from MB date string ("1985", "1985-03", "1985-03-15") */
export function parseYear(dateStr?: string): number | undefined {
  if (!dateStr) return undefined
  const year = Number.parseInt(dateStr.substring(0, 4), 10)
  return Number.isNaN(year) ? undefined : year
}

export type MBRelation = {
  type: string
  direction?: 'forward' | 'backward'
  url?: { resource: string }
  // Present on artist-artist relations (inc=artist-rels): the related artist.
  artist?: { id: string; name: string; disambiguation?: string }
}

export type MBSearchResult = {
  artists: Array<{
    id: string
    name: string
    'sort-name'?: string
    aliases?: Array<{
      name?: string
      'sort-name'?: string
      locale?: string | null
      type?: string | null
      primary?: boolean | null
    }>
    disambiguation?: string
    tags?: Array<{ name: string; count: number }>
    score: number
  }>
}

export type MBReleaseGroup = {
  id: string
  title: string
  type: string
  secondaryTypes?: string[]
  firstReleaseDate?: string
  aliases?: string[]
}

function releaseGroupAliasNames(aliases: unknown): string[] {
  if (!Array.isArray(aliases)) return []
  const names = new Set<string>()
  for (const alias of aliases) {
    if (!alias || typeof alias !== 'object') continue
    for (const name of [alias.name, alias['sort-name']]) {
      if (typeof name === 'string' && name.trim() !== '') names.add(name)
    }
  }
  return [...names]
}

export type MBRecording = {
  id: string
  title: string
  isrcs?: string[]
}

export type RecordingArtistCredit = {
  recordingMbid: string
  artistMbid: string
  artistName: string
  title?: string
}

type MBRecordingLookup = {
  id: string
  title: string
  'artist-credit'?: Array<{
    artist: { id: string; name: string }
  }>
}

export type StreamingUrls = {
  spotify?: string
  youtube?: string
  appleMusic?: string
  deezer?: string
  tidal?: string
  soundcloud?: string
  bandcamp?: string
}

const STREAMING_PATTERNS: Array<[RegExp, keyof StreamingUrls]> = [
  [/spotify\.com/i, 'spotify'],
  [/music\.youtube\.com/i, 'youtube'],
  [/youtube\.com/i, 'youtube'],
  [/music\.apple\.com/i, 'appleMusic'],
  [/deezer\.com/i, 'deezer'],
  [/tidal\.com/i, 'tidal'],
  [/soundcloud\.com/i, 'soundcloud'],
  [/bandcamp\.com/i, 'bandcamp'],
]

// MusicBrainz names the paid-streaming relationship 'streaming' (Apple Music,
// Tidal); 'streaming music' is its former name.
const STREAMING_TYPES = new Set(['streaming', 'streaming music', 'free streaming'])

// iTunes Store artist pages carry the same artist ID as Apple Music, and many
// artists have only this older 'purchase for download' link.
const ITUNES_ARTIST_PATTERN =
  /^https?:\/\/itunes\.apple\.com\/(?:[a-z]{2}\/)?artist\/(?:[^/]+\/)?id(\d+)/i

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504])
// Statuses that mean "you are over the rate limit", as opposed to "upstream
// hiccupped". MusicBrainz answers a throttled request with 503, not 429.
const RATE_LIMIT_STATUSES = new Set([429, 503])
const MAX_RETRIES = 3
const BASE_BACKOFF_MS = 1000
const MAX_RETRY_AFTER_MS = 30_000
const MAX_GLOBAL_RESET_MS = 10_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export function isTransientMusicBrainzError(error: unknown): boolean {
  if (error instanceof MusicBrainzHttpError) return TRANSIENT_STATUSES.has(error.status)
  // fork: an open breaker says nothing about the artist, so callers may try again later.
  if (error instanceof MusicBrainzCircuitOpenError) return true
  return isNetworkError(error)
}

function isNetworkError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error instanceof TypeError ||
      /fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|ECONNRESET/i.test(error.message))
  )
}

const releaseGroupSearchSchema = z.object({
  count: z.number().int().nonnegative().optional(),
  'release-groups': z.array(
    z.object({
      title: z.string(),
      'artist-credit': z
        .array(
          z.object({
            name: z.string().optional(),
            artist: z.object({ id: z.string(), name: z.string() }),
          }),
        )
        .default([]),
    }),
  ),
})

// A merged MBID 301s to the surviving one; follow it only under the configured base.
function sameServiceRedirectPath(res: Response, path: string): string | null {
  if (!REDIRECT_STATUSES.has(res.status)) return null
  const location = res.headers.get('location')
  if (!location) return null
  let target: URL
  try {
    target = new URL(location, `${BASE_URL}${path}`)
  } catch {
    return null
  }
  return target.href.startsWith(`${BASE_URL}/`) ? target.href.slice(BASE_URL.length) : null
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  }
  // HTTP-date form
  const when = Date.parse(header)
  if (Number.isFinite(when)) {
    return Math.min(Math.max(when - Date.now(), 0), MAX_RETRY_AFTER_MS)
  }
  return null
}

// ---------------------------------------------------------------------------
// Rate governance
//
// MusicBrainz rate-limits per source IP, so the budget is a HOUSEHOLD budget,
// not digarr's: Lidarr, beets and Music Assistant sit behind the same WAN
// address. The old gate (`interval: 1000, intervalCap: 1`) provisioned digarr
// at 3,600 req/hr -- several times the whole allowance -- so digarr always won
// the race, drove x-ratelimit-remaining to the floor and left the *arr stack
// getting 503s.
//
// Two mechanisms, in order of importance:
//
//  1. ADAPTIVE. MusicBrainz reports its live budget on every response
//     (x-ratelimit-limit / -remaining / -reset). Above a reserve we run at the
//     configured pace; inside the reserve we ramp the pace down in proportion
//     to how deep we are; below a hard floor we hold until the window resets.
//     This is self-correcting -- digarr gives way while the *arr stack is busy
//     and takes the slack when the household is idle -- without hard-coding
//     anyone's share.
//
//  2. A CONSERVATIVE FIXED CEILING underneath it, which is what applies when
//     the headers are missing or unusable.
//
// All of this is in-memory and deliberately so: digarr is a single Node
// process, and a cross-process token bucket would be a lot of machinery for one
// container. What a restart loses is the observed budget, the consecutive
// rate-limit count and an armed circuit breaker -- i.e. a restarted digarr
// behaves as though MusicBrainz had never answered: it runs at the fixed
// conservative pace and re-learns the budget from the first response. A
// restart therefore CLEARS an armed breaker. That is accepted: the fixed
// ceiling still applies, and the breaker re-arms within `breakerThreshold`
// responses if MusicBrainz is still refusing.
// ---------------------------------------------------------------------------

/** 360 req/hr = one request every 10s, ~30% of a 1,200/hr household budget. */
const DEFAULT_MAX_RPH = 360
const DEFAULT_RESERVE_RATIO = 0.4
const DEFAULT_FLOOR_RATIO = 0.1
const DEFAULT_BREAKER_THRESHOLD = 5
const DEFAULT_BREAKER_COOLDOWN_MS = 10 * 60_000
/** Deepest low-tier slowdown, as a multiple of the base interval. */
const LOW_TIER_MAX_MULTIPLIER = 4
/** No single request is ever held longer than this, whatever a header claims. */
const MAX_ADAPTIVE_HOLD_MS = 60_000
/** An observation older than this says nothing about the budget now. */
const SNAPSHOT_STALE_MS = 5 * 60_000

export type MbRateConfig = {
  maxRph: number
  baseIntervalMs: number
  reserveRatio: number
  floorRatio: number
  breakerThreshold: number
  breakerCooldownMs: number
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * A ratio knob, where **0 is a meaningful value, not a missing one**: it is the
 * explicit "disable the adaptive tier" sentinel (see `throttleDecision`).
 *
 * This previously demanded `value > 0`, which silently swallowed a deliberate
 * `MUSICBRAINZ_RESERVE_RATIO=0` and fell back to the default -- the operator
 * saw the variable present in `docker inspect` and the tier still throttling,
 * with nothing to explain the contradiction. Rejecting out-of-range input is
 * right; treating a valid in-range value as absent is not.
 */
export function ratioOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : fallback
}

/**
 * The base pace of the shared gate, in order of precedence:
 *
 *  1. `MUSICBRAINZ_MIN_INTERVAL_MS` -- the explicit governor knob, and the more
 *     direct one; it is what the timing tests pin.
 *  2. `DIGARR_MUSICBRAINZ_INTERVAL_MS` **when a self-hosted mirror is
 *     configured**. The household-budget argument above is about MusicBrainz's
 *     *public* service, which rate-limits per source IP across every consumer
 *     behind the address. A mirror the operator runs has no such shared budget,
 *     so their configured interval governs -- including `0`, which is why this
 *     branch cannot go through `positiveOr`.
 *  3. Otherwise the interval derived from the conservative req/hr ceiling.
 */
function resolveBaseIntervalMs(derivedIntervalMs: number): number {
  const explicit = positiveOr(envConfig.musicbrainzMinIntervalMs, 0)
  if (explicit > 0) return explicit
  if (!envConfig.musicbrainzIsPublic) return envConfig.musicbrainzIntervalMs
  return derivedIntervalMs
}

function resolveMbRateConfig(): MbRateConfig {
  const maxRph = positiveOr(envConfig.musicbrainzMaxRph, DEFAULT_MAX_RPH)
  const derivedIntervalMs = Math.round(3_600_000 / maxRph)
  const reserveRatio = ratioOr(envConfig.musicbrainzReserveRatio, DEFAULT_RESERVE_RATIO)
  return {
    maxRph,
    baseIntervalMs: resolveBaseIntervalMs(derivedIntervalMs),
    reserveRatio,
    // The floor can never sit above the reserve, or the low tier vanishes.
    floorRatio: Math.min(
      ratioOr(envConfig.musicbrainzFloorRatio, DEFAULT_FLOOR_RATIO),
      reserveRatio,
    ),
    breakerThreshold: positiveOr(envConfig.musicbrainzBreakerThreshold, DEFAULT_BREAKER_THRESHOLD),
    breakerCooldownMs: positiveOr(
      envConfig.musicbrainzBreakerCooldownMs,
      DEFAULT_BREAKER_COOLDOWN_MS,
    ),
  }
}

export const mbRateConfig: MbRateConfig = resolveMbRateConfig()

export type RateLimitSnapshot = {
  limit: number
  remaining: number
  /** Epoch ms at which the window resets; equal to observedAtMs when unknown. */
  resetAtMs: number
  zone: string | null
  observedAtMs: number
}

function parseResetAtMs(raw: string | null, nowMs: number): number {
  if (raw === null || raw.trim() === '') return nowMs
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return nowMs
  // MusicBrainz sends an epoch in seconds. Some gateways send a delta instead;
  // a value this small cannot be an epoch, so treat it as seconds-from-now.
  return value < 1_000_000 ? nowMs + value * 1000 : value * 1000
}

/**
 * Read MusicBrainz's rate-limit headers off a response.
 *
 * MusicBrainz answers with whichever bucket is closest to exhaustion, so
 * `limit` is NOT a constant: a per-IP zone (limit ~400 over a few seconds) and
 * a shared `x-ratelimit-zone: global` bucket (limit ~15) both appear in
 * practice, and the global zone's `remaining` moves with worldwide traffic
 * rather than ours. That is fine, and in fact the point -- the binding
 * constraint is exactly what we should be pacing against.
 *
 * Returns null when the headers are absent or unusable, so "no budget known"
 * is never confused with "budget exhausted".
 */
export function parseRateLimitHeaders(headers: Headers, nowMs: number): RateLimitSnapshot | null {
  const rawLimit = headers.get('x-ratelimit-limit')
  const rawRemaining = headers.get('x-ratelimit-remaining')
  if (rawLimit === null || rawRemaining === null) return null

  const limit = Number(rawLimit)
  const remaining = Number(rawRemaining)
  if (!Number.isFinite(limit) || limit <= 0) return null
  if (!Number.isFinite(remaining)) return null

  return {
    limit,
    // A negative remaining means we are already over; it is not a credit.
    remaining: Math.max(0, remaining),
    resetAtMs: parseResetAtMs(headers.get('x-ratelimit-reset'), nowMs),
    zone: headers.get('x-ratelimit-zone'),
    observedAtMs: nowMs,
  }
}

export type RateLimitTier = 'unknown' | 'normal' | 'low' | 'floor'

export type ThrottleDecision = {
  tier: RateLimitTier
  /** Extra milliseconds to hold inside the rate gate, on top of the base interval. */
  holdMs: number
  /** Human-readable, used for logs and for the schedulers' skip message. */
  reason: string
}

/**
 * Decide how hard to yield, given the last budget MusicBrainz reported.
 *
 * Pure, so the tiers can be asserted in milliseconds rather than inferred from
 * call counts.
 */
export function throttleDecision(
  snapshot: RateLimitSnapshot | null,
  nowMs: number,
  config: MbRateConfig = mbRateConfig,
): ThrottleDecision {
  // reserveRatio 0 disables adaptive throttling outright. Short-circuit rather
  // than letting `fraction >= 0` fall through: the arithmetic would land on
  // 'normal' for every ordinary reading anyway, but a NEGATIVE remaining (which
  // MusicBrainz does emit) would skip past it into the floor tier and hold for
  // up to a minute -- the exact behaviour the operator switched off.
  if (config.reserveRatio === 0) {
    return { tier: 'normal', holdMs: 0, reason: 'adaptive throttling disabled (reserveRatio=0)' }
  }

  const maxLowHoldMs = Math.round((LOW_TIER_MAX_MULTIPLIER - 1) * config.baseIntervalMs)

  if (!snapshot) {
    return { tier: 'unknown', holdMs: 0, reason: 'no rate-limit headers seen yet' }
  }
  if (nowMs - snapshot.observedAtMs > SNAPSHOT_STALE_MS) {
    // Never let one old floor reading pin traffic to the floor forever.
    return { tier: 'unknown', holdMs: 0, reason: 'last rate-limit observation is stale' }
  }

  const fraction = snapshot.remaining / snapshot.limit
  const budgetText = `${snapshot.remaining}/${snapshot.limit}`
  const pct = Math.round(fraction * 100)

  if (fraction >= config.reserveRatio) {
    return { tier: 'normal', holdMs: 0, reason: `budget healthy (${budgetText}, ${pct}%)` }
  }

  if (fraction >= config.floorRatio) {
    // Ramp rather than step, so the slowdown is proportional to the pressure
    // and there is no cliff at the reserve boundary.
    const span = config.reserveRatio - config.floorRatio
    const depth = span > 0 ? (config.reserveRatio - fraction) / span : 1
    const holdMs = Math.round(Math.min(Math.max(depth, 0), 1) * maxLowHoldMs)
    return { tier: 'low', holdMs, reason: `budget low (${budgetText}, ${pct}%)` }
  }

  // Below the hard floor: hold until MusicBrainz's window resets, but never
  // less than the deepest low-tier hold (the reset is often only a second or
  // two away, and yielding for 1s while sitting at 2% is not yielding at all),
  // and never more than MAX_ADAPTIVE_HOLD_MS so a bogus header cannot wedge
  // the client.
  const untilResetMs = snapshot.resetAtMs - nowMs
  const holdMs = Math.min(Math.max(untilResetMs, maxLowHoldMs), MAX_ADAPTIVE_HOLD_MS)
  const resetsInSec = Math.max(0, Math.ceil(untilResetMs / 1000))
  return {
    tier: 'floor',
    holdMs,
    reason: `budget depleted (${budgetText}), window resets in ${resetsInSec}s`,
  }
}

// Single shared rate gate. Every subsystem (pipeline, library sync, discovery
// modes, routes) funnels through this one queue so concurrent runs can't sum
// past the ceiling. The interval is the FIXED floor of protection; the adaptive
// hold below stacks on top of it.
function globalResetDelayMs(headers: Headers): number {
  const reset = headers.get('x-ratelimit-reset')
  if (!reset || !/^\d+$/.test(reset)) return 0
  const delay = Number(reset) * 1000 - Date.now()
  return Math.min(Math.max(0, delay), MAX_GLOBAL_RESET_MS)
}

// The window slides (strict), so two calls never start less than one interval
// apart. With a fixed window, a call that started late in its window (after a
// slow response) could be followed as soon as the next window opened.
const sharedQueue = new PQueue({
  concurrency: 1,
  interval: mbRateConfig.baseIntervalMs,
  intervalCap: 1,
  strict: mbRateConfig.baseIntervalMs > 0,
})

// Latest budget MusicBrainz reported, shared by every client instance.
let budget: RateLimitSnapshot | null = null
let lastLoggedTier: RateLimitTier = 'unknown'

/** The live budget, for diagnostics and for the schedulers. */
export function musicBrainzRateLimitSnapshot(): RateLimitSnapshot | null {
  return budget
}

// Shared rate-limit cooldown. A 429/503 is MusicBrainz telling the whole client
// it is over the limit, not just the one request that happened to be in flight.
// Every request issued while a cooldown is active waits it out before it may
// enter the rate gate, so a storm cannot be kept alive by sibling calls (e.g.
// the library reconciler fans getReleaseGroups out over every MB candidate).
// It is a plain timestamp rather than queue.pause() so it is self-healing: a
// lost timer cannot wedge MB traffic permanently.
let cooldownUntil = 0

// Circuit breaker, layered on the same timestamp. `cooldownUntil` on its own
// only ever holds seconds, which is worth waiting out in place. A breaker-
// length cooldown is minutes, which is NOT: parking a whole library sync for
// ten minutes inside waitOutCooldown would be its own outage. So `breakerUntil`
// marks a cooldown that requests fail fast against instead of waiting on.
let consecutiveRateLimited = 0
let breakerUntil = 0

export class MusicBrainzCircuitOpenError extends Error {
  readonly retryAtMs: number
  constructor(retryAtMs: number) {
    const seconds = Math.max(0, Math.ceil((retryAtMs - Date.now()) / 1000))
    super(
      `MusicBrainz circuit breaker open for another ${seconds}s (too many consecutive rate-limited responses)`,
    )
    this.name = 'MusicBrainzCircuitOpenError'
    this.retryAtMs = retryAtMs
  }
}

function armCooldown(untilMs: number): void {
  cooldownUntil = Math.max(cooldownUntil, untilMs)
}

/** Arm the long cooldown. Returns nothing; callers check `breakerUntil`. */
function armBreaker(nowMs: number): void {
  const until = nowMs + mbRateConfig.breakerCooldownMs
  armCooldown(until)
  breakerUntil = Math.max(breakerUntil, until)
  // Reset the counter so the breaker re-arms only after another full run of
  // rate-limited responses once this cooldown expires.
  consecutiveRateLimited = 0
  console.warn(
    `[musicbrainz] circuit breaker armed: ${mbRateConfig.breakerThreshold} consecutive rate-limited responses; holding all MusicBrainz traffic for ${Math.round(mbRateConfig.breakerCooldownMs / 60_000)}m`,
  )
}

/** Count a 429/503. Returns true when this one armed the breaker. */
function noteRateLimited(nowMs: number): boolean {
  consecutiveRateLimited += 1
  if (consecutiveRateLimited < mbRateConfig.breakerThreshold) return false
  armBreaker(nowMs)
  return true
}

function noteRequestSucceeded(): void {
  consecutiveRateLimited = 0
}

async function waitOutCooldown(): Promise<void> {
  let remaining = cooldownUntil - Date.now()
  while (remaining > 0) {
    await sleep(Math.ceil(Math.min(remaining, MAX_RETRY_AFTER_MS)))
    remaining = cooldownUntil - Date.now()
  }
}

/** Hold inside the rate gate for as long as the live budget says we should. */
async function applyAdaptiveHold(): Promise<void> {
  const decision = throttleDecision(budget, Date.now())
  if (decision.holdMs <= 0) {
    lastLoggedTier = decision.tier
    return
  }
  // Log the transition only, not every request: a depleted budget would
  // otherwise produce one warning per call for as long as it lasts.
  if (decision.tier !== lastLoggedTier) {
    console.warn(
      `[musicbrainz] yielding to the shared rate limit: ${decision.reason}; holding ${decision.holdMs}ms between requests`,
    )
    lastLoggedTier = decision.tier
  }
  await sleep(decision.holdMs)
}

/**
 * Why background work should not start right now, or null when it may.
 *
 * Consumed by the library schedulers: starting a long MusicBrainz-heavy job
 * against an exhausted budget can only produce `leaving unreconciled` rows
 * while pushing the shared household budget further down.
 */
export function musicBrainzDeferralReason(nowMs: number = Date.now()): string | null {
  const breakerRemainingMs = breakerUntil - nowMs
  if (breakerRemainingMs > 0) {
    return `MusicBrainz circuit breaker armed for another ${Math.ceil(breakerRemainingMs / 60_000)}m`
  }
  const decision = throttleDecision(budget, nowMs)
  if (decision.tier === 'floor') return `MusicBrainz ${decision.reason}`
  return null
}

// Successful GET responses, shared by every client. Library syncs (each
// source, each user, every 6h) and pipeline runs re-request the same artists
// and release-group lists constantly; on a WAN IP shared with beets/Lidarr/MA
// that repetition was the main source of 503s and breaker trips. Raw text is
// stored so callers can never mutate a cached object. Bounded FIFO; off under
// test so fetch mocks keep seeing every call.
const RESPONSE_CACHE_TTL_MS = Number(process.env.MUSICBRAINZ_CACHE_TTL_HOURS ?? 24) * 3_600_000
const RESPONSE_CACHE_MAX = 5000
const responseCache = new Map<string, { at: number; text: string }>()
const responseCacheEnabled = process.env.NODE_ENV !== 'test' && RESPONSE_CACHE_TTL_MS > 0

function cachedResponse(path: string): string | undefined {
  if (!responseCacheEnabled) return undefined
  const hit = responseCache.get(path)
  if (!hit) return undefined
  if (Date.now() - hit.at > RESPONSE_CACHE_TTL_MS) {
    responseCache.delete(path)
    return undefined
  }
  return hit.text
}

function cacheResponse(path: string, text: string): void {
  if (!responseCacheEnabled) return
  responseCache.delete(path)
  responseCache.set(path, { at: Date.now(), text })
  if (responseCache.size > RESPONSE_CACHE_MAX) {
    const oldest = responseCache.keys().next().value
    if (oldest !== undefined) responseCache.delete(oldest)
  }
}

// Test-only reset; all of the above is module state shared by every client, so
// it would otherwise leak across tests (and across a rewound fake clock).
export function resetMusicBrainzRateLimitForTests(): void {
  responseCache.clear()
  cooldownUntil = 0
  breakerUntil = 0
  consecutiveRateLimited = 0
  budget = null
  lastLoggedTier = 'unknown'
  lastGlobalLimit = -Infinity
  extraIntervalMs = 0
}

const GLOBAL_WINDOW_MS = 30_000
const MAX_EXTRA_INTERVAL_MS = 4000
let lastGlobalLimit = -Infinity
let extraIntervalMs = 0

export function isMusicBrainzThrottled(): boolean {
  return extraIntervalMs > 0 && Date.now() - lastGlobalLimit < GLOBAL_WINDOW_MS
}

function paceQueue(startedAt: number, response?: Response) {
  if (!isMusicBrainzThrottled()) extraIntervalMs = 0
  if (response?.status === 503 && response.headers.get('x-ratelimit-zone') === 'global') {
    if (Date.now() - lastGlobalLimit < GLOBAL_WINDOW_MS) {
      extraIntervalMs = Math.min(MAX_EXTRA_INTERVAL_MS, extraIntervalMs + 1000)
    }
    lastGlobalLimit = Date.now()
  } else if (response?.ok) {
    extraIntervalMs = Math.max(0, extraIntervalMs - 500)
  }
  if (!extraIntervalMs) return

  // Pause before p-queue picks the next task so priority changes still take effect.
  const remaining = startedAt + mbRateConfig.baseIntervalMs + extraIntervalMs - Date.now()
  if (remaining > 0) {
    sharedQueue.pause()
    setTimeout(() => sharedQueue.start(), Math.min(remaining, 2_147_483_647))
  }
}

const debug = debuglog('musicbrainz')
let pending = 0
let recovered = 0
let failed = 0
let globalResponses = 0
let summaryTimer: ReturnType<typeof setTimeout> | undefined

function scheduleSummary() {
  if (summaryTimer) return
  summaryTimer = setTimeout(() => {
    console.info(
      `[musicbrainz] Global throttling: ${globalResponses} HTTP 503 responses, ${recovered} recovered, ${failed} failed, ${pending} pending`,
    )
    recovered = 0
    failed = 0
    globalResponses = 0
    summaryTimer = undefined
  }, GLOBAL_WINDOW_MS)
  summaryTimer.unref()
}

const DEFAULT_RELEASE_TYPES = ['album', 'ep', 'single'] as const

// p-queue runs higher numbers first, with badge refreshes between interactive and background work.
export type MusicBrainzPriority = 'interactive' | 'background'
const QUEUE_PRIORITY = { ...CATALOG_REFRESH_PRIORITY, interactive: 2 }
let nextCatalogRequestId = 0

export function createMusicBrainzClient(
  options: {
    releaseGroupCache?: ReleaseGroupCache
    cacheStore?: MusicBrainzCacheStore
    priority?: MusicBrainzPriority
  } = {},
) {
  const cache = options.releaseGroupCache ?? releaseGroupCache
  const queue = sharedQueue
  const priority = QUEUE_PRIORITY[options.priority ?? 'interactive']
  // Resolved per call: module-level clients are built before startup installs the DB store.
  const store = () => options.cacheStore ?? getMusicBrainzCacheStore()

  // The persistent cache is an optimisation; a DB hiccup must not fail a lookup.
  async function readCache(key: string): Promise<MusicBrainzCacheHit | null> {
    try {
      return await store().get(key)
    } catch (err) {
      console.warn(`[musicbrainz] cache read failed for ${key}: ${errMsg(err)}`)
      return null
    }
  }

  async function writeCache(
    key: string,
    kind: MusicBrainzCacheKind,
    entry: MusicBrainzCacheEntry,
  ): Promise<void> {
    try {
      await store().set(key, kind, entry)
    } catch (err) {
      console.warn(`[musicbrainz] cache write failed for ${key}: ${errMsg(err)}`)
    }
  }

  async function cachedRequest<T>(
    kind: MusicBrainzCacheKind,
    path: string,
    {
      bypassCache = false,
      signal,
      shouldCache = () => true,
    }: {
      bypassCache?: boolean
      signal?: AbortSignal
      shouldCache?: (body: T) => boolean
    } = {},
  ): Promise<T> {
    signal?.throwIfAborted()
    const hit = bypassCache ? null : await readCache(path)
    signal?.throwIfAborted()
    if (hit?.status === 404) throw new MusicBrainzHttpError(404, path)
    if (hit) return hit.body as T
    try {
      const body = await request<T>(path, signal)
      if (shouldCache(body)) await writeCache(path, kind, { status: 200, body })
      return body
    } catch (err) {
      if (err instanceof MusicBrainzHttpError && err.status === 404) {
        await writeCache(path, kind, { status: 404, body: null })
      }
      throw err
    }
  }

  async function fetchOnce(path: string, signal?: AbortSignal): Promise<Response> {
    const startedAt = Date.now()
    let response: Response | undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        // request() follows only redirects that stay on the configured service.
        redirect: 'manual',
      })
      return response
    } finally {
      clearTimeout(timer)
      paceQueue(startedAt, response)
    }
  }

  // The adaptive hold belongs INSIDE the slot: it is the rate gate, so it must
  // serialise with it. The retry backoff in request() stays outside.
  async function gatedFetch(path: string, signal?: AbortSignal): Promise<Response> {
    await applyAdaptiveHold()
    signal?.throwIfAborted()
    return fetchOnce(path, signal)
  }

  async function queueFetch(
    path: string,
    signal: AbortSignal | undefined,
    requestPriority: number | CatalogRequestPriority,
  ): Promise<Response> {
    if (typeof requestPriority === 'number') {
      return queue.add(() => gatedFetch(path, signal), { priority: requestPriority, signal })
    }
    const id = `catalog-${++nextCatalogRequestId}`
    requestPriority.onChange = (value) => {
      if (!signal?.aborted) queue.setPriority(id, value)
    }
    try {
      return await queue.add(
        () => {
          requestPriority.onChange = undefined
          return gatedFetch(path, signal)
        },
        { id, priority: requestPriority.value, signal },
      )
    } finally {
      requestPriority.onChange = undefined
    }
  }

  // Only the network round-trip is queued; the backoff sleep happens between
  // attempts OUTSIDE the rate-limited slot, and each attempt re-enqueues. This
  // stops one retrying request (e.g. during a 503 storm) from holding the single
  // concurrency slot and stalling all other MB traffic for its whole backoff.
  async function request<T>(
    path: string,
    signal?: AbortSignal,
    requestPriority: number | CatalogRequestPriority = priority,
  ): Promise<T> {
    const cached = cachedResponse(path)
    if (cached !== undefined) return JSON.parse(cached) as T
    let limited = false
    try {
      const result = await requestWithRetries<T>(path, signal, requestPriority, () => {
        if (!limited) pending++
        limited = true
        if (++globalResponses === 1) {
          console.warn(
            '[musicbrainz] HTTP 503 (x-ratelimit-zone=global). MusicBrainz is limiting requests. Repeated limits slow the shared queue.',
          )
        }
        scheduleSummary()
      })
      if (limited) recovered++
      return result
    } catch (error) {
      if (limited && !signal?.aborted) {
        failed++
        debug(`Lookup failed for ${path}: ${errMsg(error)}`)
      }
      throw error
    } finally {
      if (limited) {
        pending--
        scheduleSummary()
      }
    }
  }

  async function requestWithRetries<T>(
    path: string,
    signal: AbortSignal | undefined,
    requestPriority: number | CatalogRequestPriority,
    onGlobalLimit: () => void,
  ): Promise<T> {
    let lastErr: unknown
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      signal?.throwIfAborted()
      try {
        // Checked before anything else, including the cooldown wait: once the
        // breaker is armed, in-flight work must STOP re-queueing rather than
        // grind through its remaining per-request retries, and it must not sit
        // in waitOutCooldown for the whole multi-minute cooldown either.
        if (breakerUntil > Date.now()) {
          throw new MusicBrainzCircuitOpenError(breakerUntil)
        }

        // Observed before entering the gate, so the cooldown is spent outside
        // the single concurrency slot (see the comment above).
        await waitOutCooldown()
        signal?.throwIfAborted()
        const res = await queueFetch(path, signal, requestPriority)
        signal?.throwIfAborted()

        // Every response carries the live budget, including the ones that say
        // no. Record it before branching.
        const snapshot = parseRateLimitHeaders(res.headers, Date.now())
        if (snapshot) budget = snapshot

        if (res.ok) {
          noteRequestSucceeded()
          const text = await res.text()
          const parsed = JSON.parse(text) as T
          cacheResponse(path, text)
          return parsed
        }

        // The next hop takes its own queue slot and counts as an attempt, so a
        // redirect loop ends like any other failure.
        const redirectPath = sameServiceRedirectPath(res, path)
        if (redirectPath !== null && attempt < MAX_RETRIES) {
          await res.body?.cancel()
          path = redirectPath
          continue
        }

        // Non-retryable HTTP status: surface immediately.
        if (!TRANSIENT_STATUSES.has(res.status)) {
          throw new MusicBrainzHttpError(res.status, path)
        }

        const zone = res.headers.get('x-ratelimit-zone')
        const globalLimit = res.status === 503 && zone === 'global'
        if (globalLimit) onGlobalLimit()
        // Honor Retry-After without shortening exponential backoff.
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
        const backoff = Math.max(
          retryAfter ?? 0,
          globalLimit ? globalResetDelayMs(res.headers) : 0,
          BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 250,
        )

        // Throttled: hold every other MB caller back too, even on the final
        // attempt -- the limiter does not care that we have given up on this
        // particular path.
        if (RATE_LIMIT_STATUSES.has(res.status)) {
          armCooldown(Date.now() + backoff)
          if (noteRateLimited(Date.now())) {
            // Sustained rate limiting, not a hiccup. Abandon the remaining
            // retries: another three attempts on this one path cannot help,
            // and every sibling request is about to do the same.
            throw new MusicBrainzCircuitOpenError(breakerUntil)
          }
        }

        // Final failed attempt throws out.
        if (attempt === MAX_RETRIES) {
          throw new MusicBrainzHttpError(res.status, path)
        }

        const zoneLabel = zone ? `, x-ratelimit-zone=${zone}` : ''
        const log = globalLimit ? debug : console.warn
        log(
          `[musicbrainz] HTTP ${res.status} for ${path} (attempt ${attempt + 1}/${MAX_RETRIES + 1}${zoneLabel}); retrying in ${Math.round(backoff)}ms`,
        )
        await sleep(backoff)
        lastErr = new Error(`MusicBrainz HTTP ${res.status} for ${path}`)
      } catch (err) {
        signal?.throwIfAborted()
        // Network/timeout errors are retryable. The final attempt rethrows.
        if (!isNetworkError(err) || attempt === MAX_RETRIES) {
          throw err
        }
        const backoff = BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 250
        console.warn(
          `[musicbrainz] ${errMsg(err)} for ${path} (attempt ${attempt + 1}/${MAX_RETRIES + 1}); retrying in ${Math.round(backoff)}ms`,
        )
        await sleep(backoff)
        lastErr = err
      }
    }
    // Unreachable under normal flow - loop either returns or throws above.
    throw lastErr instanceof Error ? lastErr : new Error(`MusicBrainz request failed for ${path}`)
  }

  function lookupArtist(mbid: string): Promise<MBArtist> {
    const params = new URLSearchParams({ inc: 'tags+url-rels+aliases', fmt: 'json' })
    return cachedRequest<MBArtist>('artist', `/artist/${mbid}?${params}`)
  }

  // Artist-artist relations (member-of-band, collaboration, aliases, etc.) for
  // the artist-relationships discovery mode. One request per artist.
  function lookupArtistRelations(mbid: string): Promise<MBArtist> {
    const params = new URLSearchParams({ inc: 'artist-rels', fmt: 'json' })
    return cachedRequest<MBArtist>('artist-relations', `/artist/${mbid}?${params}`)
  }

  // bypassCache (forced library sync) skips the read but still stores the fresh result.
  function searchArtist(
    query: string,
    options: { bypassCache?: boolean; signal?: AbortSignal } = {},
  ): Promise<MBSearchResult> {
    const params = new URLSearchParams({ query, fmt: 'json' })
    return cachedRequest<MBSearchResult>('artist-search', `/artist/?${params}`, options)
  }

  async function searchReleaseGroups(
    albumTitle: string,
    artistNames: readonly string[],
    options: { bypassCache?: boolean } = {},
  ) {
    const quote = (value: string) => `"${value.replace(/([+\-!(){}[\]^"~*?:\\/&|])/g, '\\$1')}"`
    const artists = artistNames.map((name) => `artist:${quote(name)}`).join(' OR ')
    const params = new URLSearchParams({
      query: `releasegroup:${quote(albumTitle)} AND (${artists})`,
      fmt: 'json',
      limit: '100',
    })
    return releaseGroupSearchSchema.parse(
      await cachedRequest<unknown>('artist-search', `/release-group/?${params}`, {
        bypassCache: options.bypassCache,
        shouldCache: (body) => {
          const result = releaseGroupSearchSchema.parse(body)
          const length = result['release-groups'].length
          return result.count !== undefined ? result.count <= length : length < 100
        },
      }),
    )
  }

  async function getReleaseGroups(
    artistMbid: string,
    types: readonly string[] = DEFAULT_RELEASE_TYPES,
    options: { bypassCache?: boolean; requireFresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<MBReleaseGroup[]> {
    options.signal?.throwIfAborted()
    if (
      types.some(
        (type) => !DEFAULT_RELEASE_TYPES.includes(type as (typeof DEFAULT_RELEASE_TYPES)[number]),
      )
    ) {
      return (await fetchReleaseGroups(artistMbid, types, options.signal)).groups
    }
    const catalog = options.bypassCache ? null : await readReleaseGroupCatalog(artistMbid)
    options.signal?.throwIfAborted()
    const fresh = catalog !== null && cache.isFresh(catalog.fetchedAt)
    let groups: MBReleaseGroup[]
    if (catalog && (fresh || !options.requireFresh)) {
      if (catalog.groups === null)
        throw new MusicBrainzHttpError(404, `release-groups:${artistMbid}`)
      if (!fresh) enqueueReleaseGroupCatalog(artistMbid, true)
      groups = catalog.groups
    } else {
      groups = await cache.fetch(
        artistMbid,
        priority,
        (signal, requestPriority) => fetchReleaseGroupCatalog(artistMbid, signal, requestPriority),
        options.signal,
      )
    }
    return types === DEFAULT_RELEASE_TYPES ||
      DEFAULT_RELEASE_TYPES.every((type) => types.includes(type))
      ? groups
      : groups.filter(
          (group) => typeof group.type === 'string' && types.includes(group.type.toLowerCase()),
        )
  }

  async function readReleaseGroupCatalog(artistMbid: string) {
    const memory = cache.peek(artistMbid)
    if (memory) return memory

    const hit = await readCache(`release-groups:${artistMbid}`)
    const latest = cache.peek(artistMbid)
    if (latest) return latest
    if (!hit || (hit.status === 200 && !Array.isArray(hit.body))) return null

    const groups = hit.body as MBReleaseGroup[] | null
    cache.set(artistMbid, groups, hit)
    return { groups, fetchedAt: hit.fetchedAt }
  }

  async function fetchReleaseGroupCatalog(
    artistMbid: string,
    signal: AbortSignal,
    requestPriority: CatalogRequestPriority,
  ) {
    const key = `release-groups:${artistMbid}`
    try {
      const catalog = await fetchReleaseGroups(
        artistMbid,
        DEFAULT_RELEASE_TYPES,
        signal,
        requestPriority,
      )
      signal.throwIfAborted()
      if (catalog.cacheable) {
        await writeCache(key, 'release-groups', { status: 200, body: catalog.groups })
      }
      return catalog
    } catch (err) {
      if (err instanceof MusicBrainzHttpError && err.status === 404) {
        signal.throwIfAborted()
        await writeCache(key, 'release-groups', { status: 404, body: null })
        signal.throwIfAborted()
        cache.set(artistMbid, null)
      }
      throw err
    }
  }

  function enqueueReleaseGroupCatalog(
    artistMbid: string,
    refreshStale: boolean,
    lane: keyof typeof CATALOG_REFRESH_PRIORITY = 'background',
  ): void {
    cache.enqueue(artistMbid, lane, refreshStale, async (pending) => {
      try {
        const catalog = await readReleaseGroupCatalog(artistMbid)
        if (catalog && (!pending.refreshStale || cache.isFresh(catalog.fetchedAt))) return
        if (cache.refreshDeferred(artistMbid)) return
        await cache.fetch(artistMbid, QUEUE_PRIORITY[lane], (signal, requestPriority) =>
          fetchReleaseGroupCatalog(artistMbid, signal, requestPriority),
        )
      } catch (err) {
        if (err instanceof MusicBrainzHttpError && err.status === 404) return
        console.warn(
          `[musicbrainz] background release groups failed for ${artistMbid}: ${errMsg(err)}`,
        )
      }
    })
  }

  async function getReleaseGroupsIfCached(artistMbid: string): Promise<MBReleaseGroup[] | null> {
    const catalog = await readReleaseGroupCatalog(artistMbid)
    if (!catalog || !cache.isFresh(catalog.fetchedAt)) {
      enqueueReleaseGroupCatalog(artistMbid, true, 'coverage')
    }
    return catalog ? (catalog.groups ?? []) : null
  }

  function warmReleaseGroupCatalogs(artistMbids: readonly string[]): void {
    for (const mbid of artistMbids) {
      if (!isSpecialPurposeArtist(mbid)) enqueueReleaseGroupCatalog(mbid, false)
    }
  }

  async function fetchReleaseGroups(
    artistMbid: string,
    types: readonly string[],
    signal?: AbortSignal,
    requestPriority: number | CatalogRequestPriority = priority,
  ): Promise<{ groups: MBReleaseGroup[]; cacheable: boolean }> {
    const limit = 100
    const maxPages = 100
    const releaseGroups: MBReleaseGroup[] = []
    const seenIds = new Set<string>()
    let offset = 0
    let totalCount: number | undefined
    let cacheable = true

    for (let page = 0; page < maxPages; page += 1) {
      signal?.throwIfAborted()
      const params = new URLSearchParams({
        artist: artistMbid,
        type: types.join('|'),
        inc: 'aliases',
        fmt: 'json',
        limit: String(limit),
        offset: String(offset),
      })
      const data = await request<{
        'release-group-count'?: unknown
        'release-group-offset'?: unknown
        'release-groups'?: Array<{
          id: string
          title: string
          'primary-type'?: string
          'secondary-types'?: unknown
          'first-release-date'?: string
          aliases?: unknown
        }>
      }>(`/release-group?${params}`, signal, requestPriority)

      for (const key of ['release-group-count', 'release-group-offset'] as const) {
        const value = data[key]
        if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
          throw new Error(`MusicBrainz invalid ${key} for artist ${artistMbid}`)
        }
      }
      const pageOffset = data['release-group-offset']
      if (pageOffset !== undefined && pageOffset !== offset) {
        throw new Error(`MusicBrainz release-group offset mismatch for artist ${artistMbid}`)
      }
      const pageCount = data['release-group-count'] as number | undefined
      if (pageCount !== undefined) {
        if (totalCount !== undefined && pageCount !== totalCount) {
          throw new Error(`MusicBrainz release-group count changed for artist ${artistMbid}`)
        }
        totalCount = pageCount
      }

      if (page > 0 && !Array.isArray(data['release-groups'])) {
        throw new Error(`MusicBrainz invalid release-group page for artist ${artistMbid}`)
      }
      if (!Array.isArray(data['release-groups'])) cacheable = false
      const groups = data['release-groups'] ?? []
      if (
        groups.length > limit ||
        (totalCount !== undefined && offset + groups.length > totalCount)
      ) {
        throw new Error(`MusicBrainz inconsistent release-group page for artist ${artistMbid}`)
      }
      if (groups.length === 0) {
        if (totalCount !== undefined && offset < totalCount) {
          throw new Error(`MusicBrainz incomplete release groups for artist ${artistMbid}`)
        }
        return { groups: releaseGroups, cacheable }
      }

      const previousSize = seenIds.size
      for (const group of groups) {
        if (
          typeof group.id !== 'string' ||
          !group.id ||
          typeof group.title !== 'string' ||
          typeof group['primary-type'] !== 'string' ||
          (group['first-release-date'] !== undefined &&
            typeof group['first-release-date'] !== 'string') ||
          !Array.isArray(group['secondary-types']) ||
          !group['secondary-types'].every((type) => typeof type === 'string')
        )
          cacheable = false
        if (seenIds.has(group.id)) {
          cacheable = false
          continue
        }
        seenIds.add(group.id)
        const aliases = releaseGroupAliasNames(group.aliases)
        releaseGroups.push({
          id: group.id,
          title: group.title,
          type: group['primary-type'] ?? 'Other',
          secondaryTypes:
            Array.isArray(group['secondary-types']) &&
            group['secondary-types'].every((type) => typeof type === 'string')
              ? group['secondary-types']
              : undefined,
          firstReleaseDate: group['first-release-date'],
          ...(aliases.length > 0 ? { aliases } : {}),
        })
      }
      if (seenIds.size === previousSize) {
        throw new Error(
          `MusicBrainz release-group pagination made no progress for artist ${artistMbid}`,
        )
      }
      offset += groups.length
      if (totalCount !== undefined ? offset === totalCount : groups.length < limit) {
        return { groups: releaseGroups, cacheable }
      }
    }
    throw new Error(
      `MusicBrainz incomplete release groups after ${maxPages} pages for artist ${artistMbid}`,
    )
  }

  async function getRecordings(
    artistMbid: string,
    limit = 25,
    signal?: AbortSignal,
  ): Promise<MBRecording[]> {
    const params = new URLSearchParams({
      artist: artistMbid,
      fmt: 'json',
      limit: String(limit),
    })
    const data = await cachedRequest<{
      recordings?: Array<{
        id: string
        title: string
        isrcs?: string[]
      }>
    }>('recordings', `/recording?${params}`, { signal })

    return (data.recordings ?? []).map((recording) => ({
      id: recording.id,
      title: recording.title,
      isrcs: recording.isrcs,
    }))
  }

  async function lookupRecording(mbid: string): Promise<RecordingArtistCredit | null> {
    const params = new URLSearchParams({ inc: 'artist-credits', fmt: 'json' })
    let data: MBRecordingLookup
    try {
      data = await request<MBRecordingLookup>(`/recording/${mbid}?${params}`)
    } catch (err) {
      if (err instanceof MusicBrainzHttpError && err.status === 404) return null
      throw err
    }
    const credit = data['artist-credit']?.[0]
    if (!credit) return null
    return {
      recordingMbid: mbid,
      artistMbid: credit.artist.id,
      artistName: credit.artist.name,
      title: data.title || undefined,
    }
  }

  function extractStreamingUrls(relations: MBRelation[]): StreamingUrls {
    const result: StreamingUrls = {}

    let itunesArtistId: string | undefined

    for (const rel of relations) {
      if (!rel.url?.resource) continue
      if (rel.type === 'purchase for download') {
        itunesArtistId ??= rel.url.resource.match(ITUNES_ARTIST_PATTERN)?.[1]
        continue
      }
      if (!STREAMING_TYPES.has(rel.type)) continue

      const resource = rel.url.resource

      for (const [pattern, key] of STREAMING_PATTERNS) {
        if (pattern.test(resource) && result[key] === undefined) {
          result[key] = resource
          break
        }
      }
    }

    // A streaming link wins; the store link only fills the gap.
    if (result.appleMusic === undefined && itunesArtistId) {
      result.appleMusic = `https://music.apple.com/artist/${itunesArtistId}`
    }

    return result
  }

  return {
    lookupArtist,
    lookupArtistRelations,
    searchArtist,
    searchReleaseGroups,
    getReleaseGroups,
    getReleaseGroupsIfCached,
    warmReleaseGroupCatalogs,
    getRecordings,
    lookupRecording,
    extractStreamingUrls,
  }
}
