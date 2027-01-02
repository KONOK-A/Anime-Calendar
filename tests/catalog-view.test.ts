import { metadata } from '../server/metadata.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { writeResource } from '../server/sqlite/detail-cache.js';
import { createServer } from 'node:http';
import { listenTestServer } from './support/listen.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { createApp } from '../server/app.js';
import { closeTestServices, openTestService } from './support/test-service.js';
import { buildSchedule } from '../shared/schedule.js';
import { rawCatalog, rawCalendar } from './fixtures.js';
import type { Anime, Overrides } from '../shared/types.js';
import type { CatalogSearchResult } from '../shared/catalog-search.js';

let server: Server | undefined, directory: string | undefined;
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; }
  await closeTestServices();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function boot(available = true, overrides?: Overrides) {
  directory = await mkdtemp(join(tmpdir(), 'anime-view-'));
  const base = structuredClone(rawCatalog);
  base.items[1]!.broadcast = 'R/2026-10-30T10:00:00Z/P2D';
  const source = { ...base, items: [...base.items,
    { ...structuredClone(base.items[0]), title: '跨季作品', begin: '2026-07-01T00:00:00Z', broadcast: 'R/2026-10-28T12:00:00Z/P7D', sites: [{ site: 'bangumi', id: '3' }, { site: 'bilibili', id: '3', begin: '2026-07-01T00:00:00Z', broadcast: 'R/2026-10-28T12:00:00Z/P7D' }] },
    { ...structuredClone(base.items[0]), title: '元旦单次', begin: '2027-01-01T01:00:00Z', end: '2027-01-01T01:00:00Z', broadcast: '', sites: [{ site: 'bangumi', id: '4' }, { site: 'bilibili', id: '4', begin: '2027-01-01T01:00:00Z', broadcast: 'R/2027-01-01T01:00:00Z/P0D' }] },
  ] };
  const calendar = structuredClone(rawCalendar); calendar[0]!.items.push({ id: 3, type: 2 });
  const overridesPath = join(directory, 'overrides.json'); if (overrides) await writeFile(overridesPath, JSON.stringify(overrides));
  let upstreamCalls = 0;
  const service = await openTestService({ directory, overridesPath, now: () => new Date('2026-10-29T04:00:00Z'), fetcher: async url => { upstreamCalls++; return new Response(JSON.stringify(url.includes('/calendar') ? calendar : source)); } });
  if (available) await service.refresh();
  const staticPath = join(directory, 'static');
  const app = createApp(service, staticPath);
  server = await listenTestServer(createServer(app));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing test port');
  return { service, source, url: `http://127.0.0.1:${address.port}`, staticPath, calls: () => upstreamCalls };
}

describe('按页面读取目录', () => {
  it('页面可请求分开传输目录和运行警告，旧客户端与状态接口仍获得完整提示', async () => {
    const { service, url } = await boot();
    const snapshot = service.catalog()!;
    const message = '排期冲突，保留原放送参考';
    snapshot.warnings.push(message);
    const status = service.status.bind(service);
    service.status = (catalog = snapshot) => {
      const value = status(catalog);
      value.warnings.push('缓存读取异常');
      return value;
    };
    for (const suffix of ['weekly?week=2026-10-26', 'season?season=2026-4', 'items?ids=bgm:1']) {
      const path = url + '/api/catalog/' + suffix;
      const normal = await fetch(path);
      const full = await normal.json();
      expect(full.status.warnings).toContain(message);
      const headers = { Prefer: 'warnings=separate', 'if-none-match': normal.headers.get('etag')! };
      const separate = await fetch(path, { headers });
      expect(separate.status).toBe(200);
      expect(separate.headers.get('vary')).toContain('Prefer');
      const view = await separate.json();
      expect(view.catalog.warnings).toEqual(full.catalog.warnings);
      expect(view.status.warnings).toEqual(['缓存读取异常']);
      expect(normal.headers.get('vary')).toContain('Prefer');
      expect(view.revision).toBe(full.revision);
      const etag = separate.headers.get('etag')!;
      expect((await fetch(path, { headers: { ...headers, 'if-none-match': etag } })).status).toBe(304);
      expect(await (await fetch(path, { headers: { 'if-none-match': etag } })).json()).toEqual(full);
    }
    const current = await (await fetch(url + '/api/status')).json();
    expect(current.warnings).toEqual(expect.arrayContaining([message, '缓存读取异常']));
  });

  it('仅同版追番批次省略目录警告，保留运行警告且不混用完整响应缓存', async () => {
    const { service, url } = await boot();
    const path = url + '/api/catalog/items?ids=bgm:1';
    const snapshot = service.catalog()!;
    snapshot.warnings.push('跨批次共用的目录提示');
    const first = await fetch(path);
    const full = await first.json();
    expect(full.catalog.warnings).toContain('跨批次共用的目录提示');
    const previous = service.status.bind(service);
    service.status = (value = snapshot) => {
      const status = previous(value);
      status.warnings.push('实时提示');
      return status;
    };
    const compact = await fetch(path + '&warningsRevision=' + full.revision, { headers: { 'if-none-match': first.headers.get('etag')! } });
    expect(compact.status).toBe(200);
    expect(await compact.json()).toMatchObject({ catalog: { warnings: [], items: full.catalog.items }, status: { warnings: ['实时提示'] } });
    const headers = { Prefer: 'warnings=separate' };
    const sameRevision = await fetch(path + '&warningsRevision=' + full.revision, { headers });
    expect(await sameRevision.json()).toMatchObject({ catalog: { warnings: [] }, status: { warnings: ['实时提示'] } });
    const changedRevision = await fetch(path + '&warningsRevision=old', { headers });
    expect(await changedRevision.json()).toMatchObject({ catalog: { warnings: full.catalog.warnings }, status: { warnings: ['实时提示'] } });
    for (const suffix of ['', '&warningsRevision=old']) {
      const view = await (await fetch(path + suffix)).json();
      expect(view.catalog.warnings).toEqual(full.catalog.warnings);
      expect(view.status.warnings).toContain('跨批次共用的目录提示');
    }
    expect(service.catalog()!.warnings).toContain('跨批次共用的目录提示');
  });
  it('季度原作筛选复用已缓存的作品标签，不额外抓取整季详情', async () => {
    const { calls, url } = await boot();
    const before = calls();
    const db = openDatabase(join(directory!, databaseName));
    try {
      const detail = metadata({ id: 1, name: '星旅', tags: [{ name: '漫改', count: 20 }] }, 1);
      writeResource(db, 'detail-1', detail, '2026-10-29T04:00:00.000Z');
    } finally { db.close(); }
    const path = `${url}/api/catalog/season?season=2026-4`;
    const first = await fetch(path);
    const body = await first.json();
    expect(body.catalog.items.find((item: Anime) => item.id === 'bgm:1')).toMatchObject({ adaptation: '漫改' });
    expect(body.catalog.items.find((item: Anime) => item.id === 'bgm:2')).not.toHaveProperty('adaptation');
    expect((await fetch(path, { headers: { 'if-none-match': first.headers.get('etag')! } })).status).toBe(304);
    expect(calls()).toBe(before);
  });

  it('周表包含跨季在播和当季待定，不下载无关季度，保留完整季度索引', async ({ onTestFinished }) => {
    // The HTTP route defaults the season from the clock, independently of the service fixture.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-29T04:00:00Z') });
    onTestFinished(() => { vi.useRealTimers(); });
    const { url } = await boot();
    const response = await fetch(`${url}/api/catalog/weekly?week=2026-10-26&timezone=Asia/Shanghai`);
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.catalog.items.map((item: { id: string }) => item.id)).toEqual(['bgm:1', 'bgm:2', 'bgm:3']);
    expect(view.seasons).toEqual([{ season: '2027-1', total: 1 }, { season: '2026-4', total: 2 }, { season: '2026-3', total: 1 }]);
    expect(view.status.hasCatalog).toBe(true); expect(view.revision).toEqual(expect.any(String));
    expect(view.scope.type).toBe('weekly');
    expect(buildSchedule(view.catalog, { start: '2026-10-25T16:00:00Z', end: '2026-11-01T16:00:00Z' }).map(event => [event.animeId, event.at]))
      .toEqual([['bgm:1', '2026-10-26T15:30:00.000Z'], ['bgm:3', '2026-10-28T12:00:00.000Z']]);
  });
  it('跨季度周窗包含下一季度的单次上线，不用当前季度代替排期窗口', async () => {
    const { url } = await boot();
    const response = await fetch(`${url}/api/catalog/weekly?week=2026-12-28&timezone=Asia/Tokyo`);
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.catalog.items.some((item: { id: string }) => item.id === 'bgm:4')).toBe(true);
  });
  it('季度空结果与合法失联ID正常返回，尚无基础目录返回503', async () => {
    const { url } = await boot();
    const season = await fetch(`${url}/api/catalog/season?season=2025-1`);
    expect(season.status).toBe(200); expect((await season.json()).catalog.items).toEqual([]);
    const lookup = await fetch(`${url}/api/catalog/items?ids=bgm:3,bgm:3,bd:orphan`);
    expect(lookup.status).toBe(200);
    const view = await lookup.json(); expect(view.catalog.items.map((item: { id: string }) => item.id)).toEqual(['bgm:3']); expect(view.missingIds).toEqual(['bd:orphan']);
  });
  it('无缓存时范围接口提供来源状态供初始化重试，不伪装成空季度', async () => {
    const { url } = await boot(false);
    const response = await fetch(`${url}/api/catalog/season?season=2026-4`);
    expect(response.status).toBe(503); expect((await response.json()).status.hasCatalog).toBe(false);
    const items = await fetch(`${url}/api/catalog/items?ids=bgm:1`);
    expect(items.status).toBe(503); expect((await items.json()).missingIds).toEqual([]);
  });
  it('人工改档和休播记录优先，单次人工安排可使非当季作品进入周表', async () => {
    const { url } = await boot(true, { version: 1, active: [], events: [
      { animeId: 'bgm:1', originalAt: '2026-10-26T15:30:00Z', at: '2026-10-27T15:30:00Z', status: 'cancelled', sourceUrl: 'https://example.com/notice' },
      { animeId: 'bgm:4', at: '2026-10-29T03:00:00Z', status: 'scheduled', sourceUrl: 'https://example.com/special' },
    ] });
    const view = await (await fetch(`${url}/api/catalog/weekly?week=2026-10-26&timezone=Asia/Tokyo`)).json();
    expect(buildSchedule(view.catalog, { start: '2026-10-25T15:00:00Z', end: '2026-11-01T15:00:00Z' }).map(event => [event.animeId, event.at, event.status]))
      .toEqual([['bgm:1', '2026-10-27T15:30:00.000Z', 'cancelled'], ['bgm:3', '2026-10-28T12:00:00.000Z', 'scheduled'], ['bgm:4', '2026-10-29T03:00:00.000Z', 'scheduled']]);
  });
  it('范围读取只使用服务器快照，不新增上游请求', async () => {
    const { url, calls } = await boot(); const before = calls();
    await Promise.all(['/weekly?week=2026-10-26&timezone=Asia/Shanghai', '/season?season=2026-4', '/items?ids=bgm:1'].map(path => fetch(`${url}/api/catalog${path}`)));
    expect(calls()).toBe(before);
  });
  it('全站搜索覆盖各季度的原名、译名和别名，只返回列表需要的字段', async () => {
    const { url, calls } = await boot();
    const before = calls();
    for (const [query, id, season] of [
      ['星旅', 'bgm:1', '2026-4'], ['星之旅', 'bgm:1', '2026-4'],
      ['Ａ　Ｊｏｕｒｎｅｙ', 'bgm:1', '2026-4'], ['跨季作品', 'bgm:3', '2026-3'],
    ] as const) {
      const response = await fetch(`${url}/api/catalog/search?q=${encodeURIComponent(query)}`);
      expect(response.status).toBe(200);
      const result: CatalogSearchResult = await response.json();
      const item = result.items.find(item => item.id === id);
      expect(item).toMatchObject({ id, season });
      expect(Object.keys(item!).sort()).toEqual(['id', 'originalTitle', 'season', 'title', 'type']);
    }
    expect(calls()).toBe(before);
  });
  it('搜索少女歌剧时兼容标题装饰符，TV 前缀优先于剧场版别名', async () => {
    const { url, service, source, calls } = await boot();
    const name = '少女☆歌剧 Revue Starlight';
    source.items[0]!.title = '劇場版 少女☆歌劇 レヴュースタァライト';
    source.items[0]!.titleTranslate = { 'zh-Hans': ['剧场版 ' + name, '剧场版 少女歌剧 Revue Starlight'] };
    source.items[2]!.title = '少女☆歌劇 レヴュースタァライト';
    source.items[2]!.titleTranslate = { 'zh-Hans': [name] };
    await service.refresh();
    const before = calls();
    for (const prefix of ['', 'discover=1&']) {
      for (const query of ['少女歌剧', '少女☆歌剧', '少女歌劇', '少女★歌剧', '少女歌剧 Revue']) {
        const response = await fetch(`${url}/api/catalog/search?${prefix}q=${encodeURIComponent(query)}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ total: 2, items: [
          { id: 'bgm:3', title: name }, { id: 'bgm:1', title: '剧场版 ' + name },
        ] });
      }
    }
    expect(calls()).toBe(before);
  });
  it('刷新目录后全站搜索可找到新增标题，查询参数受限', async () => {
    const { url, service, source } = await boot();
    const path = `${url}/api/catalog/search?q=${encodeURIComponent('刷新后新标题')}`;
    expect(await (await fetch(path)).json()).toMatchObject({ total: 0, items: [] });
    source.items[1]!.title = '刷新后新标题';
    await service.refresh();
    expect(await (await fetch(path)).json()).toMatchObject({ total: 1, items: [{ id: 'bgm:2' }] });
    for (const query of ['q=', 'q=a&q=b', 'q=abc&page=0', `q=${'x'.repeat(121)}`]) {
      expect((await fetch(`${url}/api/catalog/search?${query}`)).status).toBe(400);
    }
  });
  it('哈希资源允许长期缓存，HTML和无哈希资源仍重新验证', async () => {
    const { url, staticPath } = await boot(); await mkdir(join(staticPath, 'assets'), { recursive: true });
    await writeFile(join(staticPath, 'index.html'), '<div>page</div>');
    await writeFile(join(staticPath, 'assets', 'index-12345678.js'), 'console.log(1)');
    await writeFile(join(staticPath, 'plain.js'), 'console.log(2)');
    expect((await fetch(`${url}/assets/index-12345678.js`)).headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${url}/`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${url}/plain.js`)).headers.get('cache-control')).not.toContain('immutable');
  });
  it('拒绝非法范围和过量ID，正确区分周一与任意日期', async () => {
    const { url } = await boot();
    for (const path of ['/weekly?week=2026-10-27&timezone=Asia/Shanghai', '/weekly?week=2026-02-30&timezone=Asia/Tokyo', '/weekly?week=2026-10-26&timezone=UTC', '/season?season=2026-5', '/items?ids=invalid', `/items?ids=${Array.from({ length: 51 }, (_, index) => `bgm:${index}`).join(',')}`]) {
      expect((await fetch(`${url}/api/catalog${path}`)).status, path).toBe(400);
    }
  });
  it('内容未变时返回304，刷新后校验器改变，原完整接口仍然可用', async () => {
    const { url, service, source } = await boot();
    const path = `${url}/api/catalog/season?season=2026-4`;
    const first = await fetch(path); expect(first.status).toBe(200);
    const etag = first.headers.get('etag'); expect(etag).toBeTruthy(); await first.text();
    const second = await fetch(path, { headers: { 'if-none-match': etag! } });
    expect(second.status).toBe(304); expect(await second.text()).toBe('');
    expect(second.headers.get('cache-control')).toContain('private');
    expect((await (await fetch(`${url}/api/catalog`)).json()).items).toHaveLength(4);
    source.items[0]!.title = '原名改动'; await service.refresh();
    expect((await fetch(path, { headers: { 'if-none-match': etag! } })).status).toBe(200);
  });
});
