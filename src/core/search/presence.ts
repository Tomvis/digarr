import { errMsg } from '@/core/validation'

export type SearchPresence = {
  libraryMbids: Set<string>
  libraryNames: Set<string>
  recMbids: Set<string>
}

export type SearchPresenceDeps = {
  /** Per-user library sync cache (includes shared rows). */
  getLibraryArtistsForUser: (userId: number) => Promise<{ mbid: string | null; name: string }[]>
  getLidarrArtists: () => Promise<{ foreignArtistId: string; artistName: string }[]>
  getRecommendationMbids: (userId?: number) => Promise<Set<string>>
}

async function loadLibrary(
  deps: SearchPresenceDeps,
  userId: number | undefined,
): Promise<{ mbid: string | null; name: string }[]> {
  if (userId !== undefined) return deps.getLibraryArtistsForUser(userId)
  const lidarr = await deps.getLidarrArtists()
  return lidarr.map((a) => ({ mbid: a.foreignArtistId, name: a.artistName }))
}

/** What a search marks as inLibrary / inRecommendations. A failed lookup degrades to "unknown", never fails the search. */
export async function loadSearchPresence(
  deps: SearchPresenceDeps,
  userId: number | undefined,
): Promise<SearchPresence> {
  const [library, recMbids] = await Promise.all([
    loadLibrary(deps, userId).catch((err: unknown) => {
      console.warn('[search] library presence lookup failed:', errMsg(err))
      return []
    }),
    deps.getRecommendationMbids(userId).catch((err: unknown) => {
      console.warn('[search] recommendation presence lookup failed:', errMsg(err))
      return new Set<string>()
    }),
  ])
  return {
    libraryMbids: new Set(library.map((a) => a.mbid).filter((m): m is string => m !== null)),
    libraryNames: new Set(library.map((a) => a.name)),
    recMbids,
  }
}
