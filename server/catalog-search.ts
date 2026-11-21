import { normalizeSearchTitle, SEARCH_PAGE_SIZE, type CatalogSearchItem, type CatalogSearchResult } from '../shared/catalog-search.js';
import type { Anime } from '../shared/types.js';

const indexes = new WeakMap<Anime[], { item: CatalogSearchItem; names: string[] }[]>();

function searchIndex(items: Anime[]) {
  const existing = indexes.get(items);
  if (existing) return existing;
  const index = items.map(({ id, title, originalTitle, season, type, aliases }) => ({
    item: { id, title, originalTitle, season, type },
    names: [...new Set([title, originalTitle, ...aliases].map(normalizeSearchTitle).filter(Boolean))],
  })).sort((a, b) => b.item.season.localeCompare(a.item.season));
  indexes.set(items, index);
  return index;
}

export function searchCatalog(items: Anime[], query: string, requestedPage: number): CatalogSearchResult {
  const key = normalizeSearchTitle(query);
  if (!key) return { items: [], total: 0, page: 1 };
  const words = query.normalize('NFKC').split(/\s+/u).map(normalizeSearchTitle).filter(Boolean);
  const matches: CatalogSearchItem[][] = [[], [], [], []];
  for (const entry of searchIndex(items)) {
    let rank = matches.length;
    for (const name of entry.names) {
      if (name === key) { rank = 0; break; }
      if (rank > 1 && name.startsWith(key)) rank = 1;
      else if (rank > 2 && name.includes(key)) rank = 2;
      else if (rank > 3 && words.length > 1 && words.every(word => name.includes(word))) rank = 3;
    }
    matches[rank]?.push(entry.item);
  }
  const results = matches.flat();
  const page = Math.max(1, Math.min(requestedPage, Math.ceil(results.length / SEARCH_PAGE_SIZE)));
  const start = (page - 1) * SEARCH_PAGE_SIZE;
  return { items: results.slice(start, start + SEARCH_PAGE_SIZE), total: results.length, page };
}
