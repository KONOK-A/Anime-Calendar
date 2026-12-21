import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { CacheStore } from '../server/cache.js';
import { searchCatalog } from '../server/catalog-search.js';
import { ratingCacheKey } from '../server/multi-ratings.js';
import { AnimeService, detailCacheKey } from '../server/service.js';
import { readCatalog } from '../server/sqlite/catalog.js';
import { compareLocalData } from '../server/sqlite/compare.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { importLocalCatalog } from '../server/sqlite/import.js';
import { readRatingSummaries } from '../server/sqlite/ratings.js';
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
const compare = () => compareLocalData(directory, overridesPath);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'calendar-compare-'));
  path = join(directory, databaseName);
  overridesPath = join(directory, 'overrides.json');
  const store = new CacheStore(directory);
  const base = structuredClone(rawCatalog);
  for (const item of base.items) item.sites.push({ site: 'mal', id: '77' });
  await store.write('catalog', base, at);
  await store.write('calendar', [{ items: [{ id: 1, type: 2, rating: { score: 8, total: 88 } }] }], at);
  for (const id of [1, 2]) await store.write(detailCacheKey('bgm:' + id), {
    id, name: '原名', rating: { score: id === 1 ? 6 : 9, total: 37 },
  }, earlier);
  const url = 'https://myanimelist.net/anime/77';
  await store.write(ratingCacheKey('mal', url), {
    url, provider: 'mal', status: 'ready', score: 7, maxScore: 10, votes: 100, fetchedAt: at,
  }, at);
  await writeFile(overridesPath, JSON.stringify({ version: 1, active: [], events: [
    { animeId: 'bgm:1', at: '2026-11-02T15:30:00Z', originalAt: '2026-10-26T15:30:00Z',
      status: 'scheduled', sourceUrl: 'https://example.com/notice' },
    { animeId: 'bgm:2', at: '2026-10-30T10:00:00Z', status: 'cancelled', sourceUrl: 'https://example.com/notice' },
  ] }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

it.each(['JSON', 'SQLite'])('%s HTTP 目录、周表、搜索、追番批次与四站评分可由 SQLite 重现', async backend => {
  await run();
  const db = openDatabase(path, { readOnly: true });
  const snapshot = readCatalog(db), summaries = readRatingSummaries(db);
  db.close();
  const upstream = vi.fn(async () => { throw Error('unexpected request'); });
  const options = { directory, now: () => now, fetcher: upstream, overridesPath };
  const service = backend === 'SQLite' ? await AnimeService.open(options) : new AnimeService(options);
  if (backend === 'JSON') await service.initialize();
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
    expect(summaries.get('bgm:1')).toMatchObject({ score: 7.5, count: 2 });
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
    expect(sortSeasonAnime(season.catalog!.items, 'rating', apiScores))
      .toEqual(sortSeasonAnime(snapshot.items, 'rating', summaries));
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.drain();
    service.close();
  }
});

it('核对不会创建数据库、访问上游或改写现有结果，评分人数差异即使不影响均分也会失败', async () => {
  const network = vi.fn(async () => { throw Error('offline'); });
  vi.stubGlobal('fetch', network);
  await expect(compare()).rejects.toThrow();
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await run();
  expect(await compare()).toMatchObject({ works: 2, ratingsChecked: 2, scored: 2 });
  const db = openDatabase(path);
  db.exec("UPDATE ratings SET votes=votes+1 WHERE provider='mal'");
  db.close();
  await expect(compare()).rejects.toThrow('评分差异涉及 2 部');
  const unchanged = openDatabase(path, { readOnly: true });
  expect(unchanged.prepare("SELECT votes FROM ratings WHERE provider='mal'").get()?.votes).toBe(101);
  unchanged.close();
  expect(network).not.toHaveBeenCalled();
});

it('日历撤下作品后完整重导不再沿用旧预览分，改用现有详情分', async () => {
  await run();
  const later = new Date(+now + 3600000);
  const store = new CacheStore(directory);
  await store.write('calendar', [{ items: [{ id: 2, type: 2 }] }], later.toISOString());
  await importLocalCatalog(directory, overridesPath, { now: later });
  const db = openDatabase(path, { readOnly: true });
  try {
    expect(readRatingSummaries(db).get('bgm:1')?.sources[0]).toMatchObject({ score: 6, votes: 37, fetchedAt: earlier });
  } finally { db.close(); }
  expect((await compare()).works).toBe(2);
});

it('旧库中同一张预览的小图可读，其他海报混入仍报告差异', async () => {
  const file = '00/11/1_A.jpg', base = 'https://lain.bgm.tv/pic/cover/';
  const images = { large: base + 'l/' + file, common: base + 'c/' + file, medium: base + 'm/' + file, small: base + 's/' + file };
  await new CacheStore(directory).write('calendar', [{ items: [{ id: 1, type: 2, images, rating: { score: 8, total: 88 } }] }], at);
  await run();
  function change(card: string) {
    const db = openDatabase(path);
    try {
      const result = db.prepare("UPDATE resources SET payload_json=json_set(payload_json,'$.images.card',?,'$.images.hero',?) WHERE kind='preview' AND source_key='1'").run(card, images.medium);
      expect(result.changes).toBe(1);
    } finally { db.close(); }
  }
  change(images.common);
  expect((await compare()).works).toBe(2);
  change(base + 'c/00/11/2_B.jpg');
  await expect(compare()).rejects.toThrow('资料内容');
});

it('数据库中的详情被单独改写也不能通过核对', async () => {
  await run();
  const db = openDatabase(path);
  db.exec("UPDATE resources SET payload_json='{}' WHERE kind='detail'");
  db.close();
  await expect(compare()).rejects.toThrow('资料内容');
});

it('导入后来源发生变化会报告不一致，重新导入后再通过', async () => {
  await run();
  await writeFile(overridesPath, JSON.stringify({ version: 1, active: [], events: [] }));
  await expect(compare()).rejects.toThrow('不一致');
  await run();
  expect((await compare()).works).toBe(2);
});
