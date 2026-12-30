import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../server/sqlite/database.js';
import { UpstreamClient } from '../server/upstream.js';
import { MultiRatingService, type MultiRatingOptions } from '../server/multi-ratings.js';

const dirs: string[] = [], services: MultiRatingService[] = [], databases: ReturnType<typeof openDatabase>[] = [];
const filmarksUrl = 'https://filmarks.com/animes/4998/6805';
afterEach(async () => {
  vi.useRealTimers();
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function connect(dir: string) {
  const db = openDatabase(join(dir, 'ratings.sqlite'));
  databases.push(db);
  return db;
}
const item = { id: 'bgm:1', bangumiId: 1, externalIds: { mal: 123, aniList: 200 } };
const bgm = { rating: { score: 7.7, total: 100, rank: null }, fetchedAt: '2026-10-31T00:00:00.000Z' };
const malPage = (id: number, score: number, votes: number) => new Response(`<html><head><link rel="canonical" href="https://myanimelist.net/anime/${id}"></head><body><div itemprop="aggregateRating" itemscope itemtype="http://schema.org/AggregateRating"><span itemprop="ratingValue">${score}</span><span itemprop="ratingCount">${votes}</span></div></body></html>`, { headers: { 'content-type': 'text/html' } });
async function setup(fetcher: (url: string, init?: RequestInit) => Promise<Response>, options: Partial<MultiRatingOptions> = {}, observe?: (event: Record<string, unknown>) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'multi-ratings-')); dirs.push(dir);
  let now = new Date('2026-10-31T00:00:00Z');
  const db = connect(dir), upstream = new UpstreamClient(fetcher, observe);
  const service = new MultiRatingService({ db, upstream, now: () => now, aniListEnabled: false, ...options }); services.push(service);
  return { service, db, upstream, reopen: () => { db.close(); return connect(dir); }, advance: () => { now = new Date('2026-11-02T00:00:00Z'); } };
}
describe('跨站评分缓存服务', () => {
  it('Filmarks 电影只读电影页，同号动画缓存独立，403 冷却与七天截止仍生效', async () => {
    vi.useFakeTimers();
    const url = 'https://filmarks.com/movies/6805';
    const movie = { id: 'bgm:8', bangumiId: 8, filmarksUrl: url };
    const season = { id: 'bgm:9', bangumiId: 9, filmarksUrl };
    let blocked = false;
    const requests: string[] = [];
    const { service, db } = await setup(async link => {
      requests.push(link);
      if (blocked) return new Response(null, { status: 403 });
      return new Response(`<link rel="canonical" href="${url}"><script type="application/ld+json">{"@type":"Movie","url":"${url}","aggregateRating":{"ratingValue":"4.0","bestRating":"5","reviewCount":"5875"}}</script>`);
    }, { now: () => new Date() });
    db.prepare("INSERT INTO ratings VALUES('filmarks','4998/6805',3,120,'ready',?,'filmarks')").run(new Date().toISOString());
    const read = async (work: typeof movie) => (await service.get(work, bgm, true)).sources.find(row => row.provider === 'filmarks');
    expect(await read(movie)).toMatchObject({ score: 4, url, votes: 5875, status: 'ready' });
    expect(await read(season)).toMatchObject({ score: 3, url: filmarksUrl, votes: 120 });
    expect(requests).toEqual([url]);
    blocked = true;
    await vi.advanceTimersByTimeAsync(25 * 3600_000);
    expect(await read(movie)).toMatchObject({ score: 4, votes: 5875, error: expect.any(String) });
    expect((await service.get(movie, bgm, true)).retryAfterMs).toBe(3600_000);
    expect(requests).toEqual([url, url]);
    await vi.advanceTimersByTimeAsync(6 * 86400_000);
    expect(service.peekKnown(movie, bgm).sources.find(s => s.provider === 'filmarks')).toMatchObject({
      expired: true, status: 'unavailable', score: null, votes: null,
    });
  });
  it('单部 Filmarks 403 仅限制该条目一小时，穿插解析错误不能触发长冷却', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (url: string) => url.endsWith('/2') ? new Response('bad') : new Response(null, { status: 403 }));
    const { service } = await setup(fetcher, { now: () => new Date() });
    const work = (id: number) => ({ id: 'bgm:' + id, bangumiId: id, filmarksUrl: 'https://filmarks.com/animes/9/' + id });
    expect((await service.get(work(1), bgm, true)).retryAfterMs).toBe(3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await service.get(work(1), bgm, true)).retryAfterMs).toBe(3_540_000);
    await service.get(work(2), bgm, true);
    for (const id of [3, 4, 5]) {
      await vi.advanceTimersByTimeAsync(1500);
      await service.get(work(id), bgm, true);
    }
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(service.peekKnown(work(6), bgm).retryAfterMs).toBe(6 * 3_600_000);
  });
  it('站点进入冷却后立即释放该站的排队任务，不等待其他站的慢响应', async () => {
    vi.useFakeTimers();
    let rejectFilm!: () => void, releaseMal!: () => void;
    const film = new Promise<void>(resolve => { rejectFilm = resolve; });
    const mal = new Promise<void>(resolve => { releaseMal = resolve; });
    const { service } = await setup(async url => {
      if (url.includes('myanimelist.net')) { await mal; return malPage(123, 8, 50); }
      await film;
      return new Response('', { status: 429, headers: { 'retry-after': '90' } });
    }, { now: () => new Date() });
    const pending = { id: 'bgm:2', bangumiId: 2, filmarksUrl: 'https://filmarks.com/animes/1/2' };
    await service.get({ id: 'bgm:1', bangumiId: 1, filmarksUrl: 'https://filmarks.com/animes/1/1' }, bgm);
    await service.get({ ...item, bangumiId: null }, bgm);
    await service.get(pending, bgm);
    rejectFilm();
    await vi.advanceTimersByTimeAsync(0);
    const value = service.peekKnown(pending, bgm);
    releaseMal(); await service.drain();
    expect(value.retryAfterMs).toBe(90_000);
    expect(value.revalidating).not.toBe(true);
  });
  it.each(['403', 'parse'])('Filmarks 连续不同作品 %s 异常后退避，释放队列并保留已有评分', async failure => {
    vi.useFakeTimers();
    let recovering = false, requests = 0;
    const events: Record<string, unknown>[] = [];
    const { service, db } = await setup(async url => {
      if (url.includes('myanimelist.net')) return malPage(123, 8, 50);
      requests++;
      if (!recovering) return new Response('invalid fixture', { status: failure === '403' ? 403 : 200 });
      return new Response(`<link rel="canonical" href="${url}"><script type="application/ld+json">{"@type":"TVSeason","aggregateRating":{"ratingValue":"4","bestRating":"5"}}</script>`);
    }, { now: () => new Date(Date.now()) }, event => events.push(event));
    const anime = (id: number) => ({ id: `bgm:${id}`, bangumiId: id, filmarksUrl: 'https://filmarks.com/animes/1/' + id });
    const oldAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    db.prepare("INSERT INTO ratings VALUES('filmarks','1/8',3.5,6,'ready',?,'filmarks')").run(oldAt);
    for (let id = 1; id <= 8; id++) await service.get(anime(id), bgm);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toBe(3);
    await service.drain();
    const stale = await service.get({ ...anime(8), externalIds: { mal: 123 } }, bgm, true);
    expect(stale.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.5, error: expect.any(String) });
    expect(stale.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8 });
    const cooldown = failure === '403' ? 6 * 3_600_000 : 60_000;
    expect(stale.retryAfterMs).toBe(cooldown - 2000);
    expect((await service.get(anime(9), bgm)).revalidating).not.toBe(true);
    expect(requests).toBe(3);
    expect(events.filter(event => event.event === 'rating_cooldown')).toEqual([{ event: 'rating_cooldown', source: 'filmarks.com', retryMs: cooldown }]);
    if (failure === 'parse') expect(events.filter(event => event.event === 'rating_parse_error')).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain('invalid fixture');
    recovering = true;
    await vi.advanceTimersByTimeAsync(cooldown - 2000);
    expect((await service.get(anime(9), bgm, true)).sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 4, status: 'ready' });
    expect(requests).toBe(4);
  });
  it('单条失联不影响其他作品，正常响应和长间隔都会重置连续异常', async () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const { service } = await setup(async url => {
      const id = Number(url.split('/').at(-1)); calls.push(id);
      if (id <= 4) return new Response('', { status: 404 });
      return id === 7 || id === 12 ? malPage(id, 8, 20) : new Response('', { status: 403 });
    }, { now: () => new Date(Date.now()) });
    for (let id = 1; id <= 12; id++) {
      await vi.advanceTimersByTimeAsync(id === 10 ? 61_000 : 1500);
      const value = await service.get({ ...item, externalIds: { mal: id } }, bgm, true);
      if (id === 7 || id === 12) expect(value.count).toBe(2);
    }
    expect(calls).toHaveLength(12);
  });
  it('AniList默认启用并以POST读取公开评分和评分人数', async () => {
    const calls: { url: string; method?: string; body?: BodyInit | null }[] = [];
    const { service } = await setup(async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body });
      return Response.json({ data: { Media: { id: 200, type: 'ANIME', averageScore: 81, stats: { scoreDistribution: [{ score: 80, amount: 7 }] } } } });
    }, { aniListEnabled: undefined });
    const result = await service.get({ ...item, externalIds: { aniList: 200 } }, bgm, true);
    expect(result.sources.find(source => source.provider === 'anilist')).toMatchObject({ status: 'ready', score: 81, votes: 7 });
    expect(result).toMatchObject({ score: 7.7, count: 2 });
    expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ url: 'https://graphql.anilist.co/', method: 'POST' });
    expect(JSON.parse(calls[0].body as string).query).toContain('Media(id:200');
  });
  it('无MAL密钥使用公开作品评分，显式关闭AniList且未知Filmarks关联不请求', async () => {
    const urls: string[] = [];
    const { service } = await setup(async url => { urls.push(url); return malPage(123, 8.21, 111); });
    const result = await service.get(item, bgm, true);
    expect(result).toMatchObject({ score: 8, count: 2 });
    expect(result.sources).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'mal', score: 8.21, maxScore: 10, votes: 111, status: 'ready' }), expect.objectContaining({ provider: 'anilist', status: 'disabled', error: expect.any(String) }), expect.objectContaining({ provider: 'filmarks', status: 'unlinked' })]));
    expect(urls).toEqual(['https://myanimelist.net/anime/123']);
  });
  it('官方MAL仅使用显式传入的客户端ID，缓存重启与相同来源复用请求', async () => {
    const calls: { url: string; headers?: HeadersInit }[] = [];
    const fetcher = async (url: string, init?: RequestInit) => { calls.push({ url, headers: init?.headers }); return Response.json({ id: 123, mean: 8, num_scoring_users: 23 }); };
    const { service, upstream, reopen } = await setup(fetcher, { malClientId: 'test-local-client' });
    await Promise.all([service.get(item, bgm, true), service.get({ ...item, id: 'bgm:2' }, bgm, true)]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.myanimelist.net/v2/anime/123?fields=mean,num_scoring_users');
    expect(new Headers(calls[0].headers).get('X-MAL-CLIENT-ID')).toBe('test-local-client');
    await service.drain();
    const restarted = new MultiRatingService({ db: reopen(), upstream, now: () => new Date('2026-10-31T01:00:00Z'), malClientId: 'test-local-client', aniListEnabled: false }); services.push(restarted);
    expect(await restarted.get(item, bgm, true)).toMatchObject({ score: 7.8, count: 2 });
    expect(calls).toHaveLength(1);
  });
  it('首次摘要不等待新来源，过期缓存立即返回且失败保留旧评分并冷却', async () => {
    let fail = false, calls = 0, release!: () => void;
    const { service, advance } = await setup(async () => { calls++; if (fail) return new Response('', { status: 500 }); await new Promise<void>(resolve => { release = resolve; }); return malPage(123, 8.2, 10); });
    expect(await service.get(item, bgm)).toMatchObject({ score: 7.7, count: 1, revalidating: true });
    const waiting = service.get(item, bgm, true);
    await vi.waitFor(() => expect(calls).toBe(1)); release();
    expect(await waiting).toMatchObject({ score: 7.7, count: 2 });
    advance(); fail = true;
    expect(await service.get(item, bgm)).toMatchObject({ score: 7.7, count: 2, revalidating: true });
    const failed = await service.get(item, bgm, true);
    expect(failed.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8.2, status: 'ready', error: expect.any(String) });
    await service.get(item, bgm, true); expect(calls).toBe(2);
  });
  it('peek不触发请求；上游错误不阻塞Bangumi，错误响应身份不可缓存', async () => {
    let calls = 0; const { service } = await setup(async () => { calls++; return malPage(999, 9, 100); });
    expect(await service.peek(item, bgm)).toMatchObject({ score: 7.7, count: 1 }); expect(calls).toBe(0);
    const result = await service.get(item, bgm, true);
    expect(result).toMatchObject({ score: 7.7, count: 1 });
    expect(result.sources.find(source => source.provider === 'mal')).toMatchObject({ score: null, status: 'unavailable', error: expect.any(String) });
  });
  it('公开POST读取AniList评分，Filmarks精确映射只返回评分数据', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const { service } = await setup(async (url, init) => {
      calls.push({ url, init });
      if (url.startsWith('https://filmarks.com/')) return new Response('<link rel="canonical" href="https://filmarks.com/animes/4998/6805"><script type="application/ld+json">{"@type":"TVSeason","url":"https://filmarks.com/animes/4998/6805","aggregateRating":{"ratingValue":"3.6","bestRating":"5","reviewCount":"23"}}</script>');
      if (url.startsWith('https://graphql.anilist.co/')) return Response.json({ data: { Media: { id: 200, type: 'ANIME', averageScore: 79, stats: { scoreDistribution: [{ score: 80, amount: 5 }] } } } });
      return malPage(123, 8.21, 111);
    }, { aniListEnabled: true });
    const result = await service.get({ ...item, filmarksUrl }, bgm, true);
    expect(result).toMatchObject({ score: 7.8, count: 4 });
    expect(result.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, votes: 23, maxScore: 5 });
    const aniListCall = calls.find(call => call.url === 'https://graphql.anilist.co/')!;
    expect(aniListCall.init?.method).toBe('POST');
    const query = JSON.parse(aniListCall.init?.body as string).query;
    expect(query).toContain('Media(id:200,type:ANIME)'); expect(query).toContain('averageScore');
  });
  it.each([23, null])('旧Filmarks人数缓存保留原分并只补取一次，解析后人数%s跨重启复用', async count => {
    let calls = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { service, db, upstream, reopen } = await setup(async () => {
      calls++; await gate;
      return new Response(`<link rel="canonical" href="https://filmarks.com/animes/4998/6805"><script type="application/ld+json">${JSON.stringify({ '@type': 'TVSeason', url: 'https://filmarks.com/animes/4998/6805', aggregateRating: { ratingValue: '3.6', bestRating: '5', ...(count === null ? {} : { reviewCount: String(count) }) } })}</script>`);
    });
    const filmItem = { id: 'bgm:1', bangumiId: 1, filmarksUrl };
    db.prepare("INSERT INTO ratings VALUES('filmarks','4998/6805',3.6,NULL,'ready',?,'filmarks-legacy')").run(bgm.fetchedAt);
    expect((await service.peek(filmItem, bgm)).sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, votes: null, fetchedAt: bgm.fetchedAt });
    expect(calls).toBe(0);
    const stale = await service.get(filmItem, bgm);
    expect(stale.revalidating).toBe(true);
    expect(stale.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, fetchedAt: bgm.fetchedAt });
    for (let index = 0; index < 5; index++) await service.get(filmItem, bgm);
    await vi.waitFor(() => expect(calls).toBe(1)); release();
    const updated = await service.get(filmItem, bgm, true);
    expect(updated.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, votes: count });
    expect(updated.revalidating).not.toBe(true);
    expect(Object.keys(updated.sources.find(source => source.provider === 'filmarks')!).sort()).toEqual(['fetchedAt', 'maxScore', 'provider', 'score', 'status', 'url', 'votes']);
    await service.drain();
    const restarted = new MultiRatingService({ db: reopen(), upstream, now: () => new Date('2026-10-31T01:00:00Z'), aniListEnabled: false }); services.push(restarted);
    for (let index = 0; index < 5; index++) {
      const result = await restarted.get(filmItem, bgm, true);
      expect(result.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, votes: count });
      expect(result.revalidating).not.toBe(true);
    }
    expect(calls).toBe(1);
  });
  it('旧Filmarks人数缓存补取限流后保留分数及重试冷却', async () => {
    let calls = 0;
    const { service, db } = await setup(async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': '120' } }); });
    const filmItem = { id: 'bgm:1', bangumiId: 1, filmarksUrl };
    db.prepare("INSERT INTO ratings VALUES('filmarks','4998/6805',3.6,NULL,'ready',?,'filmarks-legacy')").run(bgm.fetchedAt);
    const failed = await service.get(filmItem, bgm, true);
    expect(failed.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, votes: null, error: expect.any(String) });
    expect(failed.retryAfterMs).toBeGreaterThan(60_000);
    await service.get(filmItem, bgm, true); expect(calls).toBe(1);
  });
  it('AniList不同作品的POST请求及持久缓存分别隔离且都参与综合分', async () => {
    vi.useFakeTimers(); const ids: number[] = [];
    const { service, upstream, reopen } = await setup(async (url, init) => {
      expect(url).toBe('https://graphql.anilist.co/'); expect(init?.method).toBe('POST');
      const query = JSON.parse(init?.body as string).query as string;
      const id = Number(query.match(/Media\(id:(\d+),type:ANIME\)/)?.[1]); ids.push(id);
      return Response.json({ data: { Media: { id, type: 'ANIME', averageScore: id === 200 ? 80 : 60, stats: { scoreDistribution: [{ score: id === 200 ? 80 : 60, amount: id === 200 ? 7 : 3 }] } } } });
    }, { aniListEnabled: true });
    const firstItem = { ...item, externalIds: { aniList: 200 } }, secondItem = { ...item, id: 'bgm:2', externalIds: { aniList: 201 } };
    const first = service.get(firstItem, bgm, true);
    await vi.waitFor(() => expect(ids).toEqual([200]));
    const second = service.get(secondItem, bgm, true); await vi.advanceTimersByTimeAsync(2200);
    const [initial, changed] = await Promise.all([first, second]);
    expect(initial).toMatchObject({ score: 7.7, count: 2 });
    expect(initial.sources.find(source => source.provider === 'anilist')).toMatchObject({ score: 80, votes: 7, url: 'https://anilist.co/anime/200', status: 'ready' });
    expect(changed).toMatchObject({ score: 7.7, count: 2 });
    expect(changed.sources.find(source => source.provider === 'anilist')).toMatchObject({ score: 60, votes: 3, url: 'https://anilist.co/anime/201', status: 'ready' });
    await service.drain();
    const restarted = new MultiRatingService({ db: reopen(), upstream, now: () => new Date('2026-10-31T01:00:00Z'), aniListEnabled: true }); services.push(restarted);
    const [cachedFirst, cachedSecond] = await Promise.all([restarted.get(firstItem, bgm, true), restarted.get(secondItem, bgm, true)]);
    expect(cachedFirst).toMatchObject({ score: 7.7, count: 2 });
    expect(cachedFirst.sources.find(source => source.provider === 'anilist')).toMatchObject({ score: 80, votes: 7, url: 'https://anilist.co/anime/200' });
    expect(cachedSecond).toMatchObject({ score: 7.7, count: 2 });
    expect(cachedSecond.sources.find(source => source.provider === 'anilist')).toMatchObject({ score: 60, votes: 3, url: 'https://anilist.co/anime/201' });
    expect(ids).toEqual([200, 201]);
  });
  it('批量工作遵守每站请求间隔且不占据全部共享上游并发', async () => {
    vi.useFakeTimers(); const starts: number[] = [];
    const { service, upstream } = await setup(async url => { starts.push(Date.now()); const id = Number(new URL(url).pathname.split('/').at(-1)); return malPage(id, 8, 10); });
    const first = service.get(item, bgm, true), second = service.get({ ...item, externalIds: { mal: 124 } }, bgm, true);
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    expect(upstream.stats().background).toBeLessThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(1200);
    await Promise.all([first, second]); expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1100);
  });
  it('排队和自动重试后按真实发出时间限速，同一站永远只有一部在请求', async () => {
    vi.useFakeTimers();
    const started = Date.now(), calls: number[][] = [];
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const { service, upstream } = await setup(async url => {
      if (url.includes('example.com')) { await gate; return new Response('busy'); }
      const id = Number(url.split('/').at(-1));
      calls.push([id, Date.now() - started]);
      if (calls.length === 1) return new Response('', { status: 502 });
      return malPage(id, 8, 20);
    });
    const busy = Array.from({ length: 4 }, (_, i) => upstream.request(`https://example.com/${i}`));
    const second = { ...item, externalIds: { mal: 124 } };
    await service.get(item, bgm);
    await service.get(second, bgm);
    await vi.advanceTimersByTimeAsync(2000);
    expect(upstream.stats().queued).toBe(1);
    open();
    await Promise.all(busy);
    await vi.advanceTimersByTimeAsync(1099);
    expect(calls).toEqual([[123, 2000]]);
    await vi.advanceTimersByTimeAsync(1);
    await service.get(item, bgm, true);
    expect(service.confirmationDelay(second)).toBe(1100);
    await vi.advanceTimersByTimeAsync(1100);
    await service.drain();
    expect(calls).toEqual([[123, 2000], [123, 3100], [124, 4200]]);
  });
  it('关联ID改变不会串用其他已缓存作品的评分', async () => {
    const ids: number[] = [];
    const { service, db } = await setup(async url => { const id = Number(new URL(url).pathname.split('/').at(-1)); ids.push(id); return malPage(id, id === 123 ? 8 : 6, 10); });
    db.prepare("INSERT INTO ratings VALUES('mal','125',10,500,'ready',?,'mal-page')").run(bgm.fetchedAt);
    const initial = await service.get(item, bgm, true);
    expect(initial.sources.find(source => source.provider === 'mal')?.score).toBe(8);
    const changed = await service.get({ ...item, externalIds: { mal: 124 } }, bgm, true);
    expect(changed.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 6, url: 'https://myanimelist.net/anime/124' });
    expect((await service.get({ ...item, externalIds: { mal: 125 } }, bgm, true)).sources[1]).toMatchObject({ score: 10, votes: 500 });
    expect(ids).toEqual([123, 124]);
  });
  it('同站排队时间计入默认 15 秒等待预算，返回后仍能复用未完成的任务', async () => {
    vi.useFakeTimers();
    const releases = new Map<number, () => void>(), calls: number[] = [];
    const { service, upstream } = await setup(async url => {
      const id = Number(url.split('/').at(-1));
      calls.push(id);
      await new Promise<void>(resolve => releases.set(id, resolve));
      return malPage(id, 8, 10);
    });
    const other = { ...item, externalIds: { mal: 124 } };
    try {
      await service.get(item, bgm);
      await service.get(other, bgm);
      let returned = false;
      const waiting = service.get(other, bgm, true).then(value => { returned = true; return value; });
      await vi.advanceTimersByTimeAsync(8000);
      expect(calls).toEqual([123]);
      releases.get(123)!();
      await service.get(item, bgm, true);
      await vi.advanceTimersByTimeAsync(6999);
      expect(calls).toEqual([123, 124]);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await waiting).toMatchObject({ score: 7.7, count: 1, revalidating: true });
      releases.get(124)!();
      expect(await service.get(other, bgm, true)).toMatchObject({ score: 7.7, count: 2 });
      expect(calls).toEqual([123, 124]);
    } finally {
      releases.forEach(release => release()); upstream.close(); await service.drain();
    }
  });
  it('三个站独立请求，留一个名额给前台，wait到期后后台任务继续', async () => {
    vi.useFakeTimers();
    const releases = new Map<string, () => void>();
    const { service, upstream } = await setup(async url => {
      const name = new URL(url).hostname;
      if (name === 'example.com') return new Response('ok');
      await new Promise<void>(resolve => releases.set(name, resolve));
      if (name === 'filmarks.com') return new Response('', { status: 404 });
      if (name === 'graphql.anilist.co') return Response.json({ data: { Media: { id: 200, type: 'ANIME', averageScore: 79 } } });
      return malPage(123, 8, 10);
    }, { aniListEnabled: true });
    const linked = { ...item, filmarksUrl };
    await service.get(linked, bgm);
    try {
      expect([...releases.keys()].sort()).toEqual(['filmarks.com', 'graphql.anilist.co', 'myanimelist.net']);
      const waiting = service.get(linked, bgm, true, 500);
      const maintenance = upstream.request('https://example.com/maintenance', { background: true });
      expect(upstream.stats()).toMatchObject({ active: 3, queued: 1 });
      const detail = upstream.request('https://example.com/detail');
      expect(upstream.stats()).toMatchObject({ active: 4, queued: 1 });
      await detail;
      await vi.advanceTimersByTimeAsync(500);
      expect(await waiting).toMatchObject({ score: 7.7, count: 1, revalidating: true });
      releases.get('myanimelist.net')!();
      await maintenance;
      await vi.waitFor(() => expect(service.peekKnown(linked, bgm)).toMatchObject({ count: 2, revalidating: true }));
    } finally {
      releases.forEach(release => release()); upstream.close(); await service.drain();
    }
  });
  it.each(['transport', '503'])('MAL %s故障快速冷却已排队和新作品，Filmarks继续且冷却后可恢复', async failure => {
    vi.useFakeTimers(); let offline = true, release!: () => void, filmarksCalls = 0;
    const malIds: number[] = [];
    const { service, db } = await setup(async url => {
      if (url.startsWith('https://filmarks.com/')) { filmarksCalls++; return new Response('<link rel="canonical" href="https://filmarks.com/animes/4998/6805"><script type="application/ld+json">{"@type":"TVSeason","url":"https://filmarks.com/animes/4998/6805","aggregateRating":{"ratingValue":"3.6","bestRating":"5"}}</script>'); }
      const id = Number(new URL(url).pathname.split('/').at(-1)); malIds.push(id);
      if (malIds.length === 1) await new Promise<void>(resolve => { release = resolve; });
      if (offline) { if (failure === '503') return new Response('', { status: 503 }); throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }); }
      return malPage(id, 8.6, 20);
    }, { now: () => new Date(Date.now()) });
    const second = { ...item, id: 'bgm:2', externalIds: { mal: 124 }, filmarksUrl }, oldAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    db.prepare("INSERT INTO ratings VALUES('mal','124',8.2,30,'ready',?,'mal-page')").run(oldAt);
    await service.get(item, bgm); await vi.waitFor(() => expect(malIds).toEqual([123]));
    await service.get(second, bgm); release();
    await vi.waitFor(() => expect(filmarksCalls).toBe(1)); await vi.advanceTimersByTimeAsync(2000);
    expect(malIds).toEqual([123, 123]);
    await service.drain();
    const failed = await service.get(second, bgm, true);
    expect(failed.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8.2, status: 'ready', error: expect.any(String) });
    expect(failed.sources.find(source => source.provider === 'filmarks')).toMatchObject({ score: 3.6, status: 'ready' }); expect(failed.revalidating).not.toBe(true);
    const another = await service.get({ ...item, externalIds: { mal: 125 } }, bgm, true);
    expect(another.sources.find(source => source.provider === 'mal')).toMatchObject({ score: null, status: 'unavailable', error: expect.any(String) }); expect(another.revalidating).not.toBe(true);
    expect(malIds).toEqual([123, 123]);
    offline = false; await vi.advanceTimersByTimeAsync(61_000);
    const recovered = await service.get(second, bgm, true);
    expect(recovered.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8.6, status: 'ready' }); expect(malIds).toEqual([123, 123, 124]);
  });
  it.each(['identity', '404'])('单作品%s失败不封整个MAL来源', async failure => {
    vi.useFakeTimers(); const ids: number[] = [];
    const { service } = await setup(async url => { const id = Number(new URL(url).pathname.split('/').at(-1)); ids.push(id); return id === 123 && failure === '404' ? new Response('', { status: 404 }) : malPage(id === 123 ? 999 : id, 8, 10); }, { now: () => new Date(Date.now()) });
    const first = service.get(item, bgm, true);
    await vi.waitFor(() => expect(ids).toEqual([123])); await first;
    const second = service.get({ ...item, externalIds: { mal: 124 } }, bgm, true);
    await vi.advanceTimersByTimeAsync(1200);
    expect((await second).sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8, status: 'ready' }); expect(ids).toEqual([123, 124]);
  });
  it('提供方冷却遵守上游较长Retry-After，不为每个ID重新请求', async () => {
    vi.useFakeTimers(); const ids: number[] = []; let limited = true;
    const { service } = await setup(async url => { const id = Number(new URL(url).pathname.split('/').at(-1)); ids.push(id); return limited ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : malPage(id, 8, 10); }, { now: () => new Date(Date.now()) });
    await service.get(item, bgm, true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await service.get({ ...item, externalIds: { mal: 124 } }, bgm, true)).revalidating).not.toBe(true); expect(ids).toEqual([123]);
    limited = false; await vi.advanceTimersByTimeAsync(60_000);
    expect((await service.get({ ...item, externalIds: { mal: 124 } }, bgm, true)).sources.find(source => source.provider === 'mal')).toMatchObject({ score: 8, status: 'ready' }); expect(ids).toEqual([123, 124]);
  });
});

describe('服务器空闲评分补齐', () => {
  const old = { ...item, begin: '2001-01-01' };
  const other = { id: 'bgm:2', bangumiId: 2, externalIds: { mal: 124, aniList: 201 }, begin: '2002-01-01', filmarksUrl };
  const aniList = (id: number, averageScore: number | null) => Response.json({ data: { Media: {
    type: 'ANIME', id, averageScore, stats: { scoreDistribution: [{ score: 80, amount: averageScore ? 151 : 0 }] },
  } } });
  it('先补有两个评分的作品，每次一个来源，重启后跳过已存的评分和已核实的暂无评分', async () => {
    const requests: string[] = [];
    const fetcher = async (url: string) => {
      requests.push(url);
      return url.includes('anilist') ? aniList(201, null) : malPage(124, 8, 350);
    };
    const { service, db, reopen } = await setup(fetcher, { aniListEnabled: true });
    const add = db.prepare("INSERT INTO ratings VALUES(?,?,7,1,'ready',?,'detail')");
    add.run('bangumi', '2', bgm.fetchedAt);
    db.prepare("INSERT INTO ratings VALUES('filmarks','4998/6805',4,21,'ready',?,'filmarks-sync')").run(bgm.fetchedAt);
    const items = [old, other];
    const catalog = () => items;
    await service.maintain(catalog);
    expect(requests).toEqual(['https://myanimelist.net/anime/124']);
    expect((await service.peek(other, bgm)).sources[1]).toMatchObject({ score: 8, votes: 350 });
    await service.maintain(catalog);
    expect(requests.length).toBe(2);
    expect((await service.peek(other, bgm)).sources[3]).toMatchObject({ status: 'unrated', votes: 0 });
    service.close();
    const next = new MultiRatingService({ db: reopen(), upstream: new UpstreamClient(fetcher), now: () => new Date(bgm.fetchedAt) });
    services.push(next);
    const updated = [other, { ...old, begin: '2030-01-01' }];
    await next.maintain(() => updated);
    expect(requests.length).toBe(2);
  });
  it('忙时不入队，前台复用已发请求，按需写入后跳过计划中的同一资源', async () => {
    vi.useFakeTimers();
    const occupied = Promise.withResolvers<Response>(), pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('example.com')) return occupied.promise;
      if (url.includes('anilist')) return aniList(200, 81);
      started.resolve();
      return pending.promise;
    });
    const { service, upstream } = await setup(fetcher, { aniListEnabled: true });
    const items = [old];
    const first = upstream.request('https://example.com/other');
    await service.maintain(() => items);
    expect(fetcher).toHaveBeenCalledTimes(1);
    occupied.resolve(new Response('ok'));
    await first; await upstream.idle();
    const background = service.maintain(() => items);
    await started.promise;
    await vi.advanceTimersByTimeAsync(5000);
    await service.maintain(() => items);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const visible = service.get(old, bgm, true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    pending.resolve(malPage(123, 8, 12));
    await background;
    const result = await visible;
    expect(result.sources[1]).toMatchObject({ score: 8, votes: 12 });
    expect(result.sources[3]).toMatchObject({ score: 81, votes: 151 });
    await vi.advanceTimersByTimeAsync(5000);
    await service.maintain(() => items);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('后台超时不重试，不连带拒绝等待同站其他作品的访客', async () => {
    vi.useFakeTimers();
    const started = Promise.withResolvers<void>();
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('124')) return malPage(124, 7, 59);
      started.resolve();
      return new Promise<Response>(() => {});
    });
    const { service } = await setup(fetcher, { now: () => new Date() });
    const items = [old];
    const background = service.maintain(() => items);
    await started.promise;
    const visible = service.get({ ...old, externalIds: { mal: 124 } }, bgm, true);
    await vi.advanceTimersByTimeAsync(6001);
    await background;
    expect((await visible).sources[1]).toMatchObject({ score: 7, votes: 59 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('发布替换时放弃旧扫描，跳过未定档、已禁用来源和无关联作品', async () => {
    const fetcher = vi.fn(async () => malPage(123, 8, 12));
    const { service } = await setup(fetcher);
    let items: Parameters<typeof service.get>[0][] = Array(260).fill(old);
    const scanning = service.maintain(() => items);
    items = [{ ...old, begin: '' }, { ...old, externalIds: { aniList: 200 } }, { ...old, externalIds: undefined }];
    await scanning;
    await service.maintain(() => items);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('历史作品按期重查，已查无分不重复请求，前台也遵守相同缓存周期', async () => {
    vi.useFakeTimers();
    const day = 86_400_000, fetcher = vi.fn(async () => malPage(123, 8, 51));
    const { service, db } = await setup(fetcher, { now: () => new Date() });
    const at = Date.now() - 59 * day;
    db.prepare("INSERT INTO ratings VALUES('mal','123',NULL,0,'unrated',?,'mal-page')").run(new Date(at).toISOString());
    // Isolate the MAL deadline. A linked Bangumi title without metadata is due immediately.
    const malOnly = { ...old, bangumiId: null, externalIds: { mal: 123 } }, items = [malOnly];
    await service.maintain(() => items);
    const empty = await service.get(malOnly, { rating: null, fetchedAt: null }, true);
    expect(service.cardRating(malOnly, empty)?.refreshAt).toBe(at + 60 * day);
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(day);
    await service.maintain(() => items);
    expect((await service.get(malOnly, { rating: null, fetchedAt: null }, true)).sources[1]).toMatchObject({ score: 8, votes: 51 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('限流不重试也不阻塞另一站，重启仍遵守 Retry-After，旧分保留', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (url: string) => url.includes('anilist') ? aniList(200, 80)
      : new Response(null, { status: 429, headers: { 'retry-after': '3600' } }));
    const { service, db, reopen } = await setup(fetcher, { aniListEnabled: true, now: () => new Date() });
    db.prepare("INSERT INTO ratings VALUES('mal','123',7,22,'ready',?,'mal-page')").run('2001-01-02T00:00:00.000Z');
    const items = [old];
    await service.maintain(() => items);
    expect((await service.peek(old, bgm)).sources[1]).toMatchObject({ score: 7, votes: 22 });
    service.close();
    const next = new MultiRatingService({ db: reopen(), upstream: new UpstreamClient(fetcher), now: () => new Date() });
    services.push(next);
    await next.maintain(() => items);
    await next.maintain(() => items);
    expect(fetcher.mock.calls.map(call => new URL(call[0]).hostname)).toEqual(['myanimelist.net', 'graphql.anilist.co']);
    await vi.advanceTimersByTimeAsync(3600_000);
    await next.maintain(() => items);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
