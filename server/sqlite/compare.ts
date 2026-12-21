import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { buildSchedule, effectiveActiveIds, weekWindow } from '../../shared/schedule.js';
import { summarizeRatings, validProviderRating, type RatingSummary } from '../../shared/scores.js';
import type { CatalogSnapshot } from '../../shared/types.js';
import { CacheStore } from '../cache.js';
import { coverVariants } from '../bangumi-preview.js';
import { searchCatalog } from '../catalog-search.js';
import { MultiRatingService, malApiUrl, ratingCacheKey } from '../multi-ratings.js';
import { reviewedRatingLink } from '../rating-links.js';
import { ratingTime, selectBangumiRating } from '../rating-policy.js';
import { AnimeService, detailCacheKey, isHistorical, metadata } from '../service.js';
import { UpstreamClient } from '../upstream.js';
import { canonicalSnapshot, readCatalog, type LocalCatalog } from './catalog.js';
import { checkDatabase, databaseName, openDatabase } from './database.js';
import { readRatingSummaries } from './ratings.js';
import { loadResources } from './resources.js';

// Limit the cache-only service to regular files that existed when verification started.
// Avoid probing thousands of absent entries and never queue old data for a network refresh.
async function jsonRatings(directory: string, local: LocalCatalog, at: Date) {
  const files = new Set((await readdir(directory, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name));
  class SnapshotCache extends CacheStore {
    override async read<T>(key: string, validate: (value: unknown) => T) {
      return files.has(key + '.json') ? super.read(key, validate) : null;
    }
  }
  const store = new SnapshotCache(directory);
  const upstream = new UpstreamClient(async () => { throw new Error('校验不可访问上游。'); });
  const service = new MultiRatingService({ store, upstream, now: () => at,
    filmarksLink: item => reviewedRatingLink(item, local.ratingLinks)?.filmarks });
  const result: RatingSummary[] = [];
  try {
    for (const item of local.snapshot.items) {
      const cached = item.bangumiId && await store.read(detailCacheKey(item.id), raw => metadata(raw, item.bangumiId!).rating);
      const archiveRow = local.archive.get(item);
      const selected = selectBangumiRating(at.getTime(), {
        detail: cached ? { at: ratingTime(cached.fetchedAt), rating: cached.data } : undefined,
        preview: local.previews.get(item.id),
        archive: archiveRow ? { at: ratingTime(local.archive.publishedAt), rating: archiveRow.rating,
          historical: isHistorical(item, archiveRow.date, local.archive.publishedAt, local.snapshot.activeIds, local.snapshot.overrides) } : undefined,
      });
      const { sources } = await service.peekStored(item, {
        rating: selected?.rating ?? null, fetchedAt: selected ? new Date(selected.at).toISOString() : null,
        fetchFailed: !selected,
      });
      // A machine may have both MAL cache formats. Check both without reading credentials.
      const mal = item.externalIds?.mal;
      if (mal) {
        const api = await store.read(ratingCacheKey('mal', malApiUrl(mal)), raw => raw);
        const index = sources.findIndex(s => s.provider === 'mal');
        const page = sources[index]!;
        if (api && validProviderRating(api.data) && api.data.provider === 'mal' && api.data.url === page.url &&
            (!page.fetchedAt || Date.parse(api.fetchedAt) >= Date.parse(page.fetchedAt))) {
          sources[index] = { ...api.data, fetchedAt: api.fetchedAt };
        }
      }
      result.push(summarizeRatings(sources.map(({ provider, maxScore, url, status, votes, score, fetchedAt }) => ({
        provider, maxScore, url, status, votes, score, fetchedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null,
      }))));
    }
  } finally { service.close(); upstream.close(); }
  return result;
}

function compareWeeks(before: CatalogSnapshot, after: CatalogSnapshot, now: string) {
  const times = new Set([now, ...before.overrides.events.flatMap(e => e.originalAt ? [e.originalAt, e.at] : [e.at])]);
  const counts = [];
  for (const zone of ['Asia/Shanghai', 'Asia/Tokyo'] as const) {
    const currentStart = weekWindow(now, zone).start;
    const weeks = new Map([...times].map(time => {
      const window = weekWindow(time, zone);
      return [window.start, window];
    }));
    let current = 0;
    for (const window of weeks.values()) {
      const expected = buildSchedule(before, window);
      if (window.start === currentStart) current = expected.length;
      if (!isDeepStrictEqual(expected, buildSchedule(after, window))) throw new Error(`周表差异：${zone} ${window.start}`);
    }
    counts.push({ zone, windows: weeks.size, eventsAtImportWeek: current });
  }
  return counts;
}

async function compareResources(directory: string, local: LocalCatalog, at: Date, db: DatabaseSync) {
  const legacy = !db.prepare("SELECT context_json FROM sync_state WHERE source='projection'").get()?.context_json;
  const batch = await loadResources(directory, local.snapshot, local.archive, local.previews, at, legacy);
  if (batch.skipped) throw new Error(`有 ${batch.skipped} 条本地缓存未通过校验，无法确认完整一致。`);
  const entries = new Map(batch.resources.map(row => [row[0] + ':' + row[1], row]));
  for (const row of db.prepare('SELECT * FROM resources').iterate()) {
    const key = row.kind + ':' + row.source_key;
    const expected = entries.get(key);
    const stored = JSON.parse(String(row.payload_json));
    // Only the old, matching /c/ + /m/ pair represents the same preview.
    // Keep comparing the thumbnail, filename, timestamps and all other fields.
    const images = row.kind === 'preview' && stored?.images;
    if (typeof images?.hero === 'string' && images.hero.startsWith('https://lain.bgm.tv/pic/cover/m/')
        && images.card === images.hero.replace('/cover/m/', '/cover/c/')) {
      const { card, hero } = coverVariants(images);
      Object.assign(images, { card, hero });
    }
    if (!expected || expected[2] !== row.fetched_at || !isDeepStrictEqual(JSON.parse(expected[3]), stored)) {
      throw new Error('SQLite 资料内容或更新时间与当前缓存不一致。');
    }
    entries.delete(key);
  }
  if (entries.size) throw new Error(`SQLite 缺少 ${entries.size} 条本地资料。`);
  return batch.resources.length;
}

export async function compareLocalData(directory: string, overridesPath: string) {
  const db = openDatabase(join(directory, databaseName), { readOnly: true });
  try {
    db.exec('BEGIN');
    checkDatabase(db);
    const imported = db.prepare("SELECT checked_at FROM sync_state WHERE source='projection' AND scope='all'").get();
    if (!imported) throw new Error('未找到已完成的导入。');
    // Freeze time for expiring Archive ratings, season changes and ended schedules.
    const at = new Date(String(imported.checked_at));
    const start = performance.now();
    const local = await AnimeService.readLocalCatalog(directory, overridesPath, at);
    const before = canonicalSnapshot(db, local.snapshot);
    const jsonMs = Math.round(performance.now() - start);
    const readStart = performance.now();
    const after = readCatalog(db);
    const sqliteMs = Math.round(performance.now() - readStart);
    const expected = JSON.parse(JSON.stringify(before)) as CatalogSnapshot;
    if (!isDeepStrictEqual(expected, after)) {
      const index = expected.items.findIndex((item, i) => !isDeepStrictEqual(item, after.items[i]));
      throw new Error(index < 0 ? '目录数量、放送名单或人工修正不一致。' : `目录字段或顺序不一致，第 ${index+1} 部。`);
    }

    const active = effectiveActiveIds(before);
    const seasons = new Set(before.items.map(a => a.season));
    const seasonRows = db.prepare(`SELECT p.public_id, a.active FROM anime a JOIN public_ids p ON p.anime_id=a.id AND p.main=1
      WHERE a.listed=1 AND a.season=? ORDER BY a.sort_order`);
    for (const season of seasons) {
      const ids = before.items.filter(a => a.season === season).map(a => a.id);
      const rows = seasonRows.all(season);
      if (rows.length !== ids.length || rows.some((r, i) => r.public_id !== ids[i] || !!r.active !== active.has(ids[i]!))) {
        throw new Error(`季度顺序或在播状态不一致：${season}。`);
      }
    }
    const weekly = compareWeeks(before, after, at.toISOString());
    const queries = new Set<string>();
    const step = Math.max(1, Math.floor(before.items.length / 24));
    for (let i = 0; i < before.items.length; i += step) {
      const item = before.items[i]!;
      for (const name of [item.title, item.originalTitle, item.aliases.at(-1)]) if (name) queries.add(name.slice(0, 8));
    }
    for (const q of queries) {
      if (!isDeepStrictEqual(searchCatalog(before.items, q, 1), searchCatalog(after.items, q, 1))) throw new Error('搜索结果不一致。');
    }
    const cached = await jsonRatings(directory, local, at);
    const stored = readRatingSummaries(db);
    const different = before.items.filter((item, i) => !isDeepStrictEqual(cached[i], stored.get(item.id)));
    if (different.length) throw new Error(`评分差异涉及 ${different.length} 部作品，首个 ID 为 ${different[0]!.id}。`);
    const resources = await compareResources(directory, local, at, db);
    return { at: at.toISOString(), works: before.items.length, seasons: seasons.size, weekly, resources,
      searches: queries.size, ratingsChecked: stored.size, scored: cached.filter(summary => summary.count > 0).length,
      catalogLoadMs: { json: jsonMs, sqlite: sqliteMs } };
  } finally { db.close(); }
}
