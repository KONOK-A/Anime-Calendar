import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { CacheStore } from '../server/cache.js';
import { searchCatalog } from '../server/catalog-search.js';
import { writeLegacyCache } from './support/legacy-cache.js';
import { detailCacheKey, ratingCacheKey } from '../server/sqlite/legacy.js';
import { AnimeService } from '../server/service.js';
import { readCatalog } from '../server/sqlite/catalog.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { importLocalCatalog } from '../server/sqlite/import.js';
import { scales, summarizeRatings, ratingProviders } from '../shared/scores.js';
import { buildSchedule, weekWindow } from '../shared/schedule.js';
import type { RatingSummary } from '../shared/scores.js';
import type { CatalogView, SeasonRatings } from '../shared/types.js';
import { sortSeasonAnime } from '../src/season-sort.js';
import { rawCatalog } from './fixtures.js';
import { listenTestServer } from './support/listen.js';

const now = new Date('2026-10-29T04:00:00.000Z');
const at = now.toISOString(), earlier = new Date(+now - 3600000).toISOString();
let directory: string, overridesPath: string, path: string;
const run = () => importLocalCatalog(directory, overridesPath, { now });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'calendar-compare-'));
  path = join(directory, databaseName);
  overridesPath = join(directory, 'overrides.json');
  const store = new CacheStore(directory);
  const base = structuredClone(rawCatalog);
  for (const item of base.items) item.sites.push({ site: 'mal', id: '77' });
  await store.write('catalog', base, at);
  await store.write('calendar', [{ items: [{ id: 1, type: 2, rating: { score: 8, total: 88 } }] }], at);
  for (const id of [1, 2]) await writeLegacyCache(directory, detailCacheKey('bgm:' + id), {
    id, name: '原名', rating: { score: id === 1 ? 6 : 9, total: 37 },
  }, earlier);
  const url = 'https://myanimelist.net/anime/77';
  await writeLegacyCache(directory, ratingCacheKey('mal', url), {
    url, provider: 'mal', status: 'ready', score: 7, maxScore: 10, votes: 100, fetchedAt: at,
  }, at);
  await writeFile(overridesPath, JSON.stringify({ version: 1, active: [], events: [
    { animeId: 'bgm:1', at: '2026-11-02T15:30:00Z', originalAt: '2026-10-26T15:30:00Z',
      status: 'scheduled', sourceUrl: 'https://example.com/notice' },
    { animeId: 'bgm:2', at: '2026-10-30T10:00:00Z', status: 'cancelled', sourceUrl: 'https://example.com/notice' },
  ] }));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it('离线导入后 HTTP 目录、周表、搜索、追番批次与四站评分均由 SQLite 提供', async () => {
  await run();
  const db = openDatabase(path, { readOnly: true });
  const snapshot = readCatalog(db);
  const summaries = new Map(snapshot.items.map(item => {
    const preview = item.id === 'bgm:1';
    return [item.id, summarizeRatings(ratingProviders.map(provider => {
      const maxScore = scales[provider];
      if (provider === 'bangumi') return { provider, maxScore, url: 'https://bgm.tv/subject/' + item.bangumiId,
        status: 'ready', score: preview ? 8 : 9, votes: preview ? 88 : 37, fetchedAt: preview ? at : earlier };
      if (provider === 'mal') return { provider, maxScore, url: 'https://myanimelist.net/anime/77',
        status: 'ready', score: 7, votes: 100, fetchedAt: at };
      return { provider, maxScore, url: null, status: 'unlinked', score: null, votes: null, fetchedAt: null };
    }), item.season)] as const;
  }));
  db.close();
  const upstream = vi.fn(async () => { throw Error('unexpected request'); });
  const options = { directory, now: () => now, fetcher: upstream, overridesPath };
  const service = await AnimeService.open(options);
  const server = await listenTestServer(createServer(createApp(service, join(directory, 'client'))));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no server');
    const get = async <T>(url: string) => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/api/' + url);
      expect(response.status).toBe(200);
      return await response.json() as T;
    };
    expect(await get('catalog')).toEqual(snapshot);
    expect(await get('catalog/search?q=' + encodeURIComponent('星之旅'))).toEqual(searchCatalog(snapshot.items, '星之旅', 1));
    const partial = await get<CatalogView>('catalog/items?ids=bgm:1,bd:lost');
    expect(partial.missingIds).toEqual(['bd:lost']);
    expect(partial.catalog?.items).toEqual(snapshot.items.slice(0, 1));
    for (const timezone of ['Asia/Shanghai', 'Asia/Tokyo'] as const) {
      for (const week of ['2026-10-26', '2026-11-02']) {
        const view = await get<CatalogView>('catalog/weekly?season=2026-4&week=' + week + '&timezone=' + timezone);
        const window = weekWindow(week + 'T12:00:00Z', timezone);
        expect(buildSchedule(view.catalog!, window)).toEqual(buildSchedule(snapshot, window));
      }
    }
    const detail = await get('anime/bgm:1');
    expect(detail).toMatchObject({ rating: { score: 8, total: 88 }, detailFetchedAt: earlier });
    expect(summaries.get('bgm:1')).toMatchObject({ score: 7.7, count: 2 });
    expect(await get('anime/bgm:1/ratings?wait=1')).toMatchObject(summaries.get('bgm:1')!);
    await get('catalog/ratings?season=2026-4');
    await service.drain();
    const scores = await get<SeasonRatings>('catalog/ratings?season=2026-4');
    expect(scores.status).toBe('ready');
    const apiScores = new Map<string, RatingSummary>();
    for (const entry of scores.entries) {
      expect(entry.summary).toMatchObject(summaries.get(entry.id)!);
      apiScores.set(entry.id, entry.summary!);
    }
    const season = await get<CatalogView>('catalog/season?season=2026-4');
    const ranked = await get<{ items: { id: string; score: number }[] }>('catalog/search?discover=1&season=2026-4&sort=rating');
    expect(ranked.items.map(({ id, score }) => [id, score])).toEqual(
      sortSeasonAnime(season.catalog!.items, 'rating', apiScores).map(item => [item.id, season.cardRatings![item.id].score]));
    expect(sortSeasonAnime(season.catalog!.items, 'rating', apiScores))
      .toEqual(sortSeasonAnime(snapshot.items, 'rating', summaries));
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.drain();
    service.close();
  }
});

it('日历撤下作品后完整重导不再沿用旧预览分，改用现有详情分', async () => {
  await run();
  const later = new Date(+now + 3600000);
  const store = new CacheStore(directory);
  await store.write('calendar', [{ items: [{ id: 2, type: 2 }] }], later.toISOString());
  await importLocalCatalog(directory, overridesPath, { now: later });
  const db = openDatabase(path, { readOnly: true });
  try {
    expect(db.prepare("SELECT score,votes,fetched_at AS fetchedAt FROM ratings WHERE provider='bangumi' AND external_key='1'").get()).toMatchObject({ score: 6, votes: 37, fetchedAt: earlier });
  } finally { db.close(); }
});

it('服务器空闲补分后，缓存的季度卡片、搜索与详情使用同一笔新评分', async () => {
  await run();
  const db = openDatabase(path);
  try { db.exec("UPDATE ratings SET fetched_at='2026-10-01T00:00:00.000Z' WHERE provider='mal' AND external_key='77'"); }
  finally { db.close(); }
  const upstream = vi.fn(async () => new Response(`<link rel="canonical" href="https://myanimelist.net/anime/77">
    <div itemprop="aggregateRating" itemscope itemtype="http://schema.org/AggregateRating">
    <span itemprop="ratingValue">9</span><span itemprop="ratingCount">503</span></div>`));
  const service = await AnimeService.open({ directory, now: () => now, fetcher: upstream, overridesPath });
  const server = await listenTestServer(createServer(createApp(service, join(directory, 'client'))));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no server');
    const get = async (url: string) => {
      const res = await fetch('http://127.0.0.1:' + address.port + '/api/' + url);
      expect(res.status).toBe(200);
      return res.json();
    };
    const season = 'catalog/season?season=2026-4';
    expect((await get(season)).cardRatings['bgm:1'].score).toBe(7.7);
    expect(upstream).not.toHaveBeenCalled();
    await service.maintainRatings();
    const updated = await get(season);
    expect(updated.ratingVersion).toBe(1);
    expect(updated.cardRatings['bgm:1'].score).toBe(8.7);
    expect(await get('ratings?ids=bgm:1')).toMatchObject([{ id: 'bgm:1', score: 8.7, season: '2026-4' }]);
    expect(await get('catalog/search?discover=1&q=星旅&minScore=8.7')).toMatchObject({ total: 1 });
    expect(await get('catalog/search?discover=1&q=星旅&minScore=8.8')).toMatchObject({ total: 0 });
    expect(await get('catalog/search?discover=1&q=星旅&minScore=8')).toMatchObject({ items: [{ id: 'bgm:1', score: 8.7 }] });
    const detail = await get('anime/bgm:1/ratings?wait=1');
    expect(detail.score).toBe(8.7);
    expect(detail.sources[1]).toMatchObject({ provider: 'mal', score: 9, votes: 503 });
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.drain();
    service.close();
  }
});
