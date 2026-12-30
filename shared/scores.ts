import { filmarksRefreshDays, parseFilmarksUrl, type FilmarksDays } from './filmarks.js';

export type RatingProvider = 'bangumi' | 'mal' | 'filmarks' | 'anilist';
/** A catalog badge is not a detail response. Times are absolute Unix milliseconds. */
export interface CardRating {
  score: number | null;
  provider?: RatingProvider;
  insufficient?: true;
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
  season?: string;
  insufficient?: true;
  score: number | null; count: number; sources: ProviderRating[]; fetchedAt: string | null;
  revalidating?: boolean; retryAfterMs?: number;
  /** Estimated time until queued work starts, independent of a failed provider's cooldown. */
  confirmAfterMs?: number;
}
export const ratingProviders: RatingProvider[] = ['bangumi', 'mal', 'filmarks', 'anilist'];
export function singleRatingProvider(summary: RatingSummary) {
  if (summary.count === 1) {
    return summary.sources.find(row => row.status === 'ready' && usable(row))?.provider;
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
// 番时记综合评分 V1.0. The catalog season is fixed for the work; never use today's date.
export type ScoreInput = Pick<ProviderRating, 'provider' | 'score' | 'votes'>;
const offsets = { bangumi: [0.2, 0.9], mal: [-0.1, -0.4], filmarks: [-0.3, -0.3], anilist: [0.2, -0.2] } as const;
const seasonPattern = /^\d{4}-[1-4]$/;
export const minimumVotes = 10;
const toTenth = (score: number) => Math.round((score + 1e-12) * 10) / 10;
function usable(row: ScoreInput): row is ScoreInput & { score: number; votes: number } {
  return row.score !== null && row.votes !== null && row.votes > 0;
}
const weight = (votes: number) => votes ** 2 / (votes ** 2 + 30 ** 2);

// Both the indexed search and the summary path supply at most one ready row per provider.
export function aggregateRatings(rows: readonly ScoreInput[], season?: string) {
  if (!rows.some(row => usable(row) && row.votes >= minimumVotes)) {
    return { score: null, count: 0, insufficient: rows.length ? true as const : undefined };
  }
  const year = season && seasonPattern.test(season) ? Number(season.slice(0, 4)) + (Number(season[5]) - 1) / 4 : null;
  const t = year === null ? 0 : Math.max(0, Math.min(1, (year - 2010) / 15));
  let total = 0, weighted = 0, bias = 0, count = 0;
  for (const row of rows) {
    if (!usable(row)) continue;
    const w = weight(row.votes);
    total += w;
    weighted += w * scoreOutOfTen(row.provider, row.score);
    const [start, end] = offsets[row.provider];
    bias += w * (start + t * (end - start));
    count++;
  }
  const base = weighted / total;
  // Half the weighted absolute deviation bounds the correction within the source range.
  let spread = 0;
  if (count > 1 && year !== null) {
    for (const row of rows) {
      if (usable(row)) spread += weight(row.votes) * Math.abs(scoreOutOfTen(row.provider, row.score) - base);
    }
  }
  const correction = Math.sign(bias) * Math.min(Math.abs(bias), spread / 2) / total;
  return { score: toTenth(base + correction), count };
}

export function summarizeRatings(sources: ProviderRating[], season?: string, revalidating = false): RatingSummary {
  const seen = new Set<RatingProvider>(), rows: ProviderRating[] = [];
  for (const source of sources) {
    if (source.status !== 'ready' || seen.has(source.provider) || !validProviderRating(source)) continue;
    seen.add(source.provider);
    rows.push(source);
  }
  const dates = sources.flatMap(source => source.fetchedAt && Number.isFinite(Date.parse(source.fetchedAt)) ? [source.fetchedAt] : []).sort((a, b) => Date.parse(a) - Date.parse(b));
  return { ...aggregateRatings(rows, season), sources, season, fetchedAt: dates[0] ?? null, ...(revalidating && { revalidating }) };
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
  return { ...summary, insufficient: undefined, ...summarizeRatings(sources, summary.season) };
}

/** Only a transient failure of the same provider entry can reuse its prior score. */
export function retainUnavailableRatings<T extends RatingSummary>(value: T, previous?: RatingSummary, now = Date.now()): T {
  const next = expireRatings(value, now);
  if (!previous || (!previous.count && !previous.insufficient) || !next.sources.some(source => source.status === 'unavailable')) return next;
  let retained = false;
  const sources = next.sources.map(source => {
    if (source.status !== 'unavailable' || source.expired || archiveExpired(source, now) || !source.url) return source;
    const old = previous.sources.find(row => row.provider === source.provider && row.url === source.url);
    if (old?.status !== 'ready' || old.score === null || archiveExpired(old, now)) return source;
    retained = true;
    return { ...old, error: source.error || '暂时保留上一次的评分。' };
  });
  return retained ? expireRatings({ ...next, insufficient: undefined, ...summarizeRatings(sources, next.season) }, now) : next;
}
export function validRatingSummary(value: unknown): value is RatingSummary {
  if (!record(value) || !Array.isArray(value.sources) || !value.sources.every(validProviderRating) || new Set(value.sources.map(source => source.provider)).size !== value.sources.length || !instant(value.fetchedAt) || value.revalidating !== undefined && typeof value.revalidating !== 'boolean' || value.retryAfterMs !== undefined && (typeof value.retryAfterMs !== 'number' || !Number.isSafeInteger(value.retryAfterMs) || value.retryAfterMs <= 0)) return false;
  if (value.confirmAfterMs !== undefined && (typeof value.confirmAfterMs !== 'number' || !Number.isSafeInteger(value.confirmAfterMs) || value.confirmAfterMs <= 0)) return false;
  if (value.season !== undefined && (typeof value.season !== 'string' || !seasonPattern.test(value.season))) return false;
  const expected = summarizeRatings(value.sources, value.season);
  if (value.insufficient !== expected.insufficient) return false;
  return value.score === expected.score && value.count === expected.count;
}
