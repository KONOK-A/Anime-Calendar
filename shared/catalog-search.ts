import type { Anime } from './types.js';
import { workFormat } from './work-format.js';

export const SEARCH_QUERY_LIMIT = 120;
export const SEARCH_PAGE_SIZE = 12;

export type CatalogSearchItem = Pick<Anime, 'id' | 'title' | 'originalTitle' | 'season' | 'type' | 'edition' | 'releaseEpisodes'>;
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

// Keep format hints out of aliases and identity matching. Genuine title
// matches always rank ahead of a query like "星旅 剧场版".
type SearchWork = Pick<Anime, 'type' | 'edition' | 'title' | 'originalTitle' | 'aliases'>;
export function createWorkMatcher(query: string) {
  const title = createCatalogMatcher(query);
  const phrase = query.normalize('NFKC').trim();
  const hint = /^(剧场版|劇場版|电影|特别篇|特別篇|特別編|OVA\b|OAD\b|SP\b)|(?:剧场版|劇場版|电影|特别篇|特別篇|特別編|\bOVA|\bOAD|\bSP)$/i.exec(phrase);
  if (!hint) return (names: readonly string[], _item?: SearchWork) => title(names);
  const rest = phrase.replace(hint[0], '').trim();
  const term = hint[0].toLowerCase();
  const token = /^(ova|oad|sp)$/.test(term) ? new RegExp('(?<![a-z])' + term + '(?![a-z])', 'i') : null;
  if (!token && !rest) return (names: readonly string[], _item?: SearchWork) => title(names);
  const match = createCatalogMatcher(rest);
  const type = term === 'ova' ? 'ova' : term === 'sp' || term.startsWith('特') ? 'special' : 'movie';
  return (names: readonly string[], item?: SearchWork) => {
    const rank = title(names);
    if (!item || rank === 0) return rank;
    const same = term === 'oad' ? item.edition === 'oad' : workFormat(item) === type;
    if (same && !rest) return 1;
    // Normalized names discard the spaces needed to distinguish OAD from ROAD.
    if (rank >= 0 && (!token || [item.title, item.originalTitle, ...item.aliases].some(name => token.test(name.normalize('NFKC'))))) return rank;
    return same && match(names) >= 0 ? 4 : -1;
  };
}
