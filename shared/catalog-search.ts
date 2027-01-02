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

// Keep the original keys for literal matches. Only title search gets extra spellings:
// catalog identity, credit names and tags use normalizeSearchTitle directly.
const ornaments = /[☆★♡♥❤♪♫♬♩◆◇△▽~∼─<>`\u034f\u200b-\u200d\u2060\ufe0e\ufe0f]/gu;
const cross = /(?<=\p{L})×(?=\p{L})/gu;

export function indexWorkTitles(titles: string[]) {
  const names = [...new Set(titles.map(normalizeSearchTitle).filter(Boolean))];
  let variants: string[] | undefined;
  for (const name of names) {
    const plain = name.replace(ornaments, '');
    if (plain && plain !== name) (variants ??= []).push(plain);
    // HUNTER×HUNTER can also be typed with X. Keep 3×3 and ×××HOLiC intact.
    if (plain.includes('×')) {
      const latin = plain.replace(cross, 'x');
      if (latin !== plain) (variants ??= []).push(latin, plain.replace(cross, ''));
    }
  }
  return { names, expanded: variants && names.concat(variants) };
}

type TitleIndex = ReturnType<typeof indexWorkTitles>;

/** Compile once per query. Both the server and large local libraries index normalized names. */
export function createCatalogMatcher(query: string) {
  const key = normalizeSearchTitle(query);
  const words = query.normalize('NFKC').split(/\s+/u).map(normalizeSearchTitle).filter(Boolean);
  // Repeated terms must use separate occurrences in the same name (HUNTER HUNTER).
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  const terms = [...counts];
  function containsWords(name: string) {
    for (const [word, count] of terms) {
      let start = 0;
      for (let n = 0; n < count; n++) {
        const at = name.indexOf(word, start);
        if (at < 0) return false;
        start = at + word.length;
      }
    }
    return true;
  }
  return (names: readonly string[]): number => {
    if (!key) return -1;
    let best = -1;
    for (const name of names) {
      if (name === key) return 0;
      if (name.startsWith(key)) best = 1;
      else if (best !== 1 && name.includes(key)) best = 2;
      else if (best === -1 && words.length > 1 && containsWords(name)) best = 3;
    }
    return best;
  };
}

// Each level (exact, prefix, substring, words) has a literal and a fallback rank.
function rankTitle(query: string) {
  const plain = query.replace(ornaments, '');
  // Don't broaden a single letter or a symbol-only query. An explicit × stays significant.
  const expand = normalizeSearchTitle(plain).length >= 2;
  const literal = createCatalogMatcher(query);
  const match = expand && plain !== query ? createCatalogMatcher(plain) : literal;
  return ({ names, expanded }: TitleIndex) => {
    const rank = match(expand && expanded ? expanded : names);
    if (rank < 0) return -1;
    // Only recheck actual hits, and only when the work has alternative spellings.
    const direct = expand && expanded ? literal(names) === rank : match === literal;
    return rank * 2 + (direct ? 0 : 1);
  };
}

// Keep format hints out of aliases and identity matching. Genuine title
// matches always rank ahead of a query like "星旅 剧场版".
type SearchWork = Pick<Anime, 'type' | 'edition' | 'title' | 'originalTitle' | 'aliases'>;
export function createWorkMatcher(query: string) {
  const phrase = query.normalize('NFKC').trim();
  const title = rankTitle(phrase);
  const hint = /^(剧场版|劇場版|电影|特别篇|特別篇|特別編|OVA\b|OAD\b|SP\b)|(?:剧场版|劇場版|电影|特别篇|特別篇|特別編|\bOVA|\bOAD|\bSP)$/i.exec(phrase);
  if (!hint) return title;
  const rest = phrase.replace(hint[0], '').trim();
  const term = hint[0].toLowerCase();
  const token = /^(ova|oad|sp)$/.test(term) ? new RegExp('(?<![a-z])' + term + '(?![a-z])', 'i') : null;
  if (!token && !rest) return title;
  const match = rankTitle(rest);
  const type = term === 'ova' ? 'ova' : term === 'sp' || term.startsWith('特') ? 'special' : 'movie';
  return (names: TitleIndex, item?: SearchWork) => {
    const rank = title(names);
    if (!item || rank === 0) return rank;
    const same = term === 'oad' ? item.edition === 'oad' : workFormat(item) === type;
    if (same && !rest) return 2;
    // Normalized names discard the spaces needed to distinguish OAD from ROAD.
    if (rank >= 0 && (!token || [item.title, item.originalTitle, ...item.aliases].some(name => token.test(name.normalize('NFKC'))))) return rank;
    return same && match(names) >= 0 ? 8 : -1;
  };
}
