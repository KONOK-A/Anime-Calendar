import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ARCHIVE_FILE, ARCHIVE_RATING_AGE } from '../server/archive.js';
import { detailCacheKey } from '../server/sqlite/legacy.js';
import { AnimeService } from '../server/service.js';
import { retainUnavailableRatings } from '../shared/scores.js';
import { resolveRatingSummary } from '../src/rating-display.js';
import { openDatabase } from '../server/sqlite/database.js';
import { loadResources } from '../server/sqlite/resources.js';
import { rawCatalog } from './fixtures.js';

const time = Date.parse('2027-01-16T01:00:00Z'), hour = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
const rating = (score: number) => ({ score, total: 100, rank: null });
const calendar = (score?: number) => [{ items: [{ id: 1, type: 2, rating: score && rating(score),
  images: { common: 'https://lain.bgm.tv/preview.png' } }] }];
let now: number, directory: string, service: AnimeService, requests: string[], online: boolean;
beforeEach(async () => {
  now = time;
  directory = await mkdtemp(join(tmpdir(), 'calendar-rating-policy-'));
  requests = [];
  online = false;
  await save('catalog', rawCatalog, time);
});
function open() {
  return AnimeService.open({ directory, now: () => new Date(now), overridesPath: join(directory, 'overrides.json'),
    fetcher: async url => {
      if (url.endsWith('/calendar')) return Response.json(calendar(9));
      if (url.includes('raw.githubusercontent.com')) return Response.json(rawCatalog);
      requests.push(url);
      if (online && url.endsWith('/subjects/1')) return Response.json({ id: 1, name: '原名', rating: rating(8) });
      return new Response(null, { status: 404 });
    } });
}
afterEach(async () => {
  if (service) { await service.drain(); service.close(); }
  await rm(directory, { recursive: true, force: true });
});
function save(key: string, data: unknown, at: number) {
  return writeFile(join(directory, key + '.json'), JSON.stringify({ version: 1, fetchedAt: iso(at), data }));
}
async function archive(at: number) {
  const rows = [1, 2].map(id => ({ id, name: '原名', cn: '中文', aliases: [], type: 'tv', date: '2026-10-01',
    end: '', summary: '历史简介', tags: ['科幻'], episodes: 12, rating: rating(8), include: true }));
  await writeFile(join(directory, ARCHIVE_FILE), gzipSync(JSON.stringify({ version: 1, digest: '1'.repeat(64), publishedAt: iso(at), rows })));
}
async function season(id: string) {
  const item = service.item(id)!;
  service.seasonRatings.get(item.season, [item]);
  await service.drain();
  return service.seasonRatings.get(item.season, [item]).entries[0];
}
async function imported(id: number) {
  const db = openDatabase(':memory:');
  try {
    const local = await AnimeService.readLocalCatalog(directory, join(directory, 'overrides.json'), new Date(now));
    (await loadResources(directory, local.snapshot, local.archive, local.previews, new Date(now))).write(db);
    return db.prepare("SELECT * FROM ratings WHERE provider='bangumi' AND external_key=?").get(String(id));
  } finally { db.close(); }
}

it('三条路径共用更新的日历分，保留详情真实时间，刷新后旧内存分不覆盖新分', async () => {
  await save('calendar', calendar(7), time);
  await save(detailCacheKey('bgm:1'), { id: 1, name: '原名', summary: '正式简介', rating: rating(6) }, time - hour);
  service = await open();
  expect((await season('bgm:1')).rating).toEqual(rating(7));
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ score: 7, fetchedAt: iso(time) });
  expect(await imported(1)).toMatchObject({ feed: 'preview', score: 7, fetched_at: iso(time) });
  expect(await service.detail('bgm:1')).toMatchObject({ rating: rating(7), summary: '正式简介', detailFetchedAt: iso(time - hour) });
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ score: 7, fetchedAt: iso(time) });
  now += hour;
  await service.refresh();
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ score: 9, fetchedAt: iso(now) });
  expect(await season('bgm:1')).toMatchObject({ rating: rating(9), fetchedAt: iso(now) });
  expect(requests).toEqual([]);
});

it('预览刷新同时更新已缓存的单项分和季榜，无需请求详情', async () => {
  await save('calendar', calendar(7), time);
  service = await open();
  expect((await service.ratings('bgm:1', true))?.score).toBe(7);
  expect((await season('bgm:1')).rating).toEqual(rating(7));
  now += hour;
  await service.refresh();
  expect((await service.ratings('bgm:1', true))?.score).toBe(9);
  expect((await season('bgm:1')).rating).toEqual(rating(9));
  expect(requests).toEqual([]);
});

it('同时取得的完整详情明确无分时，不用预览旧分补齐', async () => {
  await save('calendar', calendar(7), time);
  await save(detailCacheKey('bgm:1'), { id: 1, name: '原名' }, time);
  service = await open();
  expect((await season('bgm:1')).rating).toBeNull();
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ status: 'unrated', fetchedAt: iso(time) });
  expect((await service.detail('bgm:1'))?.rating).toBeNull();
  expect(await imported(1)).toMatchObject({ feed: 'detail', score: null, status: 'unrated', fetched_at: iso(time) });
  expect(requests).toEqual([]);
});

it('较晚入库的旧批次不回退最新在线观测，同一时刻详情能纠正已有预览', async () => {
  const db = openDatabase(':memory:');
  const batch = async (date: Date) => {
    const local = await AnimeService.readLocalCatalog(directory, join(directory, 'overrides.json'), date);
    return loadResources(directory, local.snapshot, local.archive, local.previews, date);
  };
  try {
    await save('calendar', calendar(7), time);
    const previous = await batch(new Date(time));
    await save('calendar', calendar(9), time + hour);
    (await batch(new Date(time + hour))).write(db);
    previous.write(db);
    const score = () => db.prepare("SELECT feed, score FROM ratings WHERE provider='bangumi' AND external_key='1'").get();
    expect(score()).toEqual({ feed: 'preview', score: 9 });
    await save(detailCacheKey('bgm:1'), { id: 1, name: '原名' }, time + hour);
    (await batch(new Date(time + hour))).write(db);
    expect(score()).toEqual({ feed: 'detail', score: null });
  } finally { db.close(); }
});

it('从预览建立的季榜在成功取得较新详情后使用详情分', async () => {
  await save('calendar', calendar(7), time);
  service = await open();
  expect((await season('bgm:1')).rating).toEqual(rating(7));
  now += hour;
  online = true;
  expect((await service.detail('bgm:1'))?.rating).toEqual(rating(8));
  expect((await season('bgm:1')).rating).toEqual(rating(8));
  expect(requests).toHaveLength(1);
});

it('季榜自身的详情刷新不丢失正在进行的任务', async () => {
  await save('calendar', calendar(7), time);
  service = await open();
  expect((await season('bgm:1')).rating).toEqual(rating(7));
  now += 24 * hour;
  online = true;
  expect(await season('bgm:1')).toMatchObject({ rating: rating(8), fetchedAt: iso(now) });
  expect(requests).toHaveLength(1);
});

it('较新的日历只有图片时，沿用月度预览的有效评分和真实时间', async () => {
  const at = time - hour;
  const subject = { bangumiId: 1, title: '原名', titleCn: '中文', type: 'tv', begin: '2026-10-19', officialSite: null,
    sourceUrl: 'https://bgm.tv/subject/1', episodes: null, preview: { rating: rating(7) } };
  const works = [{ id: 1, title: '原名', type: 'tv', season: '2026-4', site: null, date: '2026-10-19', mal: null, episodes: null }];
  await save('catalog-supplement', { batches: { '2026-4': { at, works, months: { 10: [subject] } } }, additions: [] }, at);
  await save('calendar', calendar(), time);
  service = await open();
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ score: 7, fetchedAt: iso(at) });
  expect(requests).toEqual([]);
  expect(await imported(1)).toMatchObject({ feed: 'preview', score: 7, fetched_at: iso(at) });
  expect(await service.detail('bgm:1')).toMatchObject({ rating: rating(7), image: 'https://lain.bgm.tv/preview.png', detailFetchedAt: null });
});

it('仅有预览图与过期在线分时允许失败回退，保留真实评分时间，不虚报详情新鲜', async () => {
  await save('calendar', calendar(7), time - 25 * hour);
  service = await open();
  expect(await service.detail('bgm:1')).toMatchObject({ rating: rating(7), detailFetchedAt: null, detailFetchFailed: true });
  expect((await service.ratings('bgm:1', true))?.sources[0]).toMatchObject({ score: 7, fetchedAt: iso(time - 25 * hour) });
  expect(requests).toHaveLength(1);
});

it('上游失败时不使用在播作品的归档分，保留预览图与归档简介', async () => {
  await save('calendar', calendar(), time);
  await archive(time);
  service = await open();
  expect(await service.detail('bgm:1')).toMatchObject({ rating: null, summary: '历史简介', image: 'https://lain.bgm.tv/preview.png' });
  expect((await service.ratings('bgm:1', true))?.score).toBeNull();
});

it('跨季浏览填满评分缓存后，同批的已知分不会被后读入的作品挤掉', async () => {
  const items = Array.from({ length: 257 }, (_, i) => ({
    ...rawCatalog.items[1], title: '连播样本' + i, sites: [{ site: 'bangumi', id: String(i + 1) }],
  }));
  await save('catalog', { ...rawCatalog, items }, time);
  await save('calendar', [{ items: items.map((_, i) => ({ id: i + 1, type: 2, rating: rating(i === 0 ? 6.1 : 8) })) }], time);
  service = await open();
  const [oldest, ...other] = service.catalog()!.items;
  expect(service.catalogRatings([oldest]).ratings[oldest.id]?.score).toBe(6.1);
  service.catalogRatings(other.slice(0, 255));
  const current = service.catalogRatings([oldest, other[255]]).ratings;
  expect(current[oldest.id]?.score).toBe(6.1);
  expect(current[other[255].id]?.score).toBe(8);
  expect(requests).toHaveLength(0);
});

it('同年已完结作品从同一份归档补齐评分和集数，未确认完结的条目继续留空', async () => {
  now = Date.parse('2026-12-27T10:00:00Z');
  const catalog = structuredClone(rawCatalog);
  catalog.items[1].end = '2026-12-02T00:00:00Z';
  await save('catalog', catalog, now);
  await archive(now - hour);
  service = await open();
  const ended = service.item('bgm:2')!;
  expect(service.searchDiscovery({ filters: { airing: 'ended' } })?.items.map(x => x.id)).toEqual([ended.id]);
  expect(service.searchDiscovery({ filters: { episodes: 'short', minScore: 7 } })?.items)
    .toMatchObject([{ id: ended.id, score: 8, episodes: 12 }]);
  expect(service.catalogRatings([ended]).ratings[ended.id]?.score).toBe(8);
  expect(await imported(2)).toMatchObject({ feed: 'archive', score: 8 });
  expect(await imported(1)).toBeUndefined();
  expect(requests).toHaveLength(0);
  expect(await service.detail(ended.id)).toMatchObject({ episodes: 12, rating: rating(8) });
});

it('到期后季榜及单项不能因更新失败而复活归档分，详情仍能用归档简介', async () => {
  await save('calendar', calendar(), time);
  await archive(time - ARCHIVE_RATING_AGE + 10_000);
  service = await open();
  const previous = await season('bgm:2');
  const cached = (await service.ratings('bgm:2', true))!;
  const detail = (await service.detail('bgm:2'))!;
  expect(cached.score).toBe(8);
  expect(previous.summary?.score).toBe(8);
  now += 10_000;
  const current = await season('bgm:2');
  expect(current).toMatchObject({ rating: null, summary: { score: null } });
  expect(await imported(2)).toBeUndefined();
  const failed = (await service.ratings('bgm:2', true))!;
  expect(failed.score).toBeNull();
  expect(failed.sources[0]).toMatchObject({ status: 'unavailable', url: cached.sources[0]!.url });
  expect(retainUnavailableRatings(failed, cached, now).score).toBeNull();
  expect(retainUnavailableRatings(current.summary!, previous.summary, now).score).toBeNull();
  expect(previous.rating).toEqual({ ...rating(8), archiveUntil: now });
  expect(detail.rating).toEqual(previous.rating);
  expect(resolveRatingSummary(undefined, undefined, detail.rating, detail.sourceUrl, detail.detailFetchedAt, now)).toBeNull();
  expect(await service.detail('bgm:2')).toMatchObject({ rating: null, summary: '历史简介' });
});
