import { createWorkMatcher, normalizeSearchTitle, SEARCH_PAGE_SIZE, type CatalogSearchItem, type CatalogSearchResult } from '../shared/catalog-search.js';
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
  const match = createWorkMatcher(query);
  const matches: Anime[][] = [[], [], [], [], []];
  for (const entry of searchIndex(items)) {
    const rank = match(entry.names, entry.item);
    matches[rank]?.push(entry.item);
  }
  return matches.flat();
}

// The search page can add a work to the library without opening its detail first.
export function searchItem(item: Anime): CatalogSearchItem {
  const { id, title, originalTitle, season, type, edition } = item;
  const total = item.reviewedEpisodes === undefined ? item.releaseEpisodes : item.reviewedEpisodes;
  return {
    id, title, originalTitle, season, type, ...(edition && { edition }),
    ...(total && (type === 'ova' || edition === 'special') && { releaseEpisodes: total }),
  };
}

export function searchCatalog(items: Anime[], query: string, requestedPage: number): CatalogSearchResult {
  const results = matchingTitles(items, query);
  const page = Math.max(1, Math.min(requestedPage, Math.ceil(results.length / SEARCH_PAGE_SIZE)));
  const start = (page - 1) * SEARCH_PAGE_SIZE;
  const pageItems = results.slice(start, start + SEARCH_PAGE_SIZE).map(searchItem);
  return { items: pageItems, total: results.length, page };
}
