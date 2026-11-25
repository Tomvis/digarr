// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Fork: shared rate-limit cooldown. A 429/503 holds every MusicBrainz caller,
// not just the request that drew it. The per-request backoff floor itself is
// upstream's (#1107) and tested in musicbrainz.test.ts.

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

// Transparent p-queue so the measured gaps are pure cooldown, with no rate-gate
// interval folded in.
vi.mock('p-queue', () => {
  const MockPQueue = vi.fn().mockImplementation(function (this: {
    add: (fn: () => unknown) => unknown
  }) {
    this.add = (fn: () => unknown) => fn()
  })
  return { default: MockPQueue }
})

async function freshClient() {
  // Fresh module load per test so the shared queue and the module-level
  // rate-limit cooldown start clean under the current fake clock.
  vi.resetModules()
  const { createMusicBrainzClient } = await import('@/core/clients/musicbrainz')
  return createMusicBrainzClient()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  mockFetch.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('MusicBrainz rate-limit cooldown', () => {
  it('holds new requests while a rate-limit cooldown from another request is active', async () => {
    const calls: Array<{ query: string; t: number }> = []
    mockFetch.mockImplementation(async (url: string) => {
      const query = new URL(url).searchParams.get('query') ?? ''
      const seen = calls.filter((c) => c.query === query).length
      calls.push({ query, t: Date.now() })
      if (query === 'first' && seen === 0) {
        return new Response('', { status: 503, headers: { 'retry-after': '0' } })
      }
      return new Response(JSON.stringify({ artists: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const client = await freshClient()
    const first = client.searchArtist('first')
    // Let the 503 land and arm the shared cooldown before the second caller starts.
    await vi.advanceTimersByTimeAsync(0)
    const second = client.searchArtist('second')

    await vi.runAllTimersAsync()
    await Promise.all([first, second])

    const secondCall = calls.find((c) => c.query === 'second')
    expect(secondCall).toBeDefined()
    // A sibling request issued mid-cooldown must not walk straight into the
    // limiter; it waits out the shared cooldown too.
    expect(secondCall?.t).toBeGreaterThanOrEqual(1000)
  })
})
