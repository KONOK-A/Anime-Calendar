import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CacheStore } from '../server/cache.js';
import { MultiRatingService } from '../server/multi-ratings.js';
import { openDatabase } from '../server/sqlite/database.js';
import { UpstreamClient } from '../server/upstream.js';

const item = { id: 'bgm:1', bangumiId: 1, externalIds: { mal: 42, aniList: 57 }, filmarksUrl: 'https://filmarks.com/animes/28/31' };
const bangumi = { rating: null, fetchedAt: null };
const now = new Date('2027-01-16T01:00:00Z');
let dir: string, db: ReturnType<typeof openDatabase>, store: CacheStore;
const services: MultiRatingService[] = [], clients: UpstreamClient[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'calendar-sqlite-scores-'));
  db = openDatabase(join(dir, 'test.sqlite'));
  store = new CacheStore(dir);
  vi.spyOn(store, 'read'); vi.spyOn(store, 'write');
});
afterEach(async () => {
  for (const service of services.splice(0)) { await service.drain(); service.close(); }
  for (const client of clients.splice(0)) client.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
  expect(store.read).not.toHaveBeenCalled(); expect(store.write).not.toHaveBeenCalled();
});
function start(fetch: (url: string) => Promise<Response>) {
  const upstream = new UpstreamClient(fetch); clients.push(upstream);
  const service = new MultiRatingService({ db, store, upstream, now: () => now });
  services.push(service);
  return service;
}
const film = () => new Response(`<link rel="canonical" href="${item.filmarksUrl}"><script type="application/ld+json">{"@type":"TVSeason","aggregateRating":{"ratingValue":3.6,"bestRating":5,"reviewCount":22}}</script>`);

it('三站以关联 ID 持久化，重启后同关联复用、不同季隔离，不读取旧文件', async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url === item.filmarksUrl) return film();
    if (url === 'https://graphql.anilist.co/') return Response.json({ data: { Media: { id: 57, type: 'ANIME', averageScore: null } } });
    return new Response('<link rel="canonical" href="https://myanimelist.net/anime/42"><div itemprop="aggregateRating" itemscope itemtype="http://schema.org/AggregateRating"><span itemprop="ratingValue">7.2</span><span itemprop="ratingCount">90</span></div>');
  });
  const first = start(fetch);
  const result = await first.get(item, bangumi, true);
  await first.drain(); first.close(); db.close();
  db = openDatabase(join(dir, 'test.sqlite'));
  expect(db.prepare('SELECT * FROM ratings ORDER BY provider').all()).toMatchObject([
    { provider: 'anilist', external_key: '57', status: 'unrated', score: null },
    { provider: 'filmarks', external_key: '28/31', score: 3.6, votes: 22 },
    { provider: 'mal', external_key: '42', score: 7.2, votes: 90, feed: 'mal-page' },
  ]);
  const restarted = start(fetch);
  expect(await restarted.get(item, bangumi, true)).toEqual(result);
  expect(await restarted.get({ ...item, id: 'bgm:2', bangumiId: 2 }, bangumi, true)).toEqual({
    ...result, sources: [{ ...result.sources[0], url: 'https://bgm.tv/subject/2' }, ...result.sources.slice(1)],
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect((await restarted.peek({ ...item, filmarksUrl: 'https://filmarks.com/animes/28/32' }, bangumi)).sources[2].status).toBe('unavailable');
  expect((await restarted.peek({ ...item, filmarksUrl: item.filmarksUrl + '?season=32' }, bangumi)).sources[2].status).toBe('unlinked');
});

it('MAL 官网读取已有 API 评分，Filmarks 旧记录即使同时间也能补齐人数', async () => {
  const insert = db.prepare('INSERT INTO ratings VALUES(?,?,?,?,?,?,?)');
  insert.run('mal', '42', 7, 30, 'ready', now.toISOString(), 'mal-api');
  insert.run('filmarks', '28/31', 3.6, null, 'ready', now.toISOString(), 'filmarks-legacy');
  const fetch = vi.fn(async () => film());
  const service = start(fetch);
  const result = await service.get({ ...item, externalIds: { mal: 42 } }, bangumi, true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.sources[1]).toMatchObject({ score: 7, votes: 30 });
  expect(result.sources[2]).toMatchObject({ score: 3.6, votes: 22 });
  expect(db.prepare("SELECT feed,votes FROM ratings WHERE provider='filmarks'").get()).toEqual({ feed: 'filmarks', votes: 22 });
});

it('写入失败明确提示且不污染已保存的旧分', async () => {
  db.exec("INSERT INTO ratings VALUES('filmarks','28/31',3,10,'ready','2027-01-14T00:00:00.000Z','filmarks'); PRAGMA query_only=ON");
  const service = start(async () => film());
  const result = await service.get({ ...item, externalIds: {} }, bangumi, true);
  expect(result.sources[2]).toMatchObject({ score: 3.6, error: expect.stringContaining('未保存') });
  expect(db.prepare('SELECT score,votes FROM ratings').get()).toEqual({ score: 3, votes: 10 });
});

it('读取故障只影响当前来源，不向访客暴露数据库错误或回读旧文件', async () => {
  const fetch = vi.fn(async () => film());
  const service = start(fetch);
  db.exec('ALTER TABLE ratings RENAME TO ratings_unavailable');
  const result = await service.peek({ ...item, externalIds: {} }, bangumi);
  expect(fetch).not.toHaveBeenCalled();
  expect(result.sources[2]).toMatchObject({ status: 'unavailable', error: '本地评分读取失败。' });
  db.exec('ALTER TABLE ratings_unavailable RENAME TO ratings');
  expect((await service.get({ ...item, externalIds: {} }, bangumi, true)).sources[2]).toMatchObject({ score: 3.6, votes: 22 });
});

it('刷新过程中入库的更新观测不会被旧结果覆盖，返回值与数据库一致', async () => {
  const service = start(async () => {
    db.exec("INSERT INTO ratings VALUES('filmarks','28/31',4,16,'ready','2027-01-16T01:00:01.000Z','filmarks')");
    return film();
  });
  const result = await service.get({ ...item, externalIds: {} }, bangumi, true);
  expect(result.sources[2]).toMatchObject({ score: 4, votes: 16 });
  expect(db.prepare('SELECT score,votes FROM ratings').get()).toEqual({ score: 4, votes: 16 });
});
