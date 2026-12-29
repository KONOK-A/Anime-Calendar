import { validRating } from '../shared/ratings.js';
import type { AnimeDetail, AnimeRating } from '../shared/types.js';
import { ARCHIVE_RATING_AGE } from './archive.js';
import { calendarDay } from './catalog-supplement.js';
import { instant } from './normalize.js';

export type RatingDetail = Pick<AnimeDetail, 'rating' | 'detailFetchedAt' | 'detailError' | 'detailFetchFailed' | 'revalidating'>;
export const failedDetail = (detail: RatingDetail) => detail.detailFetchFailed ?? !!detail.detailError;

export function ratingTime(value: string) {
  return calendarDay(value.slice(0, 10)) && instant(value) ? Date.parse(value) : NaN;
}

interface Observation { at: number; rating: AnimeRating | null }
export interface BangumiRatingSources {
  detail?: Observation;
  preview?: Observation;
  archive?: Observation & { historical: boolean };
}

// An old online observation can still be shown during revalidation or an outage.
// Archive has a hard expiry. Only a full detail can confirm an unrated work.
export function selectBangumiRating(now: number, sources: BangumiRatingSources) {
  let best: (Observation & { feed: keyof BangumiRatingSources; until: number }) | undefined;
  for (const feed of ['detail', 'preview', 'archive'] as const) {
    const value = sources[feed];
    if (!value || !Number.isSafeInteger(value.at) || value.at < 0 || value.at > now || best && best.at >= value.at) continue;
    if (!(feed === 'detail' && value.rating === null) && !validRating(value.rating)) continue;
    const until = value.at + (feed === 'archive' ? ARCHIVE_RATING_AGE : 86_400_000);
    if (feed === 'archive' && (!sources.archive?.historical || now >= until)) continue;
    best = { feed, at: value.at, rating: value.rating, until };
  }
  return best;
}
