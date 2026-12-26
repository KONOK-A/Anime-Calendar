import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { metadata } from '../server/metadata.js';
import { ResourceCache } from '../server/resources.js';
import { openDatabase } from '../server/sqlite/database.js';
import { writeResource } from '../server/sqlite/detail-cache.js';
import { UpstreamClient } from '../server/upstream.js';

const key = 'detail-1', url = 'https://example.com/item';
const previous = '2026-10-30T00:00:00.000Z', now = '2026-11-01T00:00:00.000Z';
const validate = (raw: unknown) => metadata(raw, 1);
const detail = { id: 1, name: '作品', summary: 'new' };
const fetcher = vi.fn(async (_url: string) => Response.json(detail));
let db: ReturnType<typeof openDatabase>, upstream: UpstreamClient, cache: ResourceCache;

beforeEach(() => {
  db = openDatabase(':memory:');
  writeResource(db, key, validate({ ...detail, summary: 'old' }), previous);
  fetcher.mockClear();
  upstream = new UpstreamClient(fetcher);
  cache = new ResourceCache(db, upstream, () => new Date(now));
});
afterEach(async () => {
  upstream.close();
  await cache.drain();
  db.close();
});

describe('资料后台更新', () => {
  it('写入失败与上游失败分开记录，保持已提交的数据和获取时间，解除故障后立即重试', async () => {
    db.exec('PRAGMA query_only=ON');
    expect(await cache.get(key, url, validate, true)).toMatchObject({
      data: { summary: 'old' }, fetchedAt: previous, errorSource: 'persistence', error: expect.any(String),
    });
    db.exec('PRAGMA query_only=OFF');
    expect(await cache.get(key, url, validate, true)).toMatchObject({ data: { summary: 'new' }, fetchedAt: now, error: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('过期值立即返回，wait 加入同一资源任务，成功后返回新值', async () => {
    let release!: () => void;
    fetcher.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return Response.json(detail);
    });
    const first = await cache.get(key, url, validate);
    expect(first).toMatchObject({ data: { summary: 'old' }, fetchedAt: previous, revalidating: true });
    const wait = cache.get(key, url, validate, true);
    expect(await cache.get(key, url, validate)).toEqual(first);
    release();
    expect(await wait).toMatchObject({ data: { summary: 'new' }, fetchedAt: now, error: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await cache.drain();
  });

  it('并发首次读取共用一个上游请求和一次校验', async () => {
    const normalize = vi.fn((raw: unknown) => metadata(raw, 2));
    fetcher.mockResolvedValueOnce(Response.json({ ...detail, id: 2 }));
    const load = () => cache.get('detail-2', url, normalize);
    const [a, b] = await Promise.all([load(), load()]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ data: { summary: 'new' }, fetchedAt: now, error: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(normalize).toHaveBeenCalledTimes(1);
  });

  it('失败保留旧资料并冷却，后续读取不会连续请求上游', async () => {
    fetcher.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await cache.get(key, url, validate, true)).toMatchObject({
      data: { summary: 'old' }, fetchedAt: previous, errorSource: 'upstream', error: expect.any(String),
    });
    expect(await cache.get(key, url, validate)).toMatchObject({ data: { summary: 'old' }, revalidating: false, errorSource: 'upstream' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
