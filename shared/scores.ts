import { filmarksRefreshDays, parseFilmarksUrl, type FilmarksDays } from './filmarks.js';

export type RatingProvider = 'bangumi' | 'mal' | 'filmarks' | 'anilist';
/** A catalog badge is not a detail response. Times are absolute Unix milliseconds. */
export interface CardRating {
  score: number | null;
  provider?: RatingProvider;
  refreshAt: number;
  expiresAt?: number;
}
export interface ProviderRating {
  provider: RatingProvider; score: number | null; maxScore: 5 | 10 | 100; votes: number | null;
  url: string | null; fetchedAt: string | null; status: 'ready' | 'unrated' | 'unlinked' | 'unavailable' | 'disabled'; error?: string | null;
  expired?: true;
  /** Absolute Unix milliseconds for a historical Bangumi observation. Online scores have no hard cutoff. */
  archiveUntil?: number;
  validDays?: FilmarksDays;
}
export interface RatingSummary {
  score: number | null; count: number; sources: ProviderRating[]; fetchedAt: string | null;
  revalidating?: boolean; retryAfterMs?: number;
  /** Estimated time until queued work starts, independent of a failed provider's cooldown. */
  confirmAfterMs?: number;
}
export const ratingProviders: RatingProvider[] = ['bangumi', 'mal', 'filmarks', 'anilist'];
export function singleRatingProvider(summary: RatingSummary) {
  if (summary.count === 1) {
    return summary.sources.find(row => row.status === 'ready')?.provider;
  }
}
export const scales = { bangumi: 10, mal: 10, filmarks: 5, anilist: 100 } as const;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const instant = (value: unknown) => value === null || typeof value === 'string' && Number.isFinite(Date.parse(value));
function providerUrl(provider: RatingProvider, value: unknown) {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  if (provider === 'filmarks') return !!parseFilmarksUrl(value);
  const patterns = { bangumi: /^https:\/\/bgm\.tv\/subject\/[1-9]\d*$/, mal: /^https:\/\/myanimelist\.net\/anime\/[1-9]\d*$/, anilist: /^https:\/\/anilist\.co\/anime\/[1-9]\d*$/ };
  return patterns[provider].test(value);
}
export const validArchiveUntil = (value: unknown) => value === undefined || Number.isSafeInteger(value) && Number(value) > 0;
export const archiveExpired = (rating: { archiveUntil?: number } | null | undefined, now: number) =>
  rating?.archiveUntil !== undefined && now >= rating.archiveUntil;
export function validProviderRating(value: unknown): value is ProviderRating {
  if (!record(value) || !ratingProviders.includes(value.provider as RatingProvider)) return false;
  const provider = value.provider as RatingProvider;
  return value.maxScore === scales[provider] && (value.score === null || typeof value.score === 'number' && Number.isFinite(value.score) && value.score > 0 && value.score <= scales[provider]) &&
    (value.votes === null || Number.isSafeInteger(value.votes) && Number(value.votes) >= 0) && providerUrl(provider, value.url) && instant(value.fetchedAt) &&
    ['ready', 'unrated', 'unlinked', 'unavailable', 'disabled'].includes(String(value.status)) && (value.status === 'ready' ? value.score !== null : value.score === null) &&
    (value.validDays === undefined || provider === 'filmarks' && typeof value.validDays === 'number' && Object.hasOwn(filmarksRefreshDays, value.validDays)) &&
    (value.archiveUntil === undefined || provider === 'bangumi' && validArchiveUntil(value.archiveUntil)) &&
    (value.expired === undefined || value.expired === true && provider === 'filmarks' && value.status === 'unavailable' && value.votes === null && value.fetchedAt === null) &&
    (value.error === undefined || value.error === null || typeof value.error === 'string');
}
export const scoreOutOfTen = (provider: RatingProvider, score: number) => score * 10 / scales[provider];
export function meanRating(scores: number[]) {
  return scores.length ? Math.round((scores.reduce((sum, score) => sum + score, 0) / scores.length + Number.EPSILON) * 10) / 10 : null;
}
export function summarizeRatings(sources: ProviderRating[], fetchedAt?: string | null, revalidating = false): RatingSummary {
  const seen = new Set<RatingProvider>(), scores: number[] = [];
  for (const source of sources) if (!seen.has(source.provider) && validProviderRating(source) && source.status === 'ready') { seen.add(source.provider); scores.push(scoreOutOfTen(source.provider, source.score!)); }
  const dates = sources.flatMap(source => source.fetchedAt && Number.isFinite(Date.parse(source.fetchedAt)) ? [source.fetchedAt] : []).sort((a, b) => Date.parse(a) - Date.parse(b));
  return { score: meanRating(scores), count: scores.length, sources, fetchedAt: fetchedAt === undefined ? dates[0] ?? null : fetchedAt, ...(revalidating ? { revalidating: true } : {}) };
}
// Recompute at read time. A failed refresh or a fresh score from another site
// must never extend the lifetime of a Filmarks or archived Bangumi observation.
// Responses cached before tiered refresh used seven days.
export const filmarksMaxAge = (source: Pick<ProviderRating, 'validDays'>) => (source.validDays ?? 7) * 86_400_000;
export function expireRatings<T extends RatingSummary>(summary: T, now: number): T {
  const expired = (row: ProviderRating) => {
    if (row.status !== 'ready' && row.status !== 'unrated') return false;
    if (row.provider !== 'filmarks') return archiveExpired(row, now);
    return !row.fetchedAt || !(now - Date.parse(row.fetchedAt) < filmarksMaxAge(row));
  };
  if (!summary.sources.some(expired)) return summary;
  const sources = summary.sources.map((row): ProviderRating => !expired(row) ? row : {
    ...row, score: null, votes: null, fetchedAt: null, status: 'unavailable',
    ...(row.provider === 'filmarks' && { expired: true }),
    error: '评分已过期，暂不计入综合分。',
  });
  return { ...summary, ...summarizeRatings(sources) };
}

/** Only a transient failure of the same provider entry can reuse its prior score. */
export function retainUnavailableRatings<T extends RatingSummary>(value: T, previous?: RatingSummary, now = Date.now()): T {
  const next = expireRatings(value, now);
  if (!previous?.count || !next.sources.some(source => source.status === 'unavailable')) return next;
  let retained = false;
  const sources = next.sources.map(source => {
    if (source.status !== 'unavailable' || source.expired || archiveExpired(source, now) || !source.url) return source;
    const old = previous.sources.find(row => row.provider === source.provider && row.url === source.url);
    if (old?.status !== 'ready' || old.score === null || archiveExpired(old, now)) return source;
    retained = true;
    return { ...old, error: source.error || '暂时保留上一次的评分。' };
  });
  return retained ? expireRatings({ ...next, ...summarizeRatings(sources) }, now) : next;
}
export function validRatingSummary(value: unknown): value is RatingSummary {
  if (!record(value) || !Array.isArray(value.sources) || !value.sources.every(validProviderRating) || new Set(value.sources.map(source => source.provider)).size !== value.sources.length || !instant(value.fetchedAt) || value.revalidating !== undefined && typeof value.revalidating !== 'boolean' || value.retryAfterMs !== undefined && (typeof value.retryAfterMs !== 'number' || !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs <= 0)) return false;
  if (value.confirmAfterMs !== undefined && (typeof value.confirmAfterMs !== 'number' || !Number.isSafeInteger(value.confirmAfterMs) || value.confirmAfterMs <= 0)) return false;
  const expected = summarizeRatings(value.sources);
  return value.score === expected.score && value.count === expected.count;
}
