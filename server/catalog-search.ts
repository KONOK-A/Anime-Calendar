import { createCatalogMatcher, normalizeSearchTitle, SEARCH_PAGE_SIZE, type CatalogSearchItem, type CatalogSearchResult } from '../shared/catalog-search.js';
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
  const match = createCatalogMatcher(query);
  const matches: CatalogSearchItem[][] = [[], [], [], []];
  for (const entry of searchIndex(items)) {
    const rank = match(entry.names);
    matches[rank]?.push(entry.item);
  }
  const results = matches.flat();
  const page = Math.max(1, Math.min(requestedPage, Math.ceil(results.length / SEARCH_PAGE_SIZE)));
  const start = (page - 1) * SEARCH_PAGE_SIZE;
  return { items: results.slice(start, start + SEARCH_PAGE_SIZE), total: results.length, page };
}
