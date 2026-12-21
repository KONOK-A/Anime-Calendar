import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CacheStore } from '../server/cache.js';
import { normalizeCast, normalizeCharacterName, normalizeStaff } from '../server/credits.js';
import { ResourceCache } from '../server/resources.js';
import { metadata } from '../server/service.js';
import { openDatabase } from '../server/sqlite/database.js';
import { UpstreamClient } from '../server/upstream.js';

const now = '2026-11-02T00:00:00.000Z', earlier = '2026-10-31T00:00:00.000Z';
const rating = { score: 8.5, total: 32, rank: 50 };
const detail = { id: 1, name: '作品', eps: 12, rating, summary: '简介', tags: [{ name: '原创' }], extra: '不存储',
  images: { common: 'http://lain.bgm.tv/img/card.jpg', large: 'https://other.example/unsafe' } };
const url = 'https://api.bgm.tv/v0/subjects/1';
const validate = (raw: unknown) => metadata(raw, 1);
let dir: string, db: ReturnType<typeof openDatabase>, upstream: UpstreamClient;
const fetcher = vi.fn(async (_url: string): Promise<Response> => Response.json(detail));
const cache = () => new ResourceCache(new CacheStore(dir), upstream, () => new Date(now), db);
const score = () => db.prepare("SELECT * FROM ratings WHERE provider='bangumi' AND external_key='1'").get();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'calendar-detail-db-'));
  db = openDatabase(join(dir, 'test.sqlite'));
  upstream = new UpstreamClient(fetcher);
  fetcher.mockClear();
});
afterEach(async () => {
  await upstream.idle();
  upstream.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

it('详情与人员资料以规范化格式入库，重开后无需旧文件和上游', async () => {
  const current = cache();
  const result = await current.get('detail-1', url, validate);
  expect(result).toMatchObject({ data: { summary: '简介', episodes: 12, adaptation: '原创', rating,
    image: null, imageVariants: { card: 'https://lain.bgm.tv/img/card.jpg' } }, error: null });
  expect(score()).toMatchObject({ feed: 'detail', score: rating.score, votes: rating.total, fetched_at: now });
  fetcher.mockResolvedValueOnce(Response.json([{ name: '甲', relation: '監督' }]))
    .mockResolvedValueOnce(Response.json([{ id: 3, name: '乙', relation: '主角', actors: [{ id: 4, name: '丙' }] }]))
    .mockResolvedValueOnce(Response.json({ id: 3, name: '乙', name_cn: '小乙' }));
  await current.get('credits-persons-1', url + '/persons', normalizeStaff);
  await current.get('credits-characters-1', url + '/characters', normalizeCast);
  await current.get('character-name-3', 'https://api.bgm.tv/v0/characters/3', raw => normalizeCharacterName(raw, 3));
  await current.drain();
  expect((await readdir(dir)).filter(name => name.endsWith('.json'))).toEqual([]);
  expect(JSON.stringify(db.prepare('SELECT payload_json FROM resources').all())).not.toMatch(/不存储|unsafe/);
  db.close();
  db = openDatabase(join(dir, 'test.sqlite'));
  const restarted = cache();
  expect(await restarted.get('detail-1', url, validate)).toEqual(result);
  expect((await restarted.read('credits-persons-1', normalizeStaff))?.data).toEqual([{ role: '导演', names: ['甲'] }]);
  expect((await restarted.read('credits-characters-1', normalizeCast))?.data).toEqual([{ id: 3, name: '乙', relation: '主角', actors: [{ id: 4, name: '丙' }] }]);
  expect((await restarted.read('character-name-3', raw => normalizeCharacterName(raw, 3)))?.data).toEqual({ id: 3, originalName: '乙', name: '小乙' });
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('不把损坏的详情视为未评分，重新取得有效资料后才替换', async () => {
  db.prepare("INSERT INTO resources VALUES ('detail','1',?,?)").run(now, JSON.stringify({ ...validate(detail), rating: {} }));
  const current = cache();
  expect(await current.read('detail-1', validate)).toBeNull();
  fetcher.mockResolvedValueOnce(Response.json({ ...detail, id: 2 }));
  expect(await current.get('detail-1', url, validate)).toMatchObject({ data: null, errorSource: 'upstream' });
  expect(score()).toBeUndefined();
  expect((await cache().get('detail-1', url, validate)).data?.rating).toEqual(rating);
  expect(score()?.status).toBe('ready');
});

it.each([now, '2026-11-02T00:01:00.000Z'])('详情明确暂无评分，与预览按时间裁决 %s', async at => {
  db.prepare("INSERT INTO ratings VALUES ('bangumi','1',7,90,'ready',?,'preview')").run(at);
  fetcher.mockResolvedValueOnce(Response.json({ id: 1, name: '作品' }));
  expect((await cache().get('detail-1', url, validate)).error).toBeNull();
  expect(score()).toMatchObject(at === now
    ? { feed: 'detail', status: 'unrated', score: null, votes: null }
    : { feed: 'preview', status: 'ready', score: 7, votes: 90 });
});

it('评分入库失败则整笔回滚，保留缓存并提示，解除故障后可重试', async () => {
  db.prepare("INSERT INTO resources VALUES ('detail','1',?,?)").run(earlier, JSON.stringify({ ...validate(detail), summary: '旧介绍', id: '非法字段' }));
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON ratings BEGIN SELECT RAISE(ABORT,'blocked'); END");
  const current = cache();
  const failed = await current.get('detail-1', url, validate, true);
  expect(failed).toMatchObject({ fetchedAt: earlier, data: { summary: '旧介绍' }, errorSource: 'persistence' });
  expect(failed.data).not.toHaveProperty('id');
  expect((await cache().read('detail-1', validate))?.data.summary).toBe('旧介绍');
  expect(score()).toBeUndefined();
  db.exec('DROP TRIGGER fail');
  expect((await current.get('detail-1', url, validate, true)).data?.summary).toBe('简介');
  expect(score()?.score).toBe(8.5);
});
