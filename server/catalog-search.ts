import { createCatalogMatcher, normalizeSearchTitle, SEARCH_PAGE_SIZE, type CatalogSearchResult } from '../shared/catalog-search.js';
import type { Anime } from '../shared/types.js';

const indexes = new WeakMap<Anime[], { item: Anime; names: string[] }[]>();

function searchIndex(items: Anime[]) {
  const existing = indexes.get(items);
  if (existing) return existing;
  const index = items.map(item => ({
    item,
    names: [...new Set([item.title, item.originalTitle, ...item.aliases].map(normalizeSearchTitle).filter(Boolean))],
  })).sort((a, b) => b.item.season.localeCompare(a.item.season));
  indexes.set(items, index);
  return index;
}

export function matchingTitles(items: Anime[], query: string) {
  const match = createCatalogMatcher(query);
  const matches: Anime[][] = [[], [], [], []];
  for (const entry of searchIndex(items)) {
    const rank = match(entry.names);
    matches[rank]?.push(entry.item);
  }
  return matches.flat();
}

export function searchCatalog(items: Anime[], query: string, requestedPage: number): CatalogSearchResult {
  const results = matchingTitles(items, query);
  const page = Math.max(1, Math.min(requestedPage, Math.ceil(results.length / SEARCH_PAGE_SIZE)));
  const start = (page - 1) * SEARCH_PAGE_SIZE;
  const pageItems = results.slice(start, start + SEARCH_PAGE_SIZE).map(({ id, title, originalTitle, season, type }) =>
    ({ id, title, originalTitle, season, type }));
  return { items: pageItems, total: results.length, page };
}
