import { readdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { AnimeRating, CatalogSnapshot } from '../../shared/types.js';
import { validProviderRating, type RatingProvider } from '../../shared/scores.js';
import { validRating } from '../../shared/ratings.js';
import { ARCHIVE_RATING_AGE, type ArchiveIndex } from '../archive.js';
import { selectBangumiRating, type BangumiRatingSources } from '../rating-policy.js';
import { trustedCover } from '../bangumi-preview.js';
import { CacheStore } from '../cache.js';
import { calendarDay, positive } from '../catalog-supplement.js';
import { normalizeCast, normalizeCharacterName, normalizeStaff } from '../credits.js';
import { aniListBody, malApiUrl, ratingCacheKey } from '../multi-ratings.js';
import { instant } from '../normalize.js';
import { detailCacheKey, isHistorical, metadata } from '../metadata.js';
import { ratingWriter } from './provider-ratings.js';
import type { BangumiPreview } from '../bangumi-preview.js';

type Resource = readonly [kind: string, key: string, fetchedAt: string, json: string];
type Rating = [provider: RatingProvider, key: string, score: number | null, votes: number | null,
  status: 'ready' | 'unrated', fetchedAt: string, feed: string];

function timestamp(value: string) {
  return calendarDay(value.slice(0, 10)) ? instant(value) : null;
}

function detailData(raw: unknown, id: number) {
  const detail = metadata(raw, id);
  detail.image = trustedCover(detail.image) ?? null;
  const images = detail.imageVariants;
  if (images) for (const size of ['thumb', 'card', 'hero'] as const) images[size] = trustedCover(images[size]) ?? null;
  return detail;
}

export async function loadResources(directory: string | null, snapshot: CatalogSnapshot, archive: ArchiveIndex,
  previews: ReadonlyMap<string, { at: number; rating: AnimeRating | null; images?: BangumiPreview['images']; imageAt?: number }>, now: Date, legacy = false) {
  const resources: Resource[] = [], ratings: Rating[] = [];
  const store = directory ? new CacheStore(directory) : null, time = now.getTime();
  const files = new Set(directory ? (await readdir(directory, { withFileTypes: true }))
    .filter(file => file.isFile() && file.name.endsWith('.json')).map(file => file.name.slice(0, -5)) : []);
  let skipped = 0;

  // Derive every lookup from a known identity. Never open arbitrary JSON in the cache directory.
  async function read<T>(key: string, parse: (raw: unknown) => T) {
    if (!store || !files.delete(key)) return;
    const saved = await store.read(key, parse);
    const at = saved && timestamp(saved.fetchedAt);
    if (!saved || !at || Date.parse(at) > time) { skipped++; return; }
    return { data: saved.data, at };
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
  const archived = new Map<string, BangumiRatingSources['archive']>();
  const publishedAt = timestamp(archive.publishedAt);
  for (const item of snapshot.items) {
    const { mal, aniList } = item.externalIds ?? {};
    if (store && positive(mal)) {
      const link = `https://myanimelist.net/anime/${mal}`;
      await external('mal', String(mal), link, malApiUrl(mal), 'mal-api');
      await external('mal', String(mal), link, link, 'mal-page');
    }
    if (store && positive(aniList)) {
      await external('anilist', String(aniList), `https://anilist.co/anime/${aniList}`,
        `https://graphql.anilist.co/|${aniListBody(aniList)}`, 'anilist');
    }
    const film = item.filmarksUrl?.match(/^https:\/\/filmarks\.com\/animes\/([1-9]\d*\/[1-9]\d*)$/);
    if (store && film) await external('filmarks', film[1], film[0], film[0], 'filmarks');

    const id = item.bangumiId;
    if (!positive(id)) continue;
    const key = String(id);
    const detail = store && await read(detailCacheKey(item.id), raw => detailData(raw, id));
    if (detail) {
      resources.push(['detail', key, detail.at, JSON.stringify(detail.data)]);
    }
    const preview = previews.get(item.id);
    if (preview && (validRating(preview.rating) || !legacy && preview.images?.card) && Number.isSafeInteger(preview.at) && preview.at >= 0 && preview.at <= time) {
      resources.push(['preview', key, new Date(preview.at).toISOString(), JSON.stringify(legacy ? { rating: preview.rating } : preview)]);
    }
    const row = archive.get(item);
    if (row && publishedAt && Date.parse(publishedAt) <= time) {
      const historical = isHistorical(item, row.date, archive.publishedAt, snapshot.activeIds, snapshot.overrides);
      const { id, name, cn, aliases, type, date, end, include, rating, tags, episodes, summary } = row;
      resources.push(['archive', key, publishedAt, JSON.stringify(legacy
        ? { summary, tags, episodes: historical ? episodes : null, date }
        : { id, name, cn, aliases, type, date, end, include, rating, tags, episodes, summary })]);
      if (row.rating) archived.set(key, { historical, at: Date.parse(publishedAt), rating: row.rating });
    }
    if (!store) continue;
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

  return {
    skipped,
    resources: resources as readonly Resource[],
    write(db: DatabaseSync, reuseArchive = false) {
      // Archive is a replaceable fallback. Recover the latest online observation even if its JSON file has been evicted.
      if (!reuseArchive) {
        db.exec("DELETE FROM ratings WHERE feed='archive'");
        if (!archive.partial) db.exec("DELETE FROM resources WHERE kind='archive'");
      }
      else if (publishedAt && time >= Date.parse(publishedAt) + ARCHIVE_RATING_AGE) {
        db.exec("DELETE FROM ratings WHERE feed='archive'");
      }
      const resource = db.prepare(`INSERT INTO resources(kind,source_key,fetched_at,payload_json) VALUES(?,?,?,?)
        ON CONFLICT(kind,source_key) DO UPDATE SET fetched_at=excluded.fetched_at,payload_json=excluded.payload_json
        WHERE excluded.fetched_at>resources.fetched_at`);
      for (const row of resources) if (!reuseArchive || row[0] !== 'archive') resource.run(...row);
      // The policy already chose one Bangumi observation. A tie may update
      // its feed, while an older import never overwrites a newer online score.
      const rating = ratingWriter(db);
      const sources = new Map<string, BangumiRatingSources>();
      for (const [key, archive] of archived) sources.set(key, { archive });
      for (const row of db.prepare(`SELECT kind, source_key, fetched_at, json_extract(payload_json,'$.rating') AS rating
          FROM resources WHERE kind IN ('detail','preview')`).iterate()) {
        const key = String(row.source_key), values = sources.get(key) ?? {};
        values[row.kind === 'detail' ? 'detail' : 'preview'] = { at: Date.parse(String(row.fetched_at)), rating: JSON.parse(String(row.rating)) };
        sources.set(key, values);
      }
      for (const [key, values] of sources) {
        const selected = selectBangumiRating(time, values);
        if (!selected) continue;
        const value = selected.rating;
        rating.run('bangumi', key, value?.score ?? null, value?.total ?? null,
          value ? 'ready' : 'unrated', new Date(selected.at).toISOString(), selected.feed);
      }
      for (const row of ratings) rating.run(...row);
    },
  };
}
