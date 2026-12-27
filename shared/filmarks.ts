export type FilmarksLink = { seriesId: number; seasonId: number } | { movieId: number };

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
