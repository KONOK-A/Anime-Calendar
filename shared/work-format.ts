import type { Anime, AnimeType } from './types.js';

type Media = Pick<Anime, 'type' | 'edition'>;
export type WorkFormat = AnimeType | 'special';
export const formatLabels = { tv: 'TV', web: 'WEB', movie: '电影', ova: 'OVA / OAD', special: '特别篇' } as const;

export function isMedia(value: Record<string, unknown>): value is Record<string, unknown> & Media {
  const { type, edition } = value;
  if (type === 'tv' || type === 'web') return edition === undefined || edition === 'special';
  if (type === 'ova') return edition === undefined || edition === 'oad';
  return type === 'movie' && edition === undefined;
}

export function workFormat(item: Media): WorkFormat {
  return item.edition === 'special' ? 'special' : item.type;
}

export function formatLabel(item: Media) {
  if (item.type === 'ova') return item.edition === 'oad' ? 'OAD' : 'OVA';
  return formatLabels[workFormat(item)];
}

export function isRelease(item: Media) {
  return item.type === 'movie' || item.type === 'ova' || item.edition === 'special';
}

export function releaseLabel(item: Media & { onlineFilm?: boolean; releaseRegion?: 'JP' }) {
  if (item.type === 'movie' && item.onlineFilm) return '网络首发';
  if (item.releaseRegion === 'JP' && (item.type === 'movie' || item.type === 'ova' && item.edition !== 'oad')) return '日本上映';
  if (item.type === 'movie') return '上映';
  if (item.type === 'ova') return item.edition === 'oad' ? '随书发售' : '首次发售';
  return '首播';
}

export function supportsAiringFilter(item: Anime) {
  if (!isRelease(item)) return true;
  const count = item.reviewedEpisodes === undefined ? item.releaseEpisodes : item.reviewedEpisodes;
  // A volume count and release date alone do not imply a pending broadcast.
  if (item.type === 'movie' || count == null || count < 2) return false;
  return !!item.networkAiring?.rule.anchor || (item.edition === 'special' && !!item.broadcastRule.end);
}

export function watchMode(item: Media, total: number | null): 'single' | 'episodes' {
  return item.type === 'movie' || isRelease(item) && total === 1 ? 'single' : 'episodes';
}
