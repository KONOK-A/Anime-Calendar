export type FilmarksLink = { seriesId: number; seasonId: number } | { movieId: number };

// Keys are the hard lifetime of an observation. Values are the normal refresh interval.
export const filmarksRefreshDays = { 7: 1, 30: 7, 90: 30, 180: 60 } as const;
export type FilmarksDays = keyof typeof filmarksRefreshDays;

// Use the age at collection, so crossing an anniversary alone never revives an expired score.
// A missing end date falls back to the premiere for refresh purposes only.
export function filmarksValidDays(at: number, active: boolean, begin?: string, networkEnd?: string | null, broadcastEnd?: string | null): FilmarksDays {
  const start = Date.parse(begin ?? '');
  if (active || !Number.isFinite(start) || start >= at - 120 * 86_400_000) return 7;
  const end = Math.max(start, Date.parse(networkEnd ?? '') || start, Date.parse(broadcastEnd ?? '') || start);
  if (end > at) return 7;
  const anniversary = new Date(end);
  const year = anniversary.getUTCFullYear();
  if (at < anniversary.setUTCFullYear(year + 1)) return 30;
  if (at < anniversary.setUTCFullYear(year + 5)) return 90;
  return 180;
}

// Filmarks sometimes lists a stand-alone disc or special as a movie.
// The catalog keeps its own format; only reviewed links may bridge the two.
export function acceptsFilmarksPage(movie: boolean, type: unknown, edition: unknown) {
  if (type === 'movie') return movie;
  if (type === 'ova') return true;
  return (type === 'tv' || type === 'web') && (!movie || edition === 'special');
}

export function filmarksUrl(link: FilmarksLink) {
  return filmarksUrlFromKey(filmarksKey(link));
}

export function filmarksUrlFromKey(key: string) {
  return 'https://filmarks.com/' + (key.startsWith('movies/') ? key : 'animes/' + key);
}

export function parseFilmarksUrl(url: unknown): FilmarksLink | undefined {
  if (typeof url !== 'string') return;
  const match = /^https:\/\/filmarks\.com\/(?:movies\/([1-9]\d*)|animes\/([1-9]\d*)\/([1-9]\d*))$/.exec(url);
  if (!match) return;
  if (match[1]) return Number.isSafeInteger(+match[1]) ? { movieId: +match[1] } : undefined;
  const seriesId = Number(match[2]), seasonId = Number(match[3]);
  if (Number.isSafeInteger(seriesId) && Number.isSafeInteger(seasonId)) return { seriesId, seasonId };
}

// Preserve the existing season cache namespace when adding movie IDs.
export function filmarksKey(link: FilmarksLink) {
  return 'movieId' in link ? 'movies/' + link.movieId : `${link.seriesId}/${link.seasonId}`;
}
