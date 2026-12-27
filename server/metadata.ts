import type { Anime, AnimeDetail, CatalogSnapshot } from '../shared/types.js';
import { getAiringStatus } from '../shared/schedule.js';
import { watchMode } from '../shared/work-format.js';
import { adaptationFromTags } from '../shared/adaptation.js';
import { bangumiRating, coverVariants } from './bangumi-preview.js';
import { infoboxStaff } from './credits.js';
import { isRecord, safeUrl } from './normalize.js';

export type Metadata = Pick<AnimeDetail, 'summary' | 'image' | 'imageVariants' | 'episodes' | 'tags' | 'adaptation' | 'staff' | 'rating'>;

export function metadata(input: unknown, id: number): Metadata {
  if (!isRecord(input) || input.id !== id || typeof input.name !== 'string') throw new Error('作品详情响应无效');
  const images = isRecord(input.images) ? input.images : {};
  // total_episodes counts database chapters (including extras), not the declared run.
  const episodes = Number.isSafeInteger(input.eps) && Number(input.eps) > 0 ? Number(input.eps) : null;
  const rating = bangumiRating(input.rating);
  const image = safeUrl(images.large) ?? safeUrl(images.common) ?? safeUrl(images.medium);
  const tags = Array.isArray(input.tags) ? input.tags.filter(isRecord).filter((tag): tag is Record<string, unknown> & { name: string } => typeof tag.name === 'string') : [];
  return { summary: typeof input.summary === 'string' ? input.summary : '', image, imageVariants: coverVariants(images),
    episodes, rating, staff: infoboxStaff(input.infobox), tags: tags.map(tag => tag.name).slice(0, 12), adaptation: adaptationFromTags(tags.map(tag => ({ name: tag.name, count: typeof tag.count === 'number' ? tag.count : undefined }))) };
}

export function isHistorical(item: Anime, date: string, publishedAt: string, snapshot: CatalogSnapshot, now: Date) {
  if (!publishedAt || item.resumeDate !== undefined || snapshot.activeIds.includes(item.id)
    || snapshot.overrides.active.some(a => a.animeId === item.id && a.active)) return false;
  // A released film has no season finale. The snapshot still expires under
  // the same age policy as completed series, independent of streaming dates.
  const total = item.reviewedEpisodes === undefined ? item.releaseEpisodes : item.reviewedEpisodes;
  if (watchMode(item, total ?? null) === 'single' && /^\d{4}-\d\d-\d\d$/.test(item.begin)) {
    return item.begin <= publishedAt.slice(0, 10);
  }
  if (!date) return false;
  // Preserve older catalogs that don't specify end dates. In the current
  // year require a confirmed end, including network dates and exceptions.
  const year = publishedAt.slice(0, 4);
  if (date.slice(0, 4) < year && item.season.slice(0, 4) < year) return true;
  return date <= publishedAt.slice(0, 10) && getAiringStatus(item, snapshot, now.toISOString()) === 'ended';
}
