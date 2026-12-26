import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeTestServices, openTestService } from './support/test-service.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { readResource, writeResource } from '../server/sqlite/detail-cache.js';
import { rawCatalog, rawCalendar } from './fixtures.js';
let directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestServices();
  if (directory) await rm(directory, { recursive: true, force: true });
});
describe('退出的后台后继任务', () => {
  it('正在整理缓存时也排空后台维护，不把其遗漏到优雅退出之外', async () => {
    directory = await mkdtemp(join(tmpdir(), 'drain-maintenance-'));
    const service = await openTestService({ directory });
    let release!: () => void;
    vi.spyOn(service.posters, 'maintain').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const maintenance = service.maintain(); let ended = false; const drain = service.drain().then(() => { ended = true; });
    try { await new Promise(resolve => setTimeout(resolve, 20)); expect(ended).toBe(false); }
    finally { release(); await maintenance; await drain; }
  });
  it('角色列表延迟返回后创建的名字更新也在排空完成前写入 SQLite', async () => {
    directory = await mkdtemp(join(tmpdir(), 'drain-chain-'));
    const now = new Date('2026-11-01T00:00:00Z');
    const castGate = Promise.withResolvers<void>(), nameGate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const service = await openTestService({ directory, now: () => now, fetcher: async url => {
      if (url.endsWith('/characters/10')) {
        started.resolve();
        await nameGate.promise;
        return Response.json({ id: 10, name: 'new-name', infobox: [] });
      }
      if (url.endsWith('/characters')) {
        await castGate.promise;
        return Response.json([{ id: 10, name: 'old-name', relation: '主角', actors: [] }]);
      }
      return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
    } });
    await service.refresh();
    const db = openDatabase(join(directory, databaseName));
    try {
      writeResource(db, 'character-name-10', { id: 10, name: 'old-name', originalName: 'old-name' }, '2026-10-30T00:00:00.000Z');
      const names = service.characterNames('bgm:1');
      let drained = false;
      const drain = service.drain().then(() => { drained = true; });
      castGate.resolve();
      expect(await names).toMatchObject({ revalidating: true, names: [{ name: 'old-name' }] });
      await started.promise;
      await new Promise(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
      nameGate.resolve();
      await drain;
      expect(readResource(db, 'character-name-10', +now)).toMatchObject({ data: { name: 'new-name' }, fetchedAt: now.toISOString() });
    } finally {
      castGate.resolve();
      nameGate.resolve();
      db.close();
    }
  });
});
