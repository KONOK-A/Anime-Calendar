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

/** Compile once per query. Both the server and large local libraries index normalized names. */
export function createCatalogMatcher(query: string) {
  const key = normalizeSearchTitle(query);
  const words = query.normalize('NFKC').split(/\s+/u).map(normalizeSearchTitle).filter(Boolean);
  return (names: readonly string[]): number => {
    if (!key) return -1;
    let best = -1;
    for (const name of names) {
      if (name === key) return 0;
      if (name.startsWith(key)) best = 1;
      else if (best !== 1 && name.includes(key)) best = 2;
      else if (best === -1 && words.length > 1 && words.every(word => name.includes(word))) best = 3;
    }
    return best;
  };
}
