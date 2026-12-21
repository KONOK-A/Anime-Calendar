import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AnimeService } from '../server/service.js';
import { bangumiPreview } from '../server/bangumi-preview.js';
import { rawCatalog } from './fixtures.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX6sAAAAASUVORK5CYII=', 'base64');
const calendar = [{ items: [{
  id: 1, type: 2, images: { common: 'http://lain.bgm.tv/first.png', small: 'http://lain.bgm.tv/thumb.png' },
  rating: { score: 7, total: 100 },
}] }];
const services: AnimeService[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function prepare() {
  const directory = await mkdtemp(join(tmpdir(), 'anime-preview-'));
  dirs.push(directory);
  const calls: string[] = [];
  let at = Date.parse('2026-10-21T00:00:00Z');
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  async function open() {
    const service = new AnimeService({ directory, now:()=>new Date(at), fetcher:async url => {
      if (url.includes('raw.githubusercontent.com')) return Response.json(rawCatalog);
      if (url.endsWith('/calendar')) return Response.json(calendar);
      calls.push(url);
      if (url.startsWith('https://lain.bgm.tv/')) return new Response(png, {headers:{'content-type':'image/png'}});
      if (url.endsWith('/subjects/1')) {
        await gate;
        return Response.json({id:1,name:'旅',summary:'正式简介',images:{common:'https://lain.bgm.tv/changed.png'},rating:{score:8,total:150}});
      }
      return new Response('',{status:404});
    } });
    services.push(service);
    await service.initialize();
    return service;
  }
  const service = await open();
  await service.refresh();
  return {service, calls, open, finish, advance:(hours:number)=>{at+=hours*3_600_000;}};
}
describe('Bangumi 名单复用', () => {
  it('仅升级可信图片地址，不允许任意主机、端口、协议和无效评分', () => {
    for (const value of ['http://lain.bgm.tv.bad.example/test','https://example.com/','https://lain.bgm.tv:8443/pic','file:///images/test.jpg']) {
      expect(bangumiPreview({images:{common:value},rating:{score:10,total:0}})).toBeUndefined();
    }
    expect(bangumiPreview(calendar[0].items[0])?.images.thumb).toBe('https://lain.bgm.tv/thumb.png');
  });
  it('冷启动只向图片源取图，评分和海报不依赖完整详情，重启后仍然命中',async()=>{
    const {service,calls,open,finish} = await prepare();
    try {
      const [poster,ratings]=await Promise.all([service.posters.get('bgm:1','card'),service.ratings('bgm:1',true)]);
      expect(poster.bytes).toEqual(png);
      expect(ratings?.sources[0]).toMatchObject({score:7,votes:100});
      expect(calls).toEqual(['https://lain.bgm.tv/first.png']);
      const restored=await open();
      expect((await restored.posters.get('bgm:1','card')).cache).toBe('hit');
      expect(calls).toHaveLength(1);
      await expect(restored.posters.get('bgm:99999','card')).rejects.toMatchObject({statusCode:404});
    } finally { finish(); }
  });
  it('慢详情先显示已有资料，显式确认复用同一请求，更新后使用新图和新分数',async()=>{
    const {service,advance,calls,finish}=await prepare();
    advance(1);
    try {
      const first=await service.detailForView('bgm:1',false);
      expect(first).toMatchObject({image:'https://lain.bgm.tv/first.png',rating:{score:7},revalidating:true});
      const confirmation=service.detailForView('bgm:1',true);
      finish();
      expect(await confirmation).toMatchObject({summary:'正式简介',rating:{score:8}});
      expect((await service.ratings('bgm:1',true))?.sources[0].score).toBe(8);
      await service.posters.get('bgm:1','card');
      expect(calls).toEqual(['https://api.bgm.tv/v0/subjects/1','https://lain.bgm.tv/changed.png']);
    } finally {finish();}
  });
  it('过期放送名单不会阻止重新获取评分',async()=>{
    const {service,advance,calls,finish}=await prepare();
    advance(25);
    finish();
    expect((await service.ratings('bgm:1',true))?.sources[0].score).toBe(8);
    expect(calls).toEqual(['https://api.bgm.tv/v0/subjects/1']);
  });
});
