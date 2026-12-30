import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Anime } from '../shared/types.js';
import { MultiRatingService } from '../server/multi-ratings.js';
import { openDatabase } from '../server/sqlite/database.js';
import { UpstreamClient } from '../server/upstream.js';

vi.mock('../server/cache.js', () => { throw new Error('评分服务不应再加载旧文件缓存'); });

const item = { id: 'bgm:1', bangumiId: 1, externalIds: { mal: 42, aniList: 57 }, filmarksUrl: 'https://filmarks.com/animes/28/31' };
const bangumi = { rating: null, fetchedAt: null };
const now = new Date('2027-01-16T01:00:00Z');
let dir: string, db: ReturnType<typeof openDatabase>;
const services: MultiRatingService[] = [], clients: UpstreamClient[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'calendar-sqlite-scores-'));
  db = openDatabase(join(dir, 'test.sqlite'));
});
afterEach(async () => {
  for (const service of services.splice(0)) { await service.drain(); service.close(); }
  for (const client of clients.splice(0)) client.close();
  db.close();
  const files = await readdir(dir);
  await rm(dir, { recursive: true, force: true });
  expect(files).toEqual(['test.sqlite']);
});
function start(fetch: (url: string) => Promise<Response>, clock = () => now) {
  const upstream = new UpstreamClient(fetch); clients.push(upstream);
  const service = new MultiRatingService({ db, upstream, now: clock });
  services.push(service);
  return service;
}
const film = () => new Response(`<link rel="canonical" href="${item.filmarksUrl}"><script type="application/ld+json">{"@type":"TVSeason","aggregateRating":{"ratingValue":3.6,"bestRating":5,"reviewCount":22}}</script>`);

it('Filmarks 的 403 退避跨重启保留，到期只试一次，再被拒绝就延长至一天，成功后解除', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(now);
    const hour = 3_600_000;
    const work = (id: number) => ({ id: 'bgm:' + id, bangumiId: id, filmarksUrl: 'https://filmarks.com/animes/28/' + id });
    const denied = vi.fn(async () => new Response(null, { status: 403 }));
    const first = start(denied, () => new Date());
    for (let id = 1; id <= 6; id++) await first.get(work(id), bangumi);
    await vi.advanceTimersByTimeAsync(3000);
    await first.drain();
    expect(denied).toHaveBeenCalledTimes(3);
    expect(first.peekKnown(work(6), bangumi).retryAfterMs).toBe(6 * hour);
    first.close(); db.close();
    db = openDatabase(join(dir, 'test.sqlite'));
    const second = start(denied, () => new Date());
    await vi.advanceTimersByTimeAsync(6 * hour - 1);
    expect((await second.get(work(7), bangumi, true)).retryAfterMs).toBe(1);
    expect(denied).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    for (let id = 8; id <= 12; id++) await second.get(work(id), bangumi);
    await vi.advanceTimersByTimeAsync(5000);
    expect(denied).toHaveBeenCalledTimes(4);
    expect(second.peekKnown(work(13), bangumi).retryAfterMs).toBe(24 * hour - 5000);
    await second.drain(); second.close();
    await vi.advanceTimersByTimeAsync(24 * hour - 5000);
    const recovered = start(async () => film(), () => new Date());
    expect((await recovered.get(work(31), bangumi, true)).sources[2]).toMatchObject({ score: 3.6, votes: 22 });
    expect(recovered.peekKnown(work(13), bangumi).retryAfterMs).toBeUndefined();
    expect(db.prepare("SELECT count(*) n FROM sync_state WHERE source='filmarks'").get()?.n).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('第七天到期立即排除旧分和人数，冷却和后台任务不让旧分复活，原始资料仍在', async () => {
  const link = { ...item, externalIds: {} };
  const old = new Date(+now - 7 * 86_400_000 + 1).toISOString();
  db.prepare("INSERT INTO ratings VALUES('filmarks','28/31',4,20,'ready',?,'filmarks')").run(old);
  const bg = { rating: { score: 6, total: 9, rank: null }, fetchedAt: now.toISOString() };
  let clock = +now;
  const denied = vi.fn(async () => new Response(null, { status: 403 }));
  const service = start(denied, () => new Date(clock));
  expect(await service.get(link, bg, true)).toMatchObject({ count: 2, score: 7.6, fetchedAt: old });
  clock++;
  for (const summary of [service.peekKnown(link, bg), await service.peek(link, bg), await service.get(link, bg, true)]) {
    expect(summary).toMatchObject({ count: 0, score: null, insufficient: true, fetchedAt: bg.fetchedAt });
    expect(summary.sources[2]).toMatchObject({ status: 'unavailable', score: null, votes: null, url: item.filmarksUrl, expired: true });
  }
  expect(denied).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT score,votes,fetched_at FROM ratings WHERE provider='filmarks'").get()).toEqual({ score: 4, votes: 20, fetched_at: old });
});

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

it('相同数字的外部 ID 按站点分开，批量预读和单项查询复用同一行', async () => {
  const insert = db.prepare('INSERT INTO ratings VALUES(?,?,?,?,?,?,?)');
  insert.run('mal', '42', 7, 30, 'ready', now.toISOString(), 'mal-page');
  insert.run('anilist', '42', 80, 25, 'ready', now.toISOString(), 'anilist');
  const fetch = vi.fn(async () => new Response(null, { status: 500 }));
  const service = start(fetch);
  const linked = { ...item, externalIds: { mal: 42, aniList: 42 }, filmarksUrl: undefined };
  service.prime([linked, { ...linked, id: 'bgm:2' }]);
  const snapshot = service.peekKnown(linked, bangumi);
  expect(snapshot).toMatchObject({ count: 2, score: 7.5 });
  expect(snapshot.sources[1]).toMatchObject({ provider: 'mal', score: 7, votes: 30 });
  expect(snapshot.sources[3]).toMatchObject({ provider: 'anilist', score: 80, votes: 25 });
  expect(await service.get(linked, bangumi, true)).toEqual(snapshot);
  expect(fetch).not.toHaveBeenCalled();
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

it('有票无分的旧 AniList 缓存只提前复查一次，重开后复用均分或已核实的无分结果', async () => {
  const older = new Date(+now - 60_000).toISOString();
  const add = db.prepare("INSERT INTO ratings VALUES('anilist',?,NULL,43,'unrated',?,'anilist')");
  add.run('157330', older);
  add.run('58', older);
  const movie = { ...item, filmarksUrl: undefined, externalIds: { aniList: 157330 }, season: '2026-4', begin: '2026-11-13', type: 'movie' as const };
  const other = { ...movie, id: 'bgm:2', externalIds: { aniList: 58 } };
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    const query = JSON.parse(String(init?.body)).query;
    const id = query.includes('id:157330') ? 157330 : 58;
    return Response.json({ data: { Media: { id, type: 'ANIME', averageScore: null, meanScore: id === 157330 ? 68 : null,
      stats: { scoreDistribution: [{ score: 70, amount: 45 }] } } } });
  });
  const service = start(request);
  expect((await service.peek(movie, bangumi)).score).toBeNull();
  expect(request).not.toHaveBeenCalled();
  const catalog = [movie];
  await service.maintain(() => catalog);
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body)).query).toContain('averageScore meanScore');
  const result = await service.peek(movie, bangumi);
  expect(result.sources[3]).toMatchObject({ score: 68, votes: 45, status: 'ready' });
  expect(result).toMatchObject({ score: 6.8, count: 1 });
  expect(service.searchScores([movie as Anime], () => bangumi).scores.get(movie.id)).toBe(6.8);
  service.close(); db.close();
  db = openDatabase(join(dir, 'test.sqlite'));
  const next = start(request);
  expect((await next.get(movie, bangumi, true)).score).toBe(6.8);
  expect((await next.get(other, bangumi, true)).sources[3]).toMatchObject({ status: 'unrated', votes: 45 });
  expect(request).toHaveBeenCalledTimes(2);
  const restored = start(request);
  const updated = [movie, other];
  await restored.maintain(() => updated);
  await restored.get(other, bangumi, true);
  expect(request).toHaveBeenCalledTimes(2);

  const later = start(async () => Response.json({ data: { Media: {
    id: 157330, type: 'ANIME', averageScore: 72, meanScore: 69, stats: { scoreDistribution: [{ score: 70, amount: 150 }] },
  } } }), () => new Date(+now + 8 * 86_400_000));
  expect((await later.get(movie, bangumi, true)).sources[3]).toMatchObject({ score: 72, votes: 150 });
});
