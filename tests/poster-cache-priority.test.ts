import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PosterError, PosterStore, type PosterSize } from '../server/posters.js';
import { UpstreamClient } from '../server/upstream.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX6sAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const url = 'https://lain.bgm.tv/pic/cover.png';
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const stores: PosterStore[] = [], dirs: string[] = [];

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'poster-priority-'));
  dirs.push(dir);
  const fetcher = vi.fn(async (source: string) => source.endsWith('.gif')
    ? new Response(gif, { headers: { 'content-type': 'image/gif' } })
    : new Response(png, { headers: { 'content-type': 'image/png', etag: '"v1"' } }));
  const open = (resolve: () => Promise<string | null>, hint: (id: string, size: PosterSize) => string | null | undefined = () => undefined) => {
    const store = new PosterStore(dir, new UpstreamClient(fetcher), resolve, hint);
    stores.push(store);
    return store;
  };
  return { dir, open, fetcher };
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.drain()));
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('先检查作品封面缓存', () => {
  it('旧日历的小图即使未过期也应升级，新来源的缩略图不能覆盖已有高清图', async () => {
    const { open, fetcher } = await setup();
    const cover = (width: number) => {
      const bytes = Buffer.from(png);
      bytes.writeUInt32BE(width, 16);
      return new Response(bytes, { headers: { 'content-type': 'image/png' } });
    };
    fetcher.mockResolvedValueOnce(cover(100)).mockResolvedValueOnce(cover(800)).mockResolvedValueOnce(cover(150));
    await open(async () => url).get('bgm:1', 'hero');
    const hd = 'https://lain.bgm.tv/hd.png';
    const upgraded = await open(async () => hd).get('bgm:1', 'hero');
    expect(upgraded.bytes.readUInt32BE(16)).toBe(800);
    const changed = open(async () => null, () => 'https://lain.bgm.tv/preview.png');
    expect((await changed.get('bgm:1', 'hero')).etag).toBe(upgraded.etag);
    expect((await open(async () => null).get('bgm:1', 'hero')).etag).toBe(upgraded.etag);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('同一 URL 的后台校验收到小图时也保留原始高清图', async () => {
    const { open, fetcher, dir } = await setup();
    const jpeg = (width: number) => new Response(Uint8Array.from([255,216,255,224,0,4,1,2,255,194,0,11,8,1,144,width >> 8,width & 255,1,1,17,0,255,217]),
      { headers: { 'content-type': 'image/jpeg' } });
    fetcher.mockResolvedValueOnce(jpeg(400)).mockResolvedValueOnce(jpeg(150));
    const store = open(async () => url);
    const original = await store.get('bgm:1', 'card');
    const descriptor = join(dir, hash(url) + '.json');
    const old = JSON.parse(await readFile(descriptor, 'utf8'));
    await writeFile(descriptor, JSON.stringify({ ...old, checkedAt: 1 }));
    expect((await store.get('bgm:1', 'card')).cache).toBe('stale');
    await store.drain();
    expect(JSON.parse(await readFile(descriptor, 'utf8')).blob).toBe(old.blob);
    expect((await store.get('bgm:1', 'card')).etag).toBe(original.etag);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('重启后不依赖作品详情即可复用原尺寸图片和 ETag', async () => {
    const { open, fetcher } = await setup();
    const first = await open(async () => url).get('bgm:1', 'card');
    const offline = vi.fn(async () => { throw Error('offline'); });
    const restored = open(offline);
    await expect(restored.get('bgm:1', 'card')).resolves.toMatchObject({ cache: 'hit', etag: first.etag, bytes: png });
    expect(offline).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(restored.get('bgm:2', 'card')).rejects.toThrow('offline');
  });

  it('跨尺寸只兜底同一作品，确定被移除或来源未受信时不返回旧图', async () => {
    const { open } = await setup();
    await open(async () => url).get('bgm:1', 'thumb');
    const offline = async () => { throw Error('offline'); };
    await expect(open(offline).get('bgm:1', 'hero')).resolves.toMatchObject({ cache: 'stale', bytes: png });
    const removed = open(offline, () => { throw new PosterError('不在目录', 404); });
    await expect(removed.get('bgm:1', 'thumb')).rejects.toMatchObject({ statusCode: 404 });
    await expect(open(offline, () => 'https://example.com/other').get('bgm:1', 'thumb')).rejects.toMatchObject({ statusCode: 502 });
  });

  it('来源变更后重新关联，损坏图片不作为有效兜底，清理同时移除索引', async () => {
    const { dir, open } = await setup();
    const initial = open(async () => url);
    await initial.get('bgm:1', 'card');
    const offline = async () => { throw Error('offline'); };
    const changed = open(offline, () => 'https://lain.bgm.tv/new.gif');
    await expect(changed.get('bgm:1', 'card')).resolves.toMatchObject({ bytes: gif });
    await expect(open(offline).get('bgm:1', 'card')).resolves.toMatchObject({ bytes: gif });
    await writeFile(join(dir, hash(gif) + '.bin'), png);
    await expect(open(offline).get('bgm:1', 'card')).rejects.toThrow('offline');
    await changed.maintain({ maxBytes: 0 });
    expect(await readdir(dir)).toEqual([]);
  });

  it('较大尺寸阻塞时先返回同作品的小图，完成后可跨重启复用大图', async () => {
    const { open, fetcher } = await setup();
    const first = open(async () => url);
    await first.get('bgm:1', 'thumb');
    let release!: (url: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const resolve = vi.fn(() => pending);
    const next = open(resolve);
    try {
      const fallback = await Promise.all([next.get('bgm:1', 'hero'), next.get('bgm:1', 'hero')]);
      expect(fallback.map(x => x.cache)).toEqual(['stale', 'stale']);
      const upgrade = next.get('bgm:1', 'hero', true);
      const timer = setTimeout(() => release('https://lain.bgm.tv/hero.gif'), 450);
      try { expect((await upgrade).bytes).toEqual(gif); }
      finally { clearTimeout(timer); }
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally { release('https://lain.bgm.tv/hero.gif'); }
    await next.drain();
    const restored = open(async () => { throw Error('offline'); });
    expect((await restored.get('bgm:1', 'hero')).bytes).toEqual(gif);
    expect((await restored.get('bgm:1', 'thumb')).bytes).toEqual(png);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('损坏的指针不会成为图片请求地址，每次缓存写入也不会遍历目录', async () => {
    const { dir, open, fetcher } = await setup();
    const ref = join(dir, hash('bgm:1') + '.ref');
    await writeFile(ref, JSON.stringify({ card: 'https://example.com/other.png' }));
    const store = open(async () => url);
    const sweep = vi.spyOn(store, 'maintain');
    const result = await store.get('bgm:1', 'card');
    expect(result.cache).toBe('miss');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(url, expect.anything());
    expect(JSON.parse(await readFile(ref, 'utf8'))).toEqual({ card: hash(url) });
    expect(sweep).not.toHaveBeenCalled();
  });

  it('旧 URL 缓存可直接接入，过期异步校验，失败不丢弃旧图', async () => {
    const { dir, open, fetcher } = await setup();
    const descriptor = join(dir, hash(url) + '.json');
    await writeFile(join(dir, hash(png) + '.bin'), png);
    await writeFile(descriptor, JSON.stringify({ version: 1, blob: hash(png), contentType: 'image/png', checkedAt: Date.now() }));
    const known = open(async () => null, () => url);
    expect((await known.get('bgm:1', 'card')).cache).toBe('hit');
    const old = JSON.parse(await readFile(descriptor, 'utf8'));
    await writeFile(descriptor, JSON.stringify({ ...old, checkedAt: 1 }));
    const restored = open(async () => url);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await restored.get('bgm:1', 'card')).cache).toBe('stale');
    await restored.drain();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await restored.get('bgm:1', 'card')).bytes).toEqual(png);
  });
});
