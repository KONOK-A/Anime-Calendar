import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { CacheStore } from '../server/cache.js';
import { syncFilmarks } from '../server/filmarks-client.js';
import { importFilmarks, planFilmarks } from '../server/filmarks-sync.js';
import { transfer } from '../server/filmarks-transfer.js';
import { MultiRatingService } from '../server/multi-ratings.js';
import { UpstreamClient } from '../server/upstream.js';
import { AnimeService } from '../server/service.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { ProviderRatings } from '../server/sqlite/provider-ratings.js';
import { film, rawCalendar, rawCatalog } from './fixtures.js';
import { listenTestServer } from './support/listen.js';

const movie = { id: 'bgm:31', key: 'movies/100617' };
const tv = { id: 'bgm:1', key: '4360/7276' };
const at = Date.parse('2026-10-30T06:00:00Z');
const day = 86_400_000;
const observation = { ...movie, score: 4, votes: 5875, fetchedAt: new Date(at).toISOString() };
let directory: string, service: AnimeService, db: ReturnType<typeof openDatabase>, now: number;
const offline = vi.fn(async (_url: string) => { throw new Error('offline'); });

beforeEach(async () => {
  now = at;
  directory = await mkdtemp(join(tmpdir(), 'film-sync-'));
  const store = new CacheStore(directory);
  await store.write('catalog', { ...rawCatalog, items: [...rawCatalog.items, film] }, observation.fetchedAt);
  await store.write('calendar', rawCalendar, observation.fetchedAt);
  await writeFile(join(directory, 'rating-links.json'), JSON.stringify({ version: 1, links: [
    { animeId: movie.id, filmarks: { movieId: 100617 }, sourceUrl: 'https://filmarks.com/movies/100617' },
    { animeId: tv.id, filmarks: { seriesId: 4360, seasonId: 7276 }, sourceUrl: 'https://filmarks.com/animes/4360/7276' },
  ] }));
  offline.mockClear();
  service = await AnimeService.open({ directory, overridesPath: join(directory, 'overrides.json'), now: () => new Date(now), fetcher: offline });
  db = openDatabase(join(directory, databaseName));
});
afterEach(async () => {
  db?.close();
  if (service) { await service.drain(); service.close(); }
  await rm(directory, { recursive: true, force: true });
});

it('只计划到期作品，年内电影每七天、在播新番每天更新，重复导入不增加写入', async () => {
  expect(planFilmarks(db, now)).toEqual(expect.arrayContaining([movie, tv]));
  const rows = [observation, { ...observation, ...tv, score: 3.6 }];
  expect(importFilmarks(db, rows, now).updated).toBe(2);
  expect(importFilmarks(db, rows, now).updated).toBe(0);
  expect(planFilmarks(db, now)).toEqual([]);
  expect(planFilmarks(db, now + day)).toEqual([tv]);
  expect(planFilmarks(db, now + 7 * day - 1)).toEqual([tv]);
  expect(planFilmarks(db, now + 7 * day)).toEqual(expect.arrayContaining([movie, tv]));
});

it.each([
  ['2024-01-01', null, 30, 90],
  ['2017-01-01', null, 60, 180],
  ['2017-01-01', '2026-09-30', 7, 30],
  ['2017-01-01', '2027-01-01', 1, 7],
] as const)('按首播 %s 和结束 %s 核对队列、导入和页面期限', async (begin, end, refresh, valid) => {
  const id = db.prepare('SELECT anime_id FROM public_ids WHERE public_id=?').get(movie.id)!.anime_id;
  db.prepare('UPDATE anime SET begin_raw=? WHERE id=?').run(begin, id);
  db.prepare("UPDATE airing_rules SET ends_at=? WHERE anime_id=? AND channel='broadcast'").run(end, id);
  const item = { ...service.item(movie.id)!, begin };
  item.broadcastRule = { ...item.broadcastRule, end };
  expect(importFilmarks(db, [observation], at + valid * day).updated).toBe(0);
  expect(importFilmarks(db, [observation], at + valid * day - 1).updated).toBe(1);
  expect(planFilmarks(db, at + refresh * day - 1)).not.toContainEqual(movie);
  expect(planFilmarks(db, at + refresh * day)).toContainEqual(movie);
  const upstream = new UpstreamClient(offline);
  const scores = new MultiRatingService({ db, upstream, now: () => new Date(now) });
  const empty = { rating: null, fetchedAt: null };
  try {
    now = at + valid * day - 1;
    const summary = await scores.get(item, empty, true);
    expect(summary.sources[2]).toMatchObject({ votes: 5875, score: 4 });
    expect(summary.sources[2].validDays ?? 7).toBe(valid);
    expect(scores.cardRating(item, summary)?.expiresAt).toBe(at + valid * day);
    expect(scores.searchScores([item], () => empty).scores.get(item.id)).toBe(8);
    expect(offline).not.toHaveBeenCalled();
    now++;
    expect(scores.peekKnown(item, empty).sources[2]).toMatchObject({ expired: true, votes: null, score: null });
    expect(scores.searchScores([item], () => empty).scores.get(item.id)).toBeNull();
  } finally { scores.close(); upstream.close(); }
});

function addBacklog() {
  // A cold catalog with more unscored TV series and films than one Windows run can fetch.
  db.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<2400)
    INSERT INTO anime(id,title,original_title,type,season,begin_raw,source_url,sort_order,listed,active,aliases_json,platforms_json,reviewed,extra_json)
    SELECT 10000+n,'历史'||n,'历史'||n,CASE WHEN n<=2000 THEN 'tv' ELSE 'movie' END,
      '2019-1','2019-01-01','https://bgm.tv/subject/'||(10000+n),10000+n,1,0,'[]','[]',0,'{}' FROM numbers;
    INSERT INTO public_ids SELECT 'bgm:'||id,id,1 FROM anime WHERE id>10000;
    INSERT INTO external_links SELECT id,'bangumi',CAST(id AS TEXT),'archive' FROM anime WHERE id>10000;
    INSERT INTO external_links SELECT id,'filmarks',CASE type WHEN 'movie' THEN 'movies/' ELSE '4/' END||id,
      'editorial' FROM anime WHERE id>10000;`);
}

it('海量冷启动条目不能挤掉到期的在播作品，电影和历史番均可获得名额', () => {
  addBacklog();
  importFilmarks(db, [{ ...observation, ...tv }, observation], now);
  const plan = planFilmarks(db, now + day);
  const first = plan.slice(0, 120);
  expect(plan).toHaveLength(2401);
  expect(first[0]).toEqual(tv);
  expect(first.some(entry => entry.key.startsWith('movies/'))).toBe(true);
  expect(first.some(entry => entry.key.startsWith('4/'))).toBe(true);
  expect(plan).not.toContainEqual(movie);
});

it('优先处理近期有详情缓存的历史作品，导入的归档数据不能冒充访问记录', () => {
  addBacklog();
  db.exec(`INSERT INTO resources(kind,source_key,fetched_at,payload_json)
    SELECT 'archive',external_key,'2026-10-30T06:00:00.000Z','{}' FROM external_links
      WHERE provider='bangumi' AND anime_id>10000;
    INSERT INTO resources VALUES
      ('detail','11999','2026-10-01T00:00:00.000Z','{}'),
      ('detail','12000','2026-10-29T00:00:00.000Z','{}');`);
  const plan = planFilmarks(db, now);
  expect(plan[0]).toEqual(tv);
  expect(plan[1].id).toBe('bgm:12000');
  expect(plan.slice(0, 120)).not.toContainEqual({ id: 'bgm:11999', key: '4/11999' });
});

it('首轮补齐时优先保留不同类型的名额，余量按最久未更新分配', () => {
  addBacklog();
  const films = planFilmarks(db, now).filter(target => target.key.startsWith('movies/'));
  const old = new Date(now - 60 * day).toISOString();
  importFilmarks(db, films.map(row => ({ ...row, score: 4, votes: 5, fetchedAt: old })), now);
  const first = planFilmarks(db, now).slice(0, 120);
  // Hundreds of films became due together. Don't keep allocating half of
  // every window to recently seen movies while older TV series wait.
  expect(first.filter(row => row.key.startsWith('movies/'))).toHaveLength(1);
  expect(first.some(row => row.key.startsWith('4/'))).toBe(true);
});

it('在播和即将过期的评分不会被未采集旧作挤掉，首次采集先于普通到期刷新', () => {
  addBacklog();
  const priority = { id: 'bgm:11998', key: '4/11998' };
  const active = { id: 'bgm:11997', key: '4/11997' };
  const routine = { id: 'bgm:11996', key: '4/11996' };
  db.exec('UPDATE anime SET active=1 WHERE id=11997');
  const row = (work: typeof movie, age: number) => ({ ...observation, ...work, fetchedAt: new Date(at - age * day).toISOString() });
  expect(importFilmarks(db, [row(priority, 179), row(active, 2), row(routine, 60)], now).updated).toBe(3);
  const plan = planFilmarks(db, now);
  expect(plan.slice(0, 3)).toEqual([tv, active, priority]);
  expect(plan.slice(0, 120)).not.toContainEqual(routine);
  expect(plan).toContainEqual(routine);
  expect(new Set(plan.map(r => r.id)).size).toBe(plan.length);
});

it('离开新番档的短期评分临期优先，已过期多年则不占用在播名额', () => {
  addBacklog();
  const stale = { id: 'bgm:11996', key: '4/11996' };
  db.prepare("INSERT INTO ratings VALUES('filmarks',?,4,100,'ready','2019-01-02T00:00:00.000Z','filmarks-sync')").run(stale.key);
  const recent = { id: 'bgm:11995', key: '4/11995' };
  db.prepare('UPDATE anime SET begin_raw=? WHERE id=11995').run(new Date(now - 120 * day).toISOString());
  const last = { ...observation, ...recent, fetchedAt: new Date(now - 5 * day).toISOString() };
  expect(importFilmarks(db, [{ ...observation, ...tv }, last], now).updated).toBe(2);
  const plan = planFilmarks(db, now + day);
  expect(plan[0]).toEqual(tv);
  expect(plan[1]).toEqual(recent);
  expect(plan).toContainEqual(stale);
});

it('持续按四小时间隔轮换，详情积压时仍补电影和旧番，所有作品均可进入窗口', () => {
  addBacklog();
  db.exec(`INSERT INTO resources(kind,source_key,fetched_at,payload_json)
    SELECT 'detail',external_key,'2026-10-30T05:00:00.000Z','{}' FROM external_links
      WHERE provider='bangumi' AND anime_id BETWEEN 10001 AND 11500;`);
  const visited = new Set<string>();
  for (let round = 0; round < 30; round++) {
    const time = now + round * 4 * 3_600_000;
    const batch = planFilmarks(db, time).slice(0, 120);
    if (!round) {
      expect(batch).toContainEqual(movie);
      expect(batch.some(i => i.key.startsWith('4/') && Number(i.id.slice(4)) > 11500)).toBe(true);
    }
    if (round % 6 === 0) expect(batch[0]).toEqual(tv);
    else expect(batch).not.toContainEqual(tv);
    const rows = batch.map(target => ({ ...target, score: 4, votes: 200, fetchedAt: new Date(time).toISOString() }));
    expect(importFilmarks(db, rows, time).updated).toBe(rows.length);
    for (const value of batch) visited.add(value.id);
  }
  expect(visited.size).toBe(2402);
});

it('导入前整批校验，身份变更、过期数据和旧时间戳都不能覆盖新评分或清除 403 冷却', async () => {
  const saved = new ProviderRatings(db);
  saved.saveCooldown('filmarks', now, now + day, 403);
  for (const invalid of [{ score: 6 }, { score: 0 }, { votes: null }, { votes: -1 }, { key: 'movies/100617?other' },
    { fetchedAt: '2026-10-30' }, { fetchedAt: new Date(now + day).toISOString() }]) {
    expect(() => importFilmarks(db, [observation, { ...observation, ...tv, ...invalid }], now)).toThrow();
  }
  expect(importFilmarks(db, [{ ...observation, key: tv.key }, { ...observation, id: 'bgm:900' }], now).updated).toBe(0);
  expect(importFilmarks(db, [{ ...observation, ...tv }], now + 7 * day).updated).toBe(0);
  expect(importFilmarks(db, [observation], now + 30 * day).updated).toBe(0);
  expect(importFilmarks(db, [observation], now).updated).toBe(1);
  expect(importFilmarks(db, [{ ...observation, score: 3.2, fetchedAt: new Date(at - 5000).toISOString() }], now).updated).toBe(0);
  expect(saved.read({ provider: 'filmarks', externalKey: movie.key, link: 'https://filmarks.com/movies/100617', maxScore: 5 })?.source)
    .toMatchObject({ score: 4, votes: 5875 });
  expect(saved.cooldown('filmarks')).toBe(now + day);
});

it('外部事务提交后，运行中的季度、详情和评分排序立即读取同步分，同步分在有效期内不重新请求电影页', async () => {
  const server = await listenTestServer(createServer(createApp(service, directory)));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('未启动测试服务');
    const api = 'http://127.0.0.1:' + address.port + '/api/';
    const season = () => fetch(api + 'catalog/season?season=2026-1');
    const detail = async () => (await fetch(api + 'anime/bgm:31/ratings?wait=1')).json();
    const first = await season();
    expect(first.status).toBe(200);
    expect((await first.json()).catalog.items.some((item: { id: string }) => item.id === movie.id)).toBe(true);
    expect(importFilmarks(db, [observation], now).updated).toBe(1);
    const response = await season();
    expect(response.headers.get('etag')).not.toBe(first.headers.get('etag'));
    expect((await response.json()).cardRatings[movie.id]).toMatchObject({ score: 8, expiresAt: at + 30 * day });
    expect((await detail()).sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: 4, votes: 5875 }));
    now += 4 * day;
    expect((await detail()).sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: 4, votes: 5875 }));
    now += 4 * day;
    expect((await detail()).sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: 4, votes: 5875, validDays: 30 }));
    expect(offline.mock.calls.flat().join()).not.toContain('filmarks.com');
    const later = { ...observation, score: 4.5, votes: 6000, fetchedAt: new Date(now).toISOString() };
    importFilmarks(db, [later], now);
    expect((await detail()).score).toBe(9);
    expect((await (await season()).json()).cardRatings[movie.id].score).toBe(9);
    const rank = await (await fetch(api + 'catalog/ratings?season=2026-1&ids=bgm:31')).json();
    expect(rank.entries).toContainEqual(expect.objectContaining({ id: movie.id, summary: expect.objectContaining({
      score: 9, sources: expect.arrayContaining([expect.objectContaining({ provider: 'filmarks', votes: 6000 })]),
    }) }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('本地只访问已知详情页，串行读取两种页面，上传中断后先重发，不重复获取或上传网页', async () => {
  const fetcher = vi.fn(async (url: string) => {
    const type = url.includes('/movies/') ? 'Movie' : 'TVSeason';
    const node = { '@type': type, url, aggregateRating: { ratingValue: '4.0', bestRating: '5', reviewCount: 5875 } };
    return new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">' + JSON.stringify(node) + '</script>');
  });
  let failed = false;
  const plan = vi.fn(async () => planFilmarks(db, now));
  const send = vi.fn(async (rows: unknown) => {
    if (!failed) { failed = true; throw new Error('offline'); }
    return importFilmarks(db, rows, now);
  });
  const sleep = vi.fn(async (ms: number) => { now += ms; });
  const run = () => syncFilmarks({ directory, fetcher, now: () => now, sleep, plan, send });
  await expect(run()).rejects.toThrow('offline');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]![0]).toBeGreaterThanOrEqual(3000);
  expect(send.mock.calls[0]![0]).toContainEqual({ ...observation, fetchedAt: expect.any(String) });
  expect(JSON.stringify(send.mock.calls[0])).not.toMatch(/<script|<link|\.com|title/);
  expect((await run()).updated).toBe(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect((await run()).updated).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([403, 429])('收到 HTTP %s 立即停止，已完成的结果照常同步，下一次运行遵守冷却', async status => {
  now = Date.now();
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('100617')) {
      const node = { '@type': 'Movie', url, aggregateRating: { bestRating: 5, ratingValue: 4, reviewCount: 42 } };
      return new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">' + JSON.stringify(node) + '</script>');
    }
    return new Response('', { status, headers: { 'retry-after': '108000' } });
  });
  const send = vi.fn(async () => ({ updated: 1, skipped: 0 }));
  const plan = async () => [movie, tv, { id: 'bgm:3', key: 'movies/7' }];
  const run = () => syncFilmarks({ directory, fetcher, now: () => now, sleep: async () => {}, plan, send });
  expect(await run()).toMatchObject({ updated: 1, requested: 2, failed: 1 });
  expect(send).toHaveBeenCalledTimes(1);
  now += day;
  expect((await run()).requested).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('没有评分、缺少人数和响应不完整时不写库，避免反复请求同一条目', async () => {
  const fetcher = vi.fn(async (url: string) => url.endsWith('100617')
    ? new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":3.5,"bestRating":5}}</script>')
    : new Response('<html>Temporary failure</html>'));
  const send = vi.fn(async () => ({ updated: 0, skipped: 0 }));
  const run = () => syncFilmarks({ directory, fetcher, now: () => now, sleep: async () => {}, plan: async () => [movie, tv], send });
  expect(await run()).toMatchObject({ updated: 0, requested: 2, failed: 1, skipped: 1 });
  expect((await run()).requested).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it('拒绝非详情地址，上传回执丢失时下次只重传未确认的分数', async () => {
  const fetcher = vi.fn(async (url: string) => new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":4,"bestRating":5,"reviewCount":9}}</script>'));
  const send = vi.fn(async () => ({ updated: 0, skipped: 0 }));
  await expect(syncFilmarks({ directory, fetcher, plan: async () => [{ ...movie, key: '../other' }], send })).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(syncFilmarks({ directory, fetcher, plan: async () => [movie], send })).rejects.toThrow(/回执/);
  await syncFilmarks({ directory, fetcher, plan: async () => [], send: async rows => ({ updated: rows.length, skipped: 0 }) })
    .then(result => expect(result.updated).toBe(1));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('命令行桥接只读取现有库，按标准输入接收 JSON，不创建空库', async () => {
  const empty = async function* () { yield Buffer.from('[]'); };
  const recent = { ...observation, fetchedAt: new Date(Date.now() - 1000).toISOString() };
  const rows = async function* () { yield Buffer.from(JSON.stringify([recent]) + '\n'); };
  await expect(transfer('plan', directory, empty())).resolves.toEqual(expect.arrayContaining([tv, movie]));
  await expect(transfer('import', directory, rows())).resolves.toEqual({ updated: 1, skipped: 0 });
  await expect(transfer('import', directory, rows())).resolves.toEqual({ updated: 0, skipped: 1 });
  await expect(transfer('write', directory, rows())).rejects.toThrow();
  await expect(transfer('import', join(directory, 'nonexistent'), rows())).rejects.toThrow();
  const invalid = async function* () { yield Buffer.alloc(513 * 1024); };
  await expect(transfer('import', directory, invalid())).rejects.toThrow(/过大/);
});

it('同步期间早先发出的 Filmarks 请求失败时，不能把新分重新标成不可用', async () => {
  const gate = Promise.withResolvers<Response>();
  const start = Promise.withResolvers<void>();
  const connection = openDatabase(join(directory, databaseName));
  const upstream = new UpstreamClient(async () => { start.resolve(); return gate.promise; });
  const scores = new MultiRatingService({ db: connection, upstream, now: () => new Date(now) });
  try {
    const item = service.item(movie.id)!;
    const empty = { rating: null, fetchedAt: null };
    const pending = scores.get(item, empty, true);
    await start.promise;
    expect(importFilmarks(db, [observation], now).updated).toBe(1);
    scores.checkImports();
    gate.resolve(new Response('', { status: 403 }));
    await pending;
    expect((await scores.peek(item, empty)).sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: 4, votes: 5875, status: 'ready' }));
  } finally {
    gate.resolve(new Response('', { status: 403 }));
    await scores.drain(); scores.close(); upstream.close(); connection.close();
  }
});

it('导入与在线请求交叠，没有新页面访问时也保留已同步分数', async () => {
  const connection = openDatabase(join(directory, databaseName));
  const upstream = new UpstreamClient(async url => {
    importFilmarks(db, [observation], now);
    now += 2000;
    return new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">{"@type":"Movie"}</script>');
  });
  const scores = new MultiRatingService({ db: connection, upstream, now: () => new Date(now) });
  try {
    const item = service.item(movie.id)!;
    const summary = await scores.get(item, { rating: null, fetchedAt: null }, true);
    expect(summary.sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: 4, votes: 5875, status: 'ready' }));
    expect(planFilmarks(db, now)).not.toContainEqual(movie);
  } finally {
    await scores.drain(); scores.close(); upstream.close(); connection.close();
  }
});

it('长清单每轮最多读 120 部，每 30 条提交一批，计划里重复的编号只读取一次', async () => {
  const targets = Array.from({ length: 130 }, (_, index) => ({ id: 'bgm:' + (index + 1), key: 'movies/' + (index + 1) }));
  const plan = async () => [targets[0], ...targets];
  const fetcher = vi.fn(async (url: string) => new Response('<link rel="canonical" href="' + url + '"><script type="application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":3.9,"reviewCount":123,"bestRating":5}}</script>'));
  const send = vi.fn(async (rows: unknown[]) => ({ updated: rows.length, skipped: 0 }));
  const result = await syncFilmarks({ directory, plan, fetcher, send, sleep: async () => {} });
  expect(new Set(fetcher.mock.calls.map(([url]) => url)).size).toBe(120);
  expect(result).toMatchObject({ requested: 120, updated: 120 });
  expect(send.mock.calls.map(([rows]) => rows.length)).toEqual([30, 30, 30, 30]);
});

it('电脑离线七天时年内电影仍计分，三十天到期后旧分和人数退出综合分', async () => {
  importFilmarks(db, [observation], now);
  const upstream = new UpstreamClient(offline);
  const scores = new MultiRatingService({ db, upstream, now: () => new Date(now) });
  try {
    const item = service.item(movie.id)!;
    const base = { rating: { score: 7.4, total: 1850, rank: null }, fetchedAt: observation.fetchedAt };
    expect((await scores.peek(item, base)).score).toBe(7.9);
    now += 7 * day;
    expect((await scores.peek(item, base)).score).toBe(7.9);
    now += 23 * day;
    const result = await scores.peek(item, base);
    expect(result.score).toBe(7.4);
    expect(result.sources).toContainEqual(expect.objectContaining({ provider: 'filmarks', score: null, votes: null, expired: true }));
    expect(offline).not.toHaveBeenCalled();
  } finally { scores.close(); upstream.close(); }
});

it('同步计划保留独立 OVA 和特别篇的电影页编号，仍拒绝 TV 串用', () => {
  db.exec("UPDATE external_links SET external_key='movies/77' WHERE provider='filmarks' AND external_key='4360/7276'");
  expect(planFilmarks(db, now)).toEqual([movie]);
  db.exec("UPDATE anime SET extra_json=json_set(extra_json,'$.edition','special') WHERE type='tv'");
  const special = { id: tv.id, key: 'movies/77' };
  expect(planFilmarks(db, now)).toContainEqual(special);
  db.exec("UPDATE anime SET type='ova' WHERE type='movie'");
  expect(planFilmarks(db, now)).toContainEqual(movie);
  expect(importFilmarks(db, [observation, { ...observation, ...special }], now).updated).toBe(2);
});
