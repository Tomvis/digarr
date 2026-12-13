// @vitest-environment node

import { describe, expect, it, vi } from 'vitest'
import { loadSearchPresence } from '@/core/search/presence'

const wraithstorm = '3f8fb7a7-8433-4879-8ea1-c76652dec75e'
const revocation = '2441c9e6-7e05-44f1-8da9-62025df367ab'
const recMbid = '33333333-3333-3333-3333-333333333333'

describe('loadSearchPresence', () => {
  it("reads the user's library cache (mbids and names) and their recommendations", async () => {
    const getLibraryArtistsForUser = vi.fn().mockResolvedValue([
      { mbid: wraithstorm, name: 'Wraithstorm' },
      { mbid: null, name: 'Unmatched Band' },
    ])
    const getLidarrArtists = vi.fn()
    const getRecommendationMbids = vi.fn().mockResolvedValue(new Set([recMbid]))

    const presence = await loadSearchPresence(
      { getLibraryArtistsForUser, getLidarrArtists, getRecommendationMbids },
      1,
    )

    expect(getLibraryArtistsForUser).toHaveBeenCalledWith(1)
    expect(getRecommendationMbids).toHaveBeenCalledWith(1)
    expect(getLidarrArtists).not.toHaveBeenCalled()
    expect([...presence.libraryMbids]).toEqual([wraithstorm])
    expect([...presence.libraryNames].sort()).toEqual(['Unmatched Band', 'Wraithstorm'])
    expect([...presence.recMbids]).toEqual([recMbid])
  })

  it('falls back to Lidarr when there is no user', async () => {
    const getLibraryArtistsForUser = vi.fn()
    const getLidarrArtists = vi
      .fn()
      .mockResolvedValue([{ foreignArtistId: revocation, artistName: 'Revocation' }])
    const getRecommendationMbids = vi.fn().mockResolvedValue(new Set())

    const presence = await loadSearchPresence(
      { getLibraryArtistsForUser, getLidarrArtists, getRecommendationMbids },
      undefined,
    )

    expect(getLibraryArtistsForUser).not.toHaveBeenCalled()
    expect([...presence.libraryMbids]).toEqual([revocation])
    expect([...presence.libraryNames]).toEqual(['Revocation'])
  })

  it('returns empty sets instead of failing the search when a lookup throws', async () => {
    const presence = await loadSearchPresence(
      {
        getLibraryArtistsForUser: vi.fn().mockRejectedValue(new Error('db down')),
        getLidarrArtists: vi.fn(),
        getRecommendationMbids: vi.fn().mockRejectedValue(new Error('db down')),
      },
      1,
    )

    expect(presence.libraryMbids.size).toBe(0)
    expect(presence.libraryNames.size).toBe(0)
    expect(presence.recMbids.size).toBe(0)
  })
})
