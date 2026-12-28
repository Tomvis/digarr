/**
 * True when MusicBrainz itself is down, rate limiting or shedding load, which the client
 * reports only after its own retries. Other statuses mean a bad request on our side.
 *
 * Matches on the error name so the app-wide error handler does not import the MusicBrainz
 * client, which many route tests mock.
 */
export function isMusicBrainzOutage(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== 'MusicBrainzHttpError' || !('status' in err)) {
    return false
  }
  const status = Number(err.status)
  return status === 429 || status >= 500
}
