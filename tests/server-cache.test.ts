import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CacheStore } from '../server/cache.js';
const dirs: string[] = [];
afterEach(async () => { for (const path of dirs.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() { const path = await mkdtemp(join(tmpdir(), 'server-cache-')); dirs.push(path); return path; }
const validate = (value: unknown) => { if (typeof value !== 'string') throw new Error('bad data'); return value; };
describe('持久缓存恢复与容量', () => {
  it('必要网络排期缓存不按年龄淘汰，在播结束后恢复正常清理', async () => {
    const dir = await directory(), store = new CacheStore(dir), old = new Date(Date.now() - 100 * 86_400_000);
    store.retainStreamingSeasons(['2026-2']);
    await store.write('streaming-2026-2', 'continuing', old.toISOString());
    await store.write('streaming-2026-1', 'inactive', old.toISOString());
    await utimes(join(dir, 'streaming-2026-2.json'), old, old);
    await utimes(join(dir, 'streaming-2026-1.json'), old, old);
    await store.maintain();
    expect((await store.read('streaming-2026-2', validate))?.data).toBe('continuing');
    expect(await store.read('streaming-2026-1', validate)).toBeNull();
    store.retainStreamingSeasons([]); await store.maintain();
    expect(await store.read('streaming-2026-2', validate)).toBeNull();
  });
  it('容量优先淘汰非必要缓存，必要排期仍受总预算限制', async () => {
    const dir = await directory(), store = new CacheStore(dir), old = new Date(Date.now() - 100 * 86_400_000);
    store.retainStreamingSeasons(['2026-2']);
    await store.write('streaming-2026-2', 'continuing', old.toISOString());
    await utimes(join(dir, 'streaming-2026-2.json'), old, old);
    await store.write('streaming-2026-1', 'newer-but-rebuildable', new Date().toISOString());
    const budget = Buffer.byteLength(await readFile(join(dir, 'streaming-2026-2.json')));
    await store.maintain({ maxBytes: budget });
    expect((await store.read('streaming-2026-2', validate))?.data).toBe('continuing');
    expect(await store.read('streaming-2026-1', validate)).toBeNull();
    expect(await store.derivedBytes()).toBeLessThanOrEqual(budget);
    await store.maintain({ maxBytes: 0 }); expect(await store.derivedBytes()).toBe(0);
  });
  it('网络排期缓存写入在本机模式也执行容量预算，无需维护定时器', async () => {
    const dir = await directory(), store = new CacheStore(dir, 250);
    for (const quarter of ['1', '2', '3']) await store.write(`streaming-2026-${quarter}`, quarter.repeat(100), '2026-10-30T00:00:00Z');
    expect(await store.derivedBytes()).toBeLessThanOrEqual(250);
  });
  it('重复损坏告警有界，恢复后清除，损坏原件保留', async () => {
    const dir = await directory(), store = new CacheStore(dir);
    await writeFile(join(dir, 'streaming-2026-1.json'), '{broken');
    for (let i = 0; i < 20; i++) await store.read('streaming-2026-1', validate);
    expect(store.warnings).toHaveLength(1); expect(await readFile(join(dir, 'streaming-2026-1.json'), 'utf8')).toBe('{broken');
    await store.write('streaming-2026-1', 'new', '2026-10-30T00:00:00Z');
    expect((await store.read('streaming-2026-1', validate))?.data).toBe('new'); expect(store.warnings).toHaveLength(0);
  });
  it('网络排期读取最新落盘文件，不沿用已损坏的旧快照', async () => {
    const dir = await directory(), store = new CacheStore(dir);
    await store.write('streaming-2026-1', 'first', '2026-10-29T00:00:00Z');
    await writeFile(join(dir, 'streaming-2026-1.json'), '{broken');
    expect(await store.read('streaming-2026-1', validate)).toBeNull();
    expect(store.warnings).toHaveLength(1);
  });
  it('旧详情、演职、角色名和评分文件不再由来源缓存读写或清理', async () => {
    const dir = await directory(), store = new CacheStore(dir);
    const hash = 'a'.repeat(24);
    const keys = ['detail-' + hash, 'credits-persons-1', 'credits-characters-1', 'character-name-1',
      'ratings-mal-' + hash, 'ratings-filmarks-' + hash, 'ratings-anilist-' + hash];
    const old = new Date(Date.now() - 100 * 86_400_000);
    const original = JSON.stringify({ version: 1, fetchedAt: old.toISOString(), data: 'historical' });
    for (const key of keys) {
      const path = join(dir, key + '.json');
      await writeFile(path, original);
      await utimes(path, old, old);
    }
    await store.maintain({ maxBytes: 0 });
    for (const key of keys) {
      expect(await readFile(join(dir, key + '.json'), 'utf8')).toBe(original);
      await expect(store.read(key, validate)).rejects.toThrow('缓存键无效');
      expect(() => store.write(key, 'new', new Date().toISOString())).toThrow('缓存键无效');
    }
  });
  it('主基础缓存损坏时恢复上一次已校验快照，不删除损坏文件', async () => {
    const dir = await directory(), store = new CacheStore(dir);
    await store.write('catalog', 'first', '2026-10-29T00:00:00Z'); await store.read('catalog', validate);
    await store.write('catalog', 'second', '2026-10-30T00:00:00Z');
    await writeFile(join(dir, 'catalog.json'), '{broken');
    const restored = new CacheStore(dir); expect((await restored.read('catalog', validate))?.data).toBe('first');
    expect(await readFile(join(dir, 'catalog.json'), 'utf8')).toBe('{broken'); expect(restored.warnings.join(' ')).toContain('备份');
  });
  it('清理只涉及网络排期，保留基础源和人工文件', async () => {
    const dir = await directory(), store = new CacheStore(dir);
    await store.write('catalog', 'base', '2026-10-30T00:00:00Z');
    await writeFile(join(dir, 'personal.json'), 'private');
    for (const quarter of ['1', '2', '3']) await store.write(`streaming-2026-${quarter}`, quarter.repeat(100), '2026-10-30T00:00:00Z');
    await store.maintain({ maxBytes: 250 });
    expect((await store.read('catalog', validate))?.data).toBe('base'); expect(await readFile(join(dir, 'personal.json'), 'utf8')).toBe('private');
    expect(await store.derivedBytes()).toBeLessThanOrEqual(250);
  });
});
