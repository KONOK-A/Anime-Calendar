import type { Anime } from './types.js';

export const SEARCH_QUERY_LIMIT = 120;
export const SEARCH_PAGE_SIZE = 12;

export type CatalogSearchItem = Pick<Anime, 'id' | 'title' | 'originalTitle' | 'season' | 'type'>;
export interface CatalogSearchResult {
  items: CatalogSearchItem[];
  total: number;
  page: number;
}

export function normalizeSearchTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
}
