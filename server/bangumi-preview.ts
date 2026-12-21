import type { AnimeRating } from '../shared/types.js';
import { isRecord } from './normalize.js';
import { allowedImageSource, type PosterSize } from './posters.js';

export interface BangumiPreview {
  images: Record<PosterSize, string | null>;
  rating: AnimeRating | null;
}

export function bangumiRating(value: unknown): AnimeRating | null {
  if (!isRecord(value) || typeof value.score !== 'number' || !(value.score > 0 && value.score <= 10)
    || !Number.isSafeInteger(value.total) || Number(value.total) <= 0) return null;
  return { score: value.score, total: Number(value.total),
    rank: Number.isSafeInteger(value.rank) && Number(value.rank) > 0 ? Number(value.rank) : null };
}

export function trustedCover(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    // The calendar still lists HTTP links. Only upgrade this exact image host,
    // then apply the same HTTPS validation as all other poster requests.
    return allowedImageSource(value.replace(/^http:\/\/lain\.bgm\.tv\//, 'https://lain.bgm.tv/')).href;
  } catch { return; }
}

// The calendar and monthly subject lists already include the card data.
// Never write this partial response into the full detail cache.
export function bangumiPreview(value: unknown): BangumiPreview | undefined {
  if (!isRecord(value)) return;
  const src = isRecord(value.images) ? value.images : {};
  const large = trustedCover(src.large ?? src.hero), common = trustedCover(src.common ?? src.card);
  const medium = trustedCover(src.medium), small = trustedCover(src.small ?? src.thumb);
  const image = large ?? common ?? medium ?? small;
  const rating = bangumiRating(value.rating);
  if (!image && !rating) return;
  return { rating, images: image ? {
    thumb: small ?? common ?? image, card: common ?? medium ?? image, hero: medium ?? image,
  } : { thumb: null, card: null, hero: null } };
}
