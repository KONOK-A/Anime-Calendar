import type { Anime } from '../shared/types.js';
import { isRecord } from './normalize.js';
import type { RatingLink } from './rating-links.js';
import type { UpstreamClient } from './upstream.js';

const linker = 'https://rhilip.github.io/BangumiExtLinker/data/anime_map.json';
const pairs = 'https://raw.githubusercontent.com/anime-and-manga/lists/refs/heads/main/anime-full.json';
const providers = ['mal', 'aniList'] as const;
type Ids = NonNullable<Anime['externalIds']>;
interface Match extends Ids {
  id: string; title: string; format: string; year: string;
  // Without a Bangumi mapping the original catalog ID must still be present on replay.
  anchor?: keyof Ids;
}
export interface RatingMap { at: string; rows: Match[]; counts: number[] }

const positive = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const numberId = (value: unknown) => typeof value === 'string' && /^[1-9]\d*$/.test(value) && positive(Number(value)) ? Number(value) : undefined;
function title(name: string, movie: boolean) {
  const normalized = name.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replaceAll('〜', '~');
  return movie ? normalized.replace(/^(映画|劇場版)/u, '') : normalized;
}
const format = (item: Anime) => item.edition ?? item.type;
const formats = { movie: ['MOVIE'], ova: ['OVA'], oad: ['OVA'], special: ['SPECIAL'], tv: ['TV', 'TV_SHORT'], web: ['ONA'] };

// Never choose a winner by feed order, even for a repeated ID outside our catalog.
function index<T>(table: Map<number, T | null>, id: number, value: T) {
  table.set(id, table.has(id) ? null : value);
}

export function buildRatingMap(items: Anime[], mappings: unknown[], anime: unknown[]): Omit<RatingMap, 'at'> {
  const byBgm = new Map<number, (Ids & { year: string }) | null>();
  const owners = { mal: new Map<number, number | null>(), aniList: new Map<number, number | null>() };
  for (const row of mappings) {
    if (!isRecord(row)) continue;
    const bgm = numberId(row.bgm_id);
    if (!bgm) continue;
    const mal = numberId(row.mal_id), aniList = numberId(row.anilist_id);
    if ((!mal && !aniList) || (row.mal_id != null && !mal) || (row.anilist_id != null && !aniList)) continue;
    if (mal) index(owners.mal, mal, bgm);
    if (aniList) index(owners.aniList, aniList, bgm);
    index(byBgm, bgm, { mal, aniList, year: typeof row.date === 'string' ? row.date.slice(0, 4) : '' });
  }
  type Pair = { mal?: number; aniList: number; native: string; type: string };
  const byMal = new Map<number, Pair | null>(), byAniList = new Map<number, Pair | null>();
  let usable = 0;
  for (const row of anime) {
    if (!isRecord(row) || !positive(row.idAL) || (row.idMal !== null && !positive(row.idMal))) continue;
    const pair = { mal: row.idMal ?? undefined, aniList: row.idAL, type: typeof row.type === 'string' ? row.type : '',
      native: isRecord(row.titles) && typeof row.titles.native === 'string' ? row.titles.native : '' };
    if (pair.native && pair.type) usable++;
    if (pair.mal) index(byMal, pair.mal, pair);
    index(byAniList, pair.aniList, pair);
  }
  const rows: Match[] = [];
  for (const item of items) {
    const ids = item.externalIds;
    if (ids?.mal && ids.aniList) continue;
    const ref = item.bangumiId ? byBgm.get(item.bangumiId) : undefined;
    const year = item.begin.slice(0, 4);
    if (ref === null || (ref?.year && ref.year !== year)) continue;
    const mal = ids?.mal ?? ref?.mal, aniList = ids?.aniList ?? ref?.aniList;
    const pair = aniList ? byAniList.get(aniList) : mal ? byMal.get(mal) : undefined;
    if (!pair || !formats[format(item)].includes(pair.type)) continue;
    const movie = item.type === 'movie', native = title(pair.native, movie);
    if (!native || native !== title(item.originalTitle, movie)) continue;
    if ((pair.mal && byMal.get(pair.mal) !== pair) || byAniList.get(pair.aniList) !== pair) continue;
    if (providers.some(key => {
      const id = pair[key];
      if (ids?.[key] && ids[key] !== id || ref?.[key] && ref[key] !== id) return true;
      return id && owners[key].has(id) && owners[key].get(id) !== item.bangumiId;
    })) continue;
    if (!providers.some(key => pair[key] && !ids?.[key])) continue;
    rows.push({ id: item.id, format: format(item), title: item.originalTitle, year, mal: pair.mal, aniList: pair.aniList,
      anchor: ref ? undefined : ids?.mal ? 'mal' : 'aniList' });
  }
  return { rows, counts: [byBgm.size, usable] };
}

export function applyRatingMap(items: Anime[], rows: Match[], reviewed: ReadonlyMap<string, RatingLink>) {
  const added = new Map<string, Ids>();
  if (!rows.length) return added;
  const candidates = new Map(rows.map(row => [row.id, row]));
  const owners = { mal: new Map<number, string | null>(), aniList: new Map<number, string | null>() };
  for (const item of items) {
    for (const key of providers) {
      const id = item.externalIds?.[key] ?? candidates.get(item.id)?.[key];
      if (id) index(owners[key], id, item.id);
    }
  }
  for (const [i, item] of items.entries()) {
    const row = candidates.get(item.id), ids = item.externalIds, review = reviewed.get(item.id);
    if (!row || row.format !== format(item) || row.title !== item.originalTitle || row.year !== item.begin.slice(0, 4)) continue;
    if (row.anchor && !ids?.[row.anchor]) continue;
    if (providers.some(key => {
      const id = row[key];
      return ids?.[key] && ids[key] !== id || review?.[key] && review[key].id !== id ||
        id && (review?.exclude?.[key] === id || owners[key].get(id) !== item.id);
    })) continue;
    const extra: Ids = {};
    for (const key of providers) if (row[key] && !ids?.[key]) extra[key] = row[key];
    if (!extra.mal && !extra.aniList) continue;
    added.set(item.id, extra);
    items[i] = { ...item, externalIds: { ...ids, ...extra } };
  }
  return added;
}

export async function fetchRatingMap(upstream: UpstreamClient, catalog: () => Anime[], previous?: RatingMap) {
  async function load(url: string) {
    const { bytes } = await upstream.request(url, { background: true, redirect: 'error', timeoutMs: 45_000, maxBytes: 16 * 1024 * 1024 });
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(data) || !data.length) throw new Error('评分编号表为空。');
    return data;
  }
  const mappings = await load(linker), anime = await load(pairs);
  const result = buildRatingMap(catalog(), mappings, anime);
  if (result.counts.some((count, i) => count < Math.max(1, (previous?.counts[i] ?? 0) * 0.9))) {
    throw new Error('评分编号表不完整。');
  }
  return result;
}
