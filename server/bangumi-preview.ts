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

export function coverVariants(src: Record<string, unknown>): BangumiPreview['images'] {
  const large = trustedCover(src.large ?? src.hero), common = trustedCover(src.common ?? src.card);
  const medium = trustedCover(src.medium), small = trustedCover(src.small ?? src.thumb);
  const image = large ?? common ?? medium ?? small ?? null;
  // The legacy calendar's /c/ and /m/ are only 150px and 100px. Use the same
  // rendition keys as v0, including on reads of previously normalized previews.
  const cover = image?.match(/^https:\/\/lain\.bgm\.tv\/(?:r\/(?:200|400|800)\/)?pic\/cover\/[lcms]\/([a-f0-9]{2}\/[a-f0-9]{2}\/\d+(?:_\w+)?\.jpg)$/);
  const resized = (width: number) => cover ? `https://lain.bgm.tv/r/${width}/pic/cover/l/${cover[1]}` : null;
  return { thumb: small ?? common ?? image, card: resized(400) ?? common ?? image, hero: resized(800) ?? image };
}

// The calendar and monthly subject lists already include the card data.
// Never write this partial response into the full detail cache.
export function bangumiPreview(value: unknown): BangumiPreview | undefined {
  if (!isRecord(value)) return;
  const images = coverVariants(isRecord(value.images) ? value.images : {});
  const rating = bangumiRating(value.rating);
  if (!images.card && !rating) return;
  return { rating, images };
}
