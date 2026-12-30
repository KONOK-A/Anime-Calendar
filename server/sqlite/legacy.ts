import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import type { CatalogSnapshot } from '../../shared/types.js';
import { validProviderRating, type RatingProvider } from '../../shared/scores.js';
import { filmarksKey, parseFilmarksUrl } from '../../shared/filmarks.js';
import { trustedCover } from '../bangumi-preview.js';
import { parseCacheEnvelope } from '../cache.js';
import { calendarDay, positive } from '../catalog-supplement.js';
import { normalizeCast, normalizeCharacterName, normalizeStaff } from '../credits.js';
import { malApiUrl } from '../multi-ratings.js';
import { instant } from '../normalize.js';
import { metadata } from '../metadata.js';

type Resource = readonly [kind: string, key: string, fetchedAt: string, json: string];
type Rating = [provider: RatingProvider, key: string, score: number | null, votes: number | null,
  status: 'ready' | 'unrated', fetchedAt: string, feed: string];

// File cache keys included the original GraphQL request. Keep them independent of live queries.
const legacyAniListBody = (id: number) => JSON.stringify({ query: `{Media(id:${id},type:ANIME){id type averageScore stats{scoreDistribution{score amount}}}}` });

export const detailCacheKey = (id: string) => `detail-${createHash('sha256').update(id).digest('hex').slice(0, 24)}`;
export const ratingCacheKey = (provider: Exclude<RatingProvider, 'bangumi'>, url: string) =>
  `ratings-${provider}-${createHash('sha256').update(url).digest('hex').slice(0, 24)}`;

// Only used when importing an earlier installation. Never write to the original files.
export class LegacyCache {
  constructor(private readonly directory: string) {}
  async read(key: string) {
    if (!/^(?:detail-[a-f0-9]{24}|ratings-(?:mal|anilist|filmarks)-[a-f0-9]{24}|(?:character-name|credits-persons|credits-characters)-[1-9]\d*)$/.test(key)) throw new Error('旧缓存键无效');
    return parseCacheEnvelope(JSON.parse(await readFile(join(this.directory, key + '.json'), 'utf8')));
  }
}

export function timestamp(value: string) {
  return calendarDay(value.slice(0, 10)) ? instant(value) : null;
}

function detailData(raw: unknown, id: number) {
  const detail = metadata(raw, id);
  detail.image = trustedCover(detail.image) ?? null;
  const images = detail.imageVariants;
  if (images) for (const size of ['thumb', 'card', 'hero'] as const) images[size] = trustedCover(images[size]) ?? null;
  return detail;
}

export async function importLegacyResources(directory: string, snapshot: CatalogSnapshot, time: number) {
  const resources: Resource[] = [], ratings: Rating[] = [];
  const files = new Set((await readdir(directory, { withFileTypes: true }))
    .filter(file => file.isFile() && file.name.endsWith('.json')).map(file => file.name.slice(0, -5)));
  const cache = new LegacyCache(directory);
  let skipped = 0;
  async function read<T>(key: string, parse: (raw: unknown) => T) {
    if (!files.delete(key)) return;
    try {
      const saved = await cache.read(key);
      const at = timestamp(saved.fetchedAt);
      if (at && Date.parse(at) <= time) return { data: parse(saved.data), at };
    } catch { /* Invalid optional cache entries are counted, never removed. */ }
    skipped++;
  }
  async function external(provider: Exclude<RatingProvider, 'bangumi'>, key: string, link: string, request: string, feed: string) {
    const saved = await read(ratingCacheKey(provider, request), raw => raw);
    if (!saved) return;
    const { data, at } = saved;
    if (!validProviderRating(data) || data.provider !== provider || data.url !== link ||
        !data.fetchedAt || timestamp(data.fetchedAt) !== at || (data.status !== 'ready' && data.status !== 'unrated')) {
      skipped++; return;
    }
    if (provider === 'filmarks' && (data as { filmarksCountsVersion?: unknown }).filmarksCountsVersion !== 1) feed = 'filmarks-legacy';
    ratings.push([provider, key, data.score, data.votes, data.status, at, feed]);
  }
  for (const item of snapshot.items) {
    const { mal, aniList } = item.externalIds ?? {};
    if (positive(mal)) {
      const link = `https://myanimelist.net/anime/${mal}`;
      await external('mal', String(mal), link, malApiUrl(mal), 'mal-api');
      await external('mal', String(mal), link, link, 'mal-page');
    }
    if (positive(aniList)) {
      await external('anilist', String(aniList), `https://anilist.co/anime/${aniList}`,
        `https://graphql.anilist.co/|${legacyAniListBody(aniList)}`, 'anilist');
    }
    const film = parseFilmarksUrl(item.filmarksUrl);
    if (film && item.filmarksUrl) await external('filmarks', filmarksKey(film), item.filmarksUrl, item.filmarksUrl, 'filmarks');

    const id = item.bangumiId;
    if (!positive(id)) continue;
    const key = String(id);
    const detail = await read(detailCacheKey(item.id), raw => detailData(raw, id));
    if (detail) {
      resources.push(['detail', key, detail.at, JSON.stringify(detail.data)]);
    }
    const staff = await read(`credits-persons-${key}`, normalizeStaff);
    if (staff) resources.push(['credits-persons', key, staff.at, JSON.stringify(staff.data)]);
    const cast = await read(`credits-characters-${key}`, normalizeCast);
    if (cast) resources.push(['credits-characters', key, cast.at, JSON.stringify(cast.data)]);
  }
  for (const file of files) {
    const match = file.match(/^character-name-([1-9]\d*)$/);
    if (!match || !positive(Number(match[1]))) continue;
    const name = await read(file, raw => normalizeCharacterName(raw, Number(match[1])));
    if (name) resources.push(['character-name', match[1], name.at, JSON.stringify(name.data)]);
  }

  return { resources, ratings, skipped };
}
