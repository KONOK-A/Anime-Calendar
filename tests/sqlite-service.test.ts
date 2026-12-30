import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createApp } from '../server/app.js';
import { listenTestServer } from './support/listen.js';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ARCHIVE_FILE, ARCHIVE_RATING_AGE } from '../server/archive.js';
import { CacheStore } from '../server/cache.js';
import { writeLegacyCache } from './support/legacy-cache.js';
import { detailCacheKey, LegacyCache, ratingCacheKey } from '../server/sqlite/legacy.js';
import { AnimeService } from '../server/service.js';
import { readCatalog, registerAlias } from '../server/sqlite/catalog.js';
import { databaseName, openDatabase, checkDatabase } from '../server/sqlite/database.js';
import { film, rawCatalog, rawCalendar } from './fixtures.js';

let directory: string, path: string, overridesPath: string, now: Date, service: AnimeService | undefined;
const original = '2026-10-29T04:00:00.000Z';
const offline = vi.fn(async () => { throw Error('offline'); });
const emptyOverrides = { version: 1, active: [], events: [] };
async function close() {
  if (service) { await service.drain(); service.close(); service = undefined; }
}
async function open(fetcher: (url: string) => Promise<Response> = offline) {
  await close();
  return service = await AnimeService.open({ directory, overridesPath, now: () => now, fetcher });
}
function inspect<T>(fn: (db: ReturnType<typeof openDatabase>) => T) {
  const db = openDatabase(path);
  try { return fn(db); } finally { db.close(); }
}
async function seed() {
  const store = new CacheStore(directory);
  await store.write('catalog', rawCatalog, original);
  await store.write('calendar', rawCalendar, original);
  return store;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'anime-sqlite-live-'));
  path = join(directory, databaseName);
  overridesPath = join(directory, 'overrides.json');
  await writeFile(overridesPath, JSON.stringify(emptyOverrides));
  now = new Date(original);
  offline.mockClear();
});
afterEach(async () => {
  await close();
  await rm(directory, { recursive: true, force: true });
});

it('Filmarks 电影链接及评分随 SQLite 重开后仍可离线读取', async () => {
  const store = await seed();
  await store.write('catalog', { ...rawCatalog, items: [...rawCatalog.items, film] }, original);
  const url = 'https://filmarks.com/movies/100617';
  await writeFile(join(directory, 'rating-links.json'), JSON.stringify({ version: 1, links: [{
    animeId: 'bgm:31', sourceUrl: url, filmarks: { movieId: 100617 },
  }] }));
  const first = await open(async link => link === url
    ? new Response(`<link rel="canonical" href="${url}"><script type="application/ld+json">{"@type":"Movie","url":"${url}","aggregateRating":{"ratingValue":"4.0","bestRating":"5","reviewCount":"5875"}}</script>`)
    : Response.json({ id: 31, name: film.title, rating: { score: 6, total: 8 } }));
  expect(first.item('bgm:31')?.filmarksUrl).toBe(url);
  expect((await first.ratings('bgm:31', true))?.score).toBe(7.8);
  const restored = await open();
  expect(inspect(readCatalog)?.items.find(item => item.id === 'bgm:31')?.filmarksUrl).toBe(url);
  expect(restored.item('bgm:31')?.filmarksUrl).toBe(url);
  const result = await restored.ratings('bgm:31', true);
  expect(result?.score).toBe(7.8);
  expect(result?.sources.find(row => row.provider === 'filmarks')).toMatchObject({ url, score: 4, votes: 5875 });
  expect(offline).not.toHaveBeenCalled();
});

it('季度响应只附卡片需要的评分，冷却不阻塞，过期或刷新后旧 ETag 不能复用', async () => {
  await seed();
  await writeLegacyCache(directory, detailCacheKey('bgm:1'), { id: 1, name: '星旅', rating: { score: 6, total: 8 } }, original);
  await writeFile(join(directory, 'rating-links.json'), JSON.stringify({ version: 1, links: [{
    animeId: 'bgm:1', sourceUrl: 'https://filmarks.com/animes/11/22', filmarks: { seriesId: 11, seasonId: 22 },
  }] }));
  await open(); await close();
  const cutoff = +now + 1000, retryAt = +now + 3600_000;
  inspect(db => {
    db.prepare("INSERT INTO ratings VALUES('filmarks','11/22',4,10,'ready',?,'filmarks')").run(new Date(cutoff - 7 * 86400_000).toISOString());
    db.prepare("INSERT INTO sync_state(source,scope,checked_at,accepted_count,context_json) VALUES('filmarks','cooldown',?,0,?)").run(original, String(retryAt));
  });
  const upstream = vi.fn(async () => Response.json({ id: 1, name: '星旅', rating: { score: 8, total: 55 } }));
  const app = await open(upstream);
  const server = await listenTestServer(createServer(createApp(app, directory)));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no port');
    const base = 'http://127.0.0.1:' + address.port + '/api/catalog/';
    const season = (etag?: string) => fetch(base + 'season?season=2026-4', { headers: etag ? { 'if-none-match': etag } : {} });
    const first = await season(), etag = first.headers.get('etag')!;
    const view = await first.json();
    expect(view.cardRatings['bgm:1']).toEqual({ score: 7.4, expiresAt: cutoff, refreshAt: retryAt });
    expect((await season(etag)).status).toBe(304);
    expect(await (await fetch(base + 'items?ids=bgm:1')).json()).not.toHaveProperty('cardRatings');
    now = new Date(cutoff);
    const expired = await season(etag);
    expect(expired.status).toBe(200);
    expect((await expired.json()).cardRatings['bgm:1']).toEqual({ score: null, insufficient: true, refreshAt: retryAt });
    expect(upstream).not.toHaveBeenCalled();
    now = new Date(+now + 86400_000);
    await app.detail('bgm:1', true);
    const refreshed = await season(expired.headers.get('etag')!);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).cardRatings['bgm:1'].score).toBe(8);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('切换评分排序时首个响应就带回整季 SQLite 评分，不等待外站确认或逐部详情', async () => {
  const catalog = structuredClone(rawCatalog);
  catalog.items[0]!.sites.push({ site: 'mal', id: '42' });
  const store = await seed();
  await store.write('catalog', catalog, original);
  await writeLegacyCache(directory, detailCacheKey('bgm:1'), { id: 1, name: '星旅', rating: { score: 6, total: 8 } }, original);
  await writeLegacyCache(directory, detailCacheKey('bgm:2'), { id: 2, name: '帰り道', rating: { score: 0, total: 0 } }, original);
  await open();
  await close();
  inspect(db => db.prepare("INSERT INTO ratings VALUES('mal','42',9,100,'ready',?,'mal-page')").run(original));
  const restored = await open(), items = restored.catalog()!.items;
  const view = restored.seasonRatings.get('2026-4', items);
  expect(view.entries).toMatchObject([
    { id: 'bgm:1', summary: { count: 2, score: 8.6 } },
    { id: 'bgm:2', summary: { count: 0, score: null } },
  ]);
  expect(view.processed).toBe(2);
  expect(view.updatedAt).toBe(original);
  await restored.drain();
  expect(offline).not.toHaveBeenCalled();
  expect(restored.seasonRatings.get('2026-4', items).status).toBe('ready');
});

it('可见卡片批次直接返回旧分，复用后台工作，未展示作品不发请求', async () => {
  await seed();
  await writeLegacyCache(directory, detailCacheKey('bgm:1'), { id: 1, name: '星旅', rating: { score: 6, total: 8 } }, original);
  await open();
  await close();
  now = new Date(+now + 2 * 86400_000);
  const hold = Promise.withResolvers<Response>();
  const fetcher = vi.fn(async () => hold.promise);
  const restored = await open(fetcher);
  try {
    const first = await restored.cardRatings(['bgm:1']);
    expect(first).toMatchObject([{ id: 'bgm:1', score: null, insufficient: true, revalidating: true }]);
    expect(await restored.cardRatings(['bgm:1'])).toMatchObject([{ score: null, insufficient: true, revalidating: true }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    hold.resolve(Response.json({ id: 1, name: '星旅', rating: { score: 8, total: 55 } }));
    await restored.drain();
  }
  const updated = await restored.cardRatings(['bgm:1']);
  expect(updated).toMatchObject([{ score: 8, revalidating: false }]);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('空库首次刷新后可完全离线启动，详情和进度所需集数只写入 SQLite', async () => {
  const first = await open(async url => Response.json(url.includes('bangumi-data') ? rawCatalog :
    url.includes('calendar') ? rawCalendar : { id: 1, name: '星旅', eps: 12, summary: '简介', rating: { score: 8, total: 55 } }));
  expect(first.status().hasCatalog).toBe(false);
  expect(first.catalog()).toBeNull();
  await first.refresh();
  const snapshot = first.catalog();
  expect(snapshot?.items).toHaveLength(2);
  expect(inspect(readCatalog)).toEqual(snapshot);
  expect(await first.detail('bgm:1')).toMatchObject({ episodes: 12, summary: '简介' });
  await expect(readFile(join(directory, detailCacheKey('bgm:1') + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await close();
  await unlink(join(directory, 'catalog.json'));
  await unlink(join(directory, 'calendar.json'));
  const restored = await open();
  expect(restored.catalog()).toEqual(snapshot);
  expect(restored.needsRefresh()).toBe(false);
  expect(await restored.detail('bgm:1')).toMatchObject({ episodes: 12, summary: '简介', rating: { score: 8 } });
  expect((await restored.ratings('bgm:1', true))?.score).toBe(8);
  expect(offline).not.toHaveBeenCalled();
  inspect(checkDatabase);
});

it('已迁移的数据库在重启和正常更新时不再读取或覆盖旧详情和评分文件', async () => {
  const catalog = structuredClone(rawCatalog);
  catalog.items[0]!.sites.push({ site: 'mal', id: '42' });
  const store = await seed();
  await store.write('catalog', catalog, original);
  const url = 'https://myanimelist.net/anime/42';
  const key = ratingCacheKey('mal', url);
  const legacy = { provider: 'mal', url, maxScore: 10, status: 'ready', votes: 30 };
  await writeLegacyCache(directory, key, { ...legacy, fetchedAt: original, score: 8 }, original);
  await open();
  await close();
  now = new Date(+now + 60_000);
  const newer = now.toISOString();
  await writeLegacyCache(directory, key, { ...legacy, fetchedAt: newer, score: 4 }, newer);
  const json = join(directory, key + '.json');
  const before = await readFile(json);
  const read = vi.spyOn(LegacyCache.prototype, 'read');
  try {
    const restored = await open(async url => Response.json(url.includes('bangumi-data') ? catalog :
      url.endsWith('/calendar') ? rawCalendar : { id: 1, name: '星旅', rating: { score: 6, total: 8 } }));
    await restored.refresh();
    expect((await restored.ratings('bgm:1', true))?.sources.find(row => row.provider === 'mal'))
      .toMatchObject({ score: 8, votes: 30, fetchedAt: original });
    await close();
    expect(read).not.toHaveBeenCalled();
    expect(await readFile(json)).toEqual(before);
  } finally { read.mockRestore(); }
});

it('首次迁移旧缓存，后续忽略同时间戳的篡改文件，按已确认身份兼容旧链接', async () => {
  const store = await seed();
  const key = detailCacheKey('bgm:1');
  await writeLegacyCache(directory, key, { id: 1, name: '星旅', summary: '初始简介' }, original);
  const first = await open();
  expect(await first.detail('bgm:1')).toMatchObject({ summary: '初始简介' });
  await close();
  inspect(db => registerAlias(db, 'bgm:1', 'bd:historic'));
  await writeLegacyCache(directory, key, { id: 1, name: '星旅', summary: '旧版文件' }, original);
  await store.write('catalog', { ...rawCatalog, items: rawCatalog.items.slice(0, 1) }, original);
  const restored = await open();
  expect(restored.catalog()?.items).toHaveLength(2);
  expect(await restored.detail('bd:historic')).toMatchObject({ id: 'bgm:1', summary: '初始简介' });
  expect(offline).not.toHaveBeenCalled();
});

it('数据库拒写时目录、活动名单、预览和状态时钟都停在已提交版本，可以安全重试', async () => {
  await seed();
  await writeLegacyCache(directory, detailCacheKey('bgm:1'), { id: 1, name: '星旅', rating: { score: 6, total: 8 } }, original);
  const next = structuredClone(rawCatalog);
  next.items[0].titleTranslate['zh-Hans'] = ['新标题'];
  const app = await open(async url => Response.json(url.includes('bangumi-data') ? next :
    [{ items: [{ id: 1, type: 2, rating: { score: 9, total: 100 } }, { id: 2, type: 2 }] }]));
  const before = app.catalog();
  now = new Date(+now + 60_000);
  inspect(db => db.exec("CREATE TRIGGER reject_sync BEFORE INSERT ON ratings BEGIN SELECT RAISE(ABORT, 'rollback'); END"));
  await app.refresh();
  expect(app.catalog()).toEqual(before);
  expect(inspect(readCatalog)).toEqual(before);
  expect(app.status().sources.catalog).toMatchObject({ fetchedAt: original, error: expect.stringContaining('未保存') });
  expect((await app.detail('bgm:1'))?.rating?.score).toBe(6);
  inspect(db => db.exec('DROP TRIGGER reject_sync'));
  await app.refresh();
  expect(app.status().sources.catalog.error).toBeNull();
  expect(app.item('bgm:1')?.title).toBe('新标题');
  expect(app.catalog()?.activeIds).toEqual(['bgm:1', 'bgm:2']);
  expect((await app.detail('bgm:1'))?.rating?.score).toBe(9);
  const restarted = await open();
  expect(restarted.item('bgm:1')?.title).toBe('新标题');
  expect((await restarted.detail('bgm:1'))?.rating?.score).toBe(9);
});

it('上游未变时只推进来源时间和预览，不重写作品表；异常缩水不能覆盖基础目录', async () => {
  await seed();
  let shrink = false;
  const app = await open(async url => shrink && url.includes('bangumi-data')
    ? Response.json({ ...rawCatalog, items: rawCatalog.items.slice(0, 1) }) : new Response(null, { status: 304 }));
  inspect(db => db.exec("CREATE TRIGGER no_rewrite BEFORE UPDATE ON anime BEGIN SELECT RAISE(ABORT, 'rewrite'); END"));
  now = new Date(+now + 3600000);
  await app.refresh();
  expect(app.status().sources.catalog).toEqual({ error: null, fetchedAt: now.toISOString() });
  expect(inspect(readCatalog)).toEqual(app.catalog());
  const accepted = now.toISOString();
  shrink = true;
  now = new Date(+now + 3600000);
  await app.refresh();
  expect(app.status().sources.catalog).toMatchObject({ error: expect.stringContaining('异常减少'), fetchedAt: accepted });
  expect((await open()).catalog()?.items).toHaveLength(2);
});

it('人工修正随启动重新应用；缺失或损坏时不替换已有正式目录', async () => {
  await seed();
  await open();
  await writeFile(overridesPath, JSON.stringify({ ...emptyOverrides, active: [
    { animeId: 'bgm:2', active: true, sourceUrl: 'https://example.com/show' },
  ] }));
  const edited = (await open()).catalog();
  expect(edited?.overrides.active).toHaveLength(1);
  await unlink(overridesPath);
  const app = await open();
  expect(app.catalog()).toEqual(edited);
  expect(app.status().warnings.join()).toContain('未保存');
  await writeFile(overridesPath, '{');
  expect((await open()).catalog()).toEqual(edited);
  expect(inspect(readCatalog)).toEqual(edited);
});

it('早期离线库升级时一次性补入更新的文件目录与新详情', async () => {
  const store = await seed();
  await open();
  await close();
  inspect(db => db.exec("UPDATE sync_state SET context_json=NULL WHERE source IN ('projection','calendar')"));
  now = new Date(+now + 60_000);
  const newer = structuredClone(rawCatalog);
  newer.items[0].titleTranslate['zh-Hans'] = ['新译名'];
  await store.write('catalog', newer, now.toISOString());
  await writeLegacyCache(directory, detailCacheKey('bgm:1'), { id: 1, name: '星旅', summary: '补入资料' }, now.toISOString());
  const restored = await open();
  expect(restored.item('bgm:1')?.title).toBe('新译名');
  expect(await restored.detail('bgm:1')).toMatchObject({ summary: '补入资料' });
  expect(offline).not.toHaveBeenCalled();
});

it('重启时缺少 Archive 原文件仍能刷新基础目录，跨越评分有效期后停止采用旧分', async () => {
  const at = '2027-01-01T00:00:00.000Z';
  now = new Date(at);
  await seed();
  await writeLegacyCache(directory, detailCacheKey('bgm:2'), { id: 2, name: '归途', rating: { score: 6, total: 8 } }, original);
  await writeFile(join(directory, ARCHIVE_FILE), gzipSync(JSON.stringify({ version: 1, publishedAt: at, digest: '1'.repeat(64),
    rows: [{ id: 2, summary: '历史介绍', name: '往事', cn: '', aliases: [], type: 'web', date: '2026-10-30',
      end: '', episodes: 12, tags: [], include: true, rating: { score: 8, total: 80, rank: 1 } }] })));
  await open();
  await unlink(join(directory, ARCHIVE_FILE));
  const newer = structuredClone(rawCatalog);
  newer.items[0].titleTranslate['zh-Hans'] = ['更新标题'];
  const restored = await open(async url => url.includes('bangumi-data') ? Response.json(newer) : new Response(null, { status: 400 }));
  await restored.refresh();
  expect(restored.item('bgm:1')?.title).toBe('更新标题');
  expect(restored.status().warnings.join()).toContain('历史资料');
  expect(restored.catalogRatings(restored.catalog()!.items).ratings['bgm:2']).toEqual({
    score: 8, provider: 'bangumi', refreshAt: +now + ARCHIVE_RATING_AGE, expiresAt: +now + ARCHIVE_RATING_AGE,
  });
  expect(await restored.cardRatings(['bgm:2'])).toMatchObject([{ id: 'bgm:2', score: 8 }]);
  expect(await restored.detail('bgm:2', true)).toMatchObject({ summary: '历史介绍', episodes: 12, rating: { score: 8 } });
  now = new Date(+now + ARCHIVE_RATING_AGE);
  expect(restored.catalogRatings(restored.catalog()!.items).ratings['bgm:2']).toMatchObject({ score: null, insufficient: true });
  expect(await restored.cardRatings(['bgm:2'])).toMatchObject([{ id: 'bgm:2', score: null, insufficient: true }]);
  expect(await restored.detail('bgm:2', true)).toMatchObject({ summary: '历史介绍', rating: { score: 6 } });
});

it('拒绝未知数据库，不能退回文件模式偷偷启动', async () => {
  await seed();
  await writeFile(path, 'not a database');
  await expect(open()).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe('not a database');
});

it('后台补分只让共享同站 ID 的季度失效，其他季度和同号异站继续命中', async () => {
  const store = await seed(), catalog = structuredClone(rawCatalog);
  catalog.items[0].sites.push({ site: 'mal', id: '77' });
  const second = catalog.items[1];
  second.begin = '2024-05-10T10:00:00Z';
  second.broadcast = 'R/' + second.begin + '/P7D';
  second.sites.push({ site: 'mal', id: '77' });
  catalog.items.push({ ...second, title: '独立作品', begin: '2022-01-12T08:00:00Z',
    broadcast: 'R/2022-01-12T08:00:00Z/P7D', sites: [{ site: 'bangumi', id: '3' }, { site: 'anilist', id: '77' }] });
  await store.write('catalog', catalog, original);
  const upstream = vi.fn(async (url: string) => url.includes('anilist')
    ? Response.json({ data: { Media: { id: 77, type: 'ANIME', averageScore: 75 } } })
    : new Response(`<link rel="canonical" href="https://myanimelist.net/anime/77">
      <div itemprop="aggregateRating" itemscope itemtype="http://schema.org/AggregateRating">
      <span itemprop="ratingValue">8</span><span itemprop="ratingCount">123</span></div>`));
  const app = await open(upstream);
  const server = await listenTestServer(createServer(createApp(app, directory)));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no port');
    const read = async (season: string, etag?: string) => {
      const res = await fetch('http://127.0.0.1:' + address.port + '/api/catalog/season?season=' + season,
        { headers: etag ? { 'if-none-match': etag } : {} });
      const body = res.status === 304 ? undefined : await res.json();
      return { status: res.status, cache: res.headers.get('x-cache'), etag: res.headers.get('etag')!, body };
    };
    const a = await read('2026-4'), b = await read('2024-2'), c = await read('2022-1');
    expect(c.body.catalog.items[0].externalIds).toEqual({ aniList: 77 });
    expect((await read('2022-1', c.etag)).cache).toBe('hit');
    expect(upstream).not.toHaveBeenCalled();
    const rebuild = vi.spyOn(app, 'catalogRatings');
    await app.maintainRatings();
    expect(await read('2022-1', c.etag)).toMatchObject({ status: 304, cache: 'hit', etag: c.etag });
    expect(rebuild).not.toHaveBeenCalled();
    const changed = await read('2026-4', a.etag);
    expect(changed).toMatchObject({ status: 200, cache: 'miss', body: { cardRatings: { 'bgm:1': { score: 8 } } } });
    const shared = await read('2024-2', b.etag);
    expect(shared).toMatchObject({ status: 200, cache: 'miss', body: { cardRatings: { 'bgm:2': { score: 8 } } } });
    await app.maintainRatings();
    expect(await read('2026-4', changed.etag)).toMatchObject({ status: 304, cache: 'hit' });
    expect(await read('2024-2', shared.etag)).toMatchObject({ status: 304, cache: 'hit' });
    expect(await read('2022-1', c.etag)).toMatchObject({ status: 200, cache: 'miss', body: { cardRatings: { 'bgm:3': { score: null, insufficient: true } } } });
    expect(rebuild).toHaveBeenCalledTimes(3);
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
