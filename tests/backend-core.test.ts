import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeTestServices, openTestService } from './support/test-service.js';
import { rawCatalog, rawCalendar } from './fixtures.js';
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestServices();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function setup(fetcher?: (url: string, init?: RequestInit) => Promise<Response>) {
  const directory = await mkdtemp(join(tmpdir(), 'anime-backend-')); dirs.push(directory);
  let time = new Date('2026-10-30T00:00:00Z');
  const service = await openTestService({ directory, now: () => time, fetcher: fetcher ?? (async url => new Response(JSON.stringify(url.includes('/calendar') ? rawCalendar : rawCatalog))) });
  return { service, directory, setTime: (value: string) => { time = new Date(value); } };
}
describe('服务端快照与来源更新', () => {
  const catalog = (count: number) => ({
    siteMeta: rawCatalog.siteMeta,
    items: Array.from({ length: count }, (_, i) => ({
      ...rawCatalog.items[0], title: '作品' + (i + 1), sites: [{ site: 'bangumi', id: String(i + 1) }],
    })),
  });
  it('过期刷新遇到目录骤减时保留内存、两代磁盘快照及校验器，放送名单仍能独立更新', async () => {
    let count = 101;
    const validators: (string | null)[] = [];
    const { service, directory, setTime } = await setup(async (url, init) => {
      if (url.includes('/calendar')) return Response.json([{ items: [{ id: count === 1 ? 2 : 1, type: 2 }] }]);
      validators.push(new Headers(init?.headers).get('if-none-match'));
      return Response.json(catalog(count), { headers: { etag: '"catalog-' + count + '"' } });
    });
    await service.refresh();
    count = 100;
    await service.refresh();
    const readSnapshots = () => Promise.all(['catalog.json', 'catalog.json.previous'].map(file => readFile(join(directory, file), 'utf8')));
    const before = await readSnapshots();
    const lastGood = service.status().sources.catalog.fetchedAt;
    setTime('2026-10-30T06:00:00Z');
    count = 1;
    await service.refresh('stale');
    expect(service.catalog()?.items).toHaveLength(100);
    expect(service.catalog()?.activeIds).toEqual(['bgm:2']);
    expect(service.status().sources.catalog).toMatchObject({ fetchedAt: lastGood, error: expect.stringMatching(/100.*1.*保留/) });
    expect(await readSnapshots()).toEqual(before);
    const restarted = await openTestService({ directory });
    expect(restarted.catalog()?.items).toHaveLength(100);
    count = 102;
    setTime('2026-10-30T06:15:01Z');
    await service.refresh('stale');
    expect(validators.at(-1)).toBe('"catalog-100"');
    expect(service.status().sources.catalog.error).toBeNull();
    expect(service.catalog()?.items).toHaveLength(102);
    expect((await readSnapshots())[1]).toBe(before[0]);
  });
  it('手动刷新按筛选去重后的基础目录判断，减少超过一成才拒绝', async () => {
    let source = catalog(100);
    const { service } = await setup(async url => Response.json(url.includes('/calendar') ? rawCalendar : source));
    await service.refresh();
    source = catalog(89);
    source.items.push(...source.items.slice(0, 11));
    await service.refresh();
    expect(service.catalog()?.items).toHaveLength(100);
    expect(service.status().sources.catalog.error).toContain('89');
    source = catalog(90);
    await service.refresh();
    expect(service.catalog()?.items).toHaveLength(90);
    expect(service.status().sources.catalog.error).toBeNull();
  });
  it.each(['正常刷新', '丢失原始缓存后重启'])('%s时新增电影不能掩盖旧电视和网络动画目录异常缩水', async mode => {
    const source = catalog(100);
    const fetcher = async (url: string) => Response.json(url.includes('/calendar') ? rawCalendar : source);
    const { service: initial, directory } = await setup(fetcher);
    await initial.refresh();
    const path = join(directory, 'catalog.json');
    let service = initial;
    if (mode === '丢失原始缓存后重启') {
      await closeTestServices();
      await unlink(path);
      service = await openTestService({ directory, now: () => new Date('2026-10-30T01:00:00Z'), fetcher });
    }
    source.items.splice(70);
    for (let i = 0; i < 40; i++) source.items.push({ ...source.items[0]!, type: 'movie', begin: '2026-03-31',
      sites: [{ site: 'bangumi', id: String(900 + i) }] });
    await service.refresh();
    expect(service.status().sources.catalog.error).toMatch(/TV \/ WEB.*100.*异常减少.*70/);
    expect(service.item('bgm:100')).toBeDefined();
    expect(service.item('bgm:900')).toBeUndefined();
    if (service !== initial) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('credits和角色名跨入口复用同一角色列表，过期详情返回旧值供后台更新', async () => {
    let calls = 0, release!: () => void, delayed = false;
    const { service, setTime } = await setup(async url => {
      if (url.endsWith('/characters')) { calls++; await new Promise<void>(resolve => { release = resolve; }); return new Response('[]'); }
      if (url.endsWith('/persons')) return new Response('[]');
      if (url.includes('/subjects/')) { if (delayed) await new Promise<void>(resolve => { release = resolve; }); return new Response(JSON.stringify({ id: 1, name: 'sample', summary: delayed ? 'new' : 'old', images: {} })); }
      return new Response(JSON.stringify(url.includes('/calendar') ? rawCalendar : rawCatalog));
    });
    await service.refresh();
    const credits = service.credits('bgm:1'), names = service.characterNames('bgm:1');
    while (!release) await new Promise(resolve => setTimeout(resolve, 0)); release(); await Promise.all([credits, names]); expect(calls).toBe(1);
    setTime('2026-11-01T00:00:00Z'); delayed = true;
    const old = await service.detail('bgm:1'); expect(old).toMatchObject({ summary: 'old', revalidating: true });
    const fresh = service.detail('bgm:1', true); release(); expect(await fresh).toMatchObject({ summary: 'new' }); await service.drain();
  });
  it('并发请求按等待方式和角色分页独立合并，底层仍只读一次详情与角色列表', async () => {
    const reads: string[] = [];
    const { service } = await setup(async url => {
      if (!url.includes('/subjects/')) return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
      const path = new URL(url).pathname;
      reads.push(path);
      return Response.json(path.endsWith('/subjects/1') ? { id: 1, name: '星旅' } : []);
    });
    await service.refresh();
    const id = 'bgm:1';
    const detail = service.detail(id), credits = service.credits(id), names = service.characterNames(id);
    const confirmed = service.detail(id, true), later = service.characterNames(id, 8);
    expect(service.detail(id)).toBe(detail);
    expect(service.credits(id)).toBe(credits);
    expect(service.characterNames(id)).toBe(names);
    expect(confirmed).not.toBe(detail);
    expect(later).not.toBe(names);
    await Promise.all([detail, confirmed, credits, names, later]);
    expect(reads.sort()).toEqual(['/v0/subjects/1', '/v0/subjects/1/characters', '/v0/subjects/1/persons']);
    const reread = service.detail(id);
    expect(reread).not.toBe(detail);
    expect(await reread).toMatchObject({ id });
    expect(reads).toHaveLength(3);
  });

  it('同一有效目录复用快照，详情和状态不重复生成所有作品', async () => {
    const { service } = await setup(); await service.refresh();
    const first = service.catalog(); expect(service.catalog()).toBe(first);
    expect(service.item('bgm:1')).toBe(first!.items[0]);
    expect(service.status().hasCatalog).toBe(true); expect(service.catalog()).toBe(first);
  });
  it('只更新自动过期来源，不因另一个源失败重复获取新鲜目录', async () => {
    let fail = false; const calls: string[] = [];
    const { service, setTime } = await setup(async url => {
      calls.push(url); if (fail && url.includes('/calendar')) return new Response('', { status: 500 });
      return new Response(JSON.stringify(url.includes('/calendar') ? rawCalendar : rawCatalog));
    });
    await service.refresh(); fail = true; setTime('2026-10-30T06:00:00Z'); await service.refresh('stale');
    setTime('2026-10-30T06:15:01Z'); await service.refresh('stale');
    expect(calls.filter(url => url.includes('data.json'))).toHaveLength(2);
    expect(calls.filter(url => url.includes('/calendar'))).toHaveLength(3);
  });
  it('来源校验器被保存及恢复，304保留原数据并更新核对时间', async () => {
    const headers: Record<string, string>[] = [];
    const { service, setTime } = await setup(async (url, init) => {
      headers.push(init?.headers as Record<string, string>);
      if ((init?.headers as Record<string, string>)?.['if-none-match']) return new Response(null, { status: 304 });
      return new Response(JSON.stringify(url.includes('/calendar') ? rawCalendar : rawCatalog), { headers: { etag: '"source-v1"' } });
    });
    await service.refresh(); setTime('2026-10-30T06:00:00Z'); await service.refresh('stale');
    expect(headers.slice(2).every(value => value['if-none-match'] === '"source-v1"')).toBe(true);
    expect(service.catalog()!.items).toHaveLength(2); expect(service.status().sources.catalog.fetchedAt).toBe('2026-10-30T06:00:00.000Z');
  });
});
