import { createHash } from 'node:crypto';
import type { Anime, AnimeDetail, Overrides } from '../shared/types.js';
import { adaptationFromTags } from '../shared/adaptation.js';
import { bangumiRating } from './bangumi-preview.js';
import { infoboxStaff } from './credits.js';
import { isRecord, safeUrl } from './normalize.js';

export type Metadata = Pick<AnimeDetail, 'summary' | 'image' | 'imageVariants' | 'episodes' | 'tags' | 'adaptation' | 'staff' | 'rating'>;

export const detailCacheKey = (id: string) => `detail-${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;

export function metadata(input: unknown, id: number): Metadata {
  if (!isRecord(input) || input.id !== id || typeof input.name !== 'string') throw new Error('作品详情响应无效');
  const images = isRecord(input.images) ? input.images : {};
  // total_episodes counts database chapters (including extras), not the declared run.
  const episodes = Number.isSafeInteger(input.eps) && Number(input.eps) > 0 ? Number(input.eps) : null;
  const rating = bangumiRating(input.rating);
  const image = safeUrl(images.large) ?? safeUrl(images.common) ?? safeUrl(images.medium);
  const tags = Array.isArray(input.tags) ? input.tags.filter(isRecord).filter((tag): tag is Record<string, unknown> & { name: string } => typeof tag.name === 'string') : [];
  return { summary: typeof input.summary === 'string' ? input.summary : '', image, imageVariants: { thumb: safeUrl(images.small) ?? safeUrl(images.common) ?? image, card: safeUrl(images.common) ?? safeUrl(images.medium) ?? image, hero: safeUrl(images.medium) ?? image }, episodes, rating, staff: infoboxStaff(input.infobox), tags: tags.map(tag => tag.name).slice(0, 12), adaptation: adaptationFromTags(tags.map(tag => ({ name: tag.name, count: typeof tag.count === 'number' ? tag.count : undefined }))) };
}

export function isHistorical(item: Anime, date: string, publishedAt: string, activeIds: readonly string[], overrides: Overrides) {
  const year = publishedAt.slice(0, 4);
  return !!date && date.slice(0, 4) < year && item.season.slice(0, 4) < year
    && !activeIds.includes(item.id) && item.resumeDate === undefined
    && !overrides.active.some(a => a.animeId === item.id && a.active);
}
