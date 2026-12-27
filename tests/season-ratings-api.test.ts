import { createServer } from 'node:http';
import { listenTestServer } from './support/listen.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { AnimeService } from '../server/service.js';
import { createApp } from '../server/app.js';
import { rawCatalog, rawCalendar } from './fixtures.js';
let server: Server | undefined, directory: string | undefined, service: AnimeService | undefined;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); } await service?.drain(); service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
describe('按需评分接口', () => {
  it('已有首份排序时允许只确认终态，不影响普通加载进度请求', async () => {
    directory = await mkdtemp(join(tmpdir(), 'season-poll-'));
    const gate = Promise.withResolvers<void>();
    service = await AnimeService.open({ directory, fetcher: async url => {
      if (url.includes('/subjects/')) {
        await gate.promise;
        return Response.json({ id: Number(url.split('/').at(-1)), name: 'sample', rating: { score: 8, total: 10 } });
      }
      return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
    } });
    await service.refresh();
    server = await listenTestServer(createServer(createApp(service, directory)));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('port');
    const url = `http://127.0.0.1:${address.port}/api/catalog/ratings?season=2026-4`;
    const check = () => fetch(url, { headers: { Prefer: 'return=minimal' } });
    try {
      expect((await (await fetch(url)).json()).status).toBe('loading');
      const pending = await check();
      expect(pending.status).toBe(204); expect(await pending.text()).toBe('');
      expect((await (await fetch(url)).json()).status).toBe('loading');
    } finally { gate.resolve(); }
    await service.drain();
    expect(await (await check()).json()).toMatchObject({ status: 'ready', processed: 2 });
  });
  it('筛选结果的评分只读取本季请求项，不污染整季排名，拒绝未知或跨季条目', async () => {
    directory = await mkdtemp(join(tmpdir(), 'season-filtered-'));
    const requested: string[] = [];
    service = await AnimeService.open({ directory, fetcher: async url => {
      if (!url.includes('/subjects/')) return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
      const id = url.split('/').at(-1)!;
      requested.push(id);
      return Response.json({id:Number(id),name:'sample',rating:{score:7,total:123}});
    }});
    await service.refresh();
    server = await listenTestServer(createServer(createApp(service, directory)));
    const address = server.address(); if (!address || typeof address === 'string') throw Error('port');
    const url = 'http://127.0.0.1:' + address.port + '/api/catalog/ratings?season=';
    for (const invalid of ['2025-1&ids=bgm:1', '2026-4&ids=bgm:999', '2026-4&ids=', '2026-4&ids=x']) {
      expect((await fetch(url+invalid)).status).toBe(400);
    }
    const subset = url + '2026-4&ids=bgm:2';
    expect(await (await fetch(subset)).json()).toMatchObject({ total:1, ids:['bgm:2'] });
    await service.drain();
    expect(requested).toEqual(['2']);
    expect(await (await fetch(url+'2026-4')).json()).toMatchObject({ total:2, ids:['bgm:1','bgm:2'] });
    await service.drain();
    expect(await (await fetch(subset)).json()).toMatchObject({ total:1, status:'ready', processed:1 });
  });
  it('普通目录不取整季评分；新接口复用缓存且不获取图片或CV', async () => {
    directory = await mkdtemp(join(tmpdir(), 'season-score-api-')); const requests: string[] = [];
    service = await AnimeService.open({ directory, fetcher: async url => { requests.push(url); return Response.json(url.includes('/subjects/') ? { id: Number(url.split('/').at(-1)), name: 'sample', summary: 'large summary', images: {}, rating: { score: 8, total: 10, rank: 1 } } : url.includes('/calendar') ? rawCalendar : rawCatalog); } });
    const app = createApp(service, directory); server = await listenTestServer(createServer(app));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('port'); const origin = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${origin}/api/catalog/ratings?season=2026-4`)).status).toBe(503);
    await service.refresh(); await fetch(`${origin}/api/catalog/season?season=2026-4`); expect(requests.filter(url => url.includes('/subjects/'))).toHaveLength(0);
    expect((await fetch(`${origin}/api/catalog/ratings?season=bad`)).status).toBe(400);
    const first = await fetch(`${origin}/api/catalog/ratings?season=2026-4`); expect(first.headers.get('cache-control')).toBe('no-store'); await first.json();
    await service.drain(); const data = await (await fetch(`${origin}/api/catalog/ratings?season=2026-4`)).json();
    expect(data.status).toBe('ready'); expect(data.total).toBe(2); expect(data.entries[0].rating.score).toBe(8); expect(data.entries[0].summary).toMatchObject({ score: 8, count: 1 }); expect(data.entries[0]).not.toHaveProperty('image');
    expect(requests.filter(url => url.includes('/subjects/'))).toHaveLength(2); expect(requests.some(url => /persons|characters|lain\.bgm/.test(url))).toBe(false);
    const empty = await (await fetch(`${origin}/api/catalog/ratings?season=2025-1`)).json(); expect(empty).toMatchObject({ status: 'ready', total: 0, entries: [] });
  });
});
