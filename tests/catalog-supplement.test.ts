import { afterEach, describe, expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { eligibleTitle, readAdditions, reconcile, supplementCatalog, type Candidate, type Subject } from '../server/catalog-supplement.js';
import { AnimeService } from '../server/service.js';
import { normalizeCatalog } from '../server/normalize.js';
import { catalogRevision } from '../server/catalog-view.js';
import { searchCatalog } from '../server/catalog-search.js';
import { rawCalendar, rawCatalog } from './fixtures.js';

const site = 'https://example.com/new/';
const work: Candidate = { id: 31, title: '空の旅 第2期', mal: 21, type: 'tv', season: '2027-1', date: '', episodes: 13, site };
const subject: Subject = { bangumiId: 11, title: '空の旅 第２期', titleCn: '天空之旅 第二季', begin: '2027-01-08', type: 'tv', episodes: 12, officialSite: site, sourceUrl: 'https://bgm.tv/subject/11' };
const base = normalizeCatalog(rawCatalog);
const directories: string[] = [], services: AnimeService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) { await s.drain(); s.close(); }
  for (const d of directories.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('季度补充目录', () => {
  it('相同名称的剧场版与电视版能并存，新增条目不借用本篇或另一卷的评分 ID', () => {
    const original = { ...base.items[0]!, externalIds: { mal: 21, aniList: 11 } };
    const movie = { ...subject, title: original.originalTitle, type: 'movie' as const, episodes: 1, malId: 21 };
    const additions = readAdditions([movie]);
    const disc = { ...original, type: 'ova' as const, id: 'bgm:72', bangumiId: 72, externalIds: { aniList: 11, mal: 73 } };
    const catalog = supplementCatalog({ items: [original, disc, { ...disc, id: 'bgm:73', bangumiId: 73 }], warnings: [] }, additions);
    expect(catalog.items.map(item => item.id)).toEqual(['bgm:1', 'bgm:72', 'bgm:73', 'bgm:11']);
    expect(catalog.items.map(item => item.externalIds)).toEqual([original.externalIds, undefined, undefined, undefined]);
    expect(disc.externalIds).toEqual({ aniList: 11, mal: 73 });
  });

  it('仅两来源的明确日期和媒介一致才新增单篇，标题相同不吞掉另一种形式', () => {
    const movie = { ...subject, type: 'movie' as const, episodes: 1 };
    const candidate = { ...work, type: movie.type, date: movie.begin, episodes: 1 };
    expect(reconcile([{ ...base.items[0]!, originalTitle: movie.title }], [candidate], [movie]).additions).toHaveLength(1);
    expect(reconcile([], [{ ...candidate, date: '' }], [movie]).additions).toHaveLength(0);
    expect(reconcile([], [candidate], [{ ...movie, type: 'ova' }]).additions).toHaveLength(0);
  });
  it('核实的独立条目具有稳定的 ID，不会从日期推断周播或从分集记录推断总集数', async () => {
    const data = readAdditions(JSON.parse(await readFile(new URL('../data/catalog-additions.json', import.meta.url), 'utf8')));
    const catalog = supplementCatalog(base, data);
    expect(catalog.items.length).toBe(base.items.length + data.length);
    expect(catalog.items.find(i => i.id === 'bgm:514926')).toMatchObject({ season: '2027-1', begin: '2027-01-14', externalIds: { mal: 59928 } });
    expect(catalog.items.find(i => i.id === 'bgm:738374')).toMatchObject({ season: '2027-1', begin: '' });
    expect(supplementCatalog(catalog, data).items).toEqual(catalog.items);
    expect(catalog.items.slice(2).every(a => !a.rule.anchor && !a.broadcastRule.anchor && !a.networkAiring && a.reviewedEpisodes === undefined)).toBe(true);
    expect(searchCatalog(catalog.items, 'THE ONE PIECE', 1).items[0].id).toBe('bgm:470667');
  });
  it('新旧目录同时存在同一个 ID、同标题或同 MAL 时不生成第二条，保留原有平台与旧收藏 ID', () => {
    const original = { ...base.items[0], id: 'bd:existing', bangumiId: null, externalIds: { mal: 21 } };
    const merged = supplementCatalog({ ...base, items: [original, base.items[1]] }, [
      { ...subject, bangumiId: 2 }, { ...subject, bangumiId: 9, title: original.originalTitle }, { ...subject, malId: 21 },
    ]);
    expect(merged.items).toEqual([original, base.items[1]]);
  });
  it('拒绝无效日期、重复 ID、不安全链接和站点伪匹配', () => {
    for (const items of [[subject,subject],[{...subject,begin:'2027-02-29'}],[{...subject,officialSite:'javascript:alert(1)'}]]) {
      expect(() => readAdditions(items)).toThrow();
    }
    expect(reconcile([], [work], [{ ...subject, officialSite: site+'other' }]).additions).toEqual([]);
  });
  it('需要独立证据，分篇和同名冲突进入核对记录', () => {
    const match = reconcile([], [work], [subject]);
    expect(match.additions).toMatchObject([{bangumiId:11,malId:21}]);
    expect(match.additions[0]).not.toHaveProperty('episodes');
    expect(match.review.map(r=>r.issue)).toContain('episodes');
    for (const other of [{...work,id:32,title:'空の旅 下篇'}, {...work,id:33,mal:25}]) {
      expect(reconcile([], [work,other], [subject]).additions).toEqual([]);
    }
    for (const other of [{...work,season:'2026-4'}, {...work,date:'2027-02-01'}, {...work,site:null}, {...work,type:'web' as const}]) {
      expect(reconcile([], [other], [subject]).additions).toEqual([]);
    }
    expect(reconcile([], [work], [subject,{...subject,bangumiId:42}]).additions).toEqual([]);
    expect(reconcile([], [work], [{...subject,episodes:1}]).additions).toEqual([]);
  });
  it('先校正 MAL 关联再去重，基础目录追上后保留平台和已确认的 MAL', () => {
    const old = {...base.items[0], externalIds:{mal:21}};
    const fixed = supplementCatalog({items:[old],warnings:[]},[{...subject,malId:21}],
      new Map([[old.id,{animeId:old.id,exclude:{mal:21}}]]));
    expect(fixed.items.map(a=>a.externalIds?.mal)).toEqual([undefined,21]);
    const primary = {...old,originalTitle:subject.title,id:'bgm:11',bangumiId:11,externalIds:undefined};
    const merged = supplementCatalog({items:[primary],warnings:[]},[{...subject,malId:21}]);
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0].platforms).toEqual(primary.platforms);
    expect(merged.items[0].externalIds?.mal).toBe(21);
  });
  it('广告、MV、宣传片和重播不自动加入，允许短篇和日配版', () => {
    for (const name of ['作品 TVCM','作品 第2弾PV','短編アニメ MV','タイトル トレーラー','総集編','傑作選','新作プロモーション映像']) {
      expect(eligibleTitle(name),name).toBe(false);
    }
    expect(eligibleTitle('森のミニアニメ')).toBe(true);
    expect(eligibleTitle('月の旅 日本語吹替版')).toBe(true);
  });
});

async function setup(monthPage?: (url: URL, data: unknown[]) => Response | undefined) {
  const directory = await mkdtemp(join(tmpdir(), 'anime-supplement-'));
  directories.push(directory);
  let clock = Date.parse('2026-12-21T00:00:00Z');
  const calls: URL[] = [];
  let broken = '', invalidHeaders = false;
  const fetcher = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push(u);
    const auth = new Headers(init?.headers).has('authorization');
    const isAnnict = u.hostname === 'api.annict.com';
    if (auth !== isAnnict || isAnnict && (init?.redirect !== 'error' || u.searchParams.has('access_token'))) invalidHeaders = true;
    if (isAnnict) {
      const season = u.searchParams.get('filter_season');
      if (broken === '401') return new Response(null,{status:401});
      const next = season === '2027-winter';
      const row = { id:next ? work.id : 1, title:next ? work.title : 'テストの旅', media:'tv', season_name:season,
        mal_anime_id:next?'21':null, episodes_count:13, official_site_url:site, released_on:'' };
      if (broken==='pages' && next) return Response.json({total_count:51,works:[row],next_page:null});
      return Response.json({total_count:1,works:[row],next_page:null});
    }
    if (u.pathname==='/v0/subjects') {
      const jan = u.searchParams.get('month') === '1';
      if (jan && broken === 'month') return new Response(null,{status:500});
      if (u.searchParams.get('month')==='2' && broken==='feb') return new Response(null,{status:500});
      const data = jan ? [{id:11,name:subject.title,name_cn:subject.titleCn,type:2,platform:'TV',
        images: {common:'https://lain.bgm.tv/monthly.png'}, rating: {score:7.9,total:99},
        date:broken==='rescheduled'?'2027-01-15':subject.begin,eps:12,infobox:[{key:'官方网站',value:site}],
        summary:broken==='recap'?'特別編集版を放送！':''}] : [];
      return monthPage?.(u, data) ?? Response.json({total:data.length,limit:50,offset:0,data});
    }
    if (u.hostname==='lain.bgm.tv') return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX6sAAAAASUVORK5CYII=', 'base64'), {headers:{'content-type':'image/png'}});
    if (u.pathname==='/v0/subjects/11') return Response.json({id:11,name:subject.title,eps:12});
    return Response.json(u.pathname==='/calendar' ? rawCalendar : rawCatalog);
  };
  async function open(enable = true) {
    const options = {directory, overridesPath:join(directory,'overrides.json'), fetcher,
      now:()=>new Date(clock), annictAccess:enable ? crypto.randomUUID() : undefined};
    const service = await AnimeService.open(options);
    services.push(service);
    return service;
  }
  return { open, calls, directory, errors:()=>invalidHeaders, fail:(mode:string)=>{broken=mode;}, advance:(hours:number)=>{clock+=hours*3600000;} };
}

describe('后台核对与保留', () => {
  it('Bangumi 12 月标称 42 条只返回 41 条时，从实际偏移量补齐并缓存', async () => {
    const offsets: number[] = [];
    const ctx = await setup(url => {
      if (url.searchParams.get('month') !== '12') return;
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      // Excluded entries still occupy positions in the upstream result.
      const data = Array.from({ length: offset === 0 ? 41 : 1 }, (_, i) => ({ id: 100 + offset + i, type: 2, platform: 'OVA' }));
      return Response.json({ total: 42, offset, limit: 50, data });
    });
    const service = await ctx.open();
    await service.refresh(); await service.drain();
    expect(offsets).toEqual([0, 41]);
    expect(service.status().warnings.join()).not.toContain('补充资料暂未更新');
    ctx.advance(1);
    expect(service.needsRefresh()).toBe(false);
  });

  it.each([
    { total: 101, offsets: [0, 50, 100] },
    { total: 102, offsets: [0, 50, 99] },
    { total: 50, offsets: [0] },
  ])('Bangumi 按实际位置读到最后一条匹配作品，分页 $offsets', async ({ total, offsets }) => {
    const seen: number[] = [];
    const ctx = await setup((url, [match]) => {
      if (url.searchParams.get('month') !== '1') return;
      const offset = Number(url.searchParams.get('offset'));
      seen.push(offset);
      const limit = Number(url.searchParams.get('limit'));
      const count = total === 102 && offset === 50 ? 49 : Math.min(limit, total - offset);
      const data = Array.from({ length: count }, (_, i) => offset + i === total - 1 ? match : { id: offset + i + 100, type: 2 });
      return Response.json({ total, offset, limit, data });
    });
    const service = await ctx.open();
    await service.refresh(); await service.drain();
    expect(seen).toEqual(offsets);
    expect(service.item('bgm:11')?.title).toBe(subject.titleCn);
  });

  it.each(['重复 ID', '总数变化', '错位', '再次缺条', '返回过多', '空页'])('Bangumi 补取遇到%s时拒绝整月，保留旧作品', async problem => {
    let broken = false;
    const seen: number[] = [];
    const ctx = await setup((url, [match]) => {
      if (!broken || url.searchParams.get('month') !== '1') return;
      const offset = Number(url.searchParams.get('offset'));
      seen.push(offset);
      if (!offset) return Response.json({ total: 3, offset, limit: 50, data: [match] });
      const data = [{ id: problem === '重复 ID' ? 11 : 12, type: 2 }, { id: 13, type: 2 }];
      if (problem === '再次缺条') data.pop();
      if (problem === '返回过多') data.push({ id: 14, type: 2 });
      return Response.json({ total: problem === '总数变化' ? 4 : 3, offset: problem === '错位' ? 0 : offset,
        limit: 50, data: problem === '空页' ? [] : data });
    });
    const service = await ctx.open();
    await service.refresh(); await service.drain();
    broken = true;
    ctx.advance(25);
    await service.refresh('stale'); await service.drain();
    expect(seen).toEqual([0, 1]);
    expect(service.status().warnings.join()).toContain('补充资料暂未更新');
    expect(service.item('bgm:11')?.title).toBe(subject.titleCn);
    expect(service.needsRefresh()).toBe(false);
  });

  it('按月取得的 Bangumi 海报和评分在重启后可复用，不公开图源字段或再取详情', async () => {
    const ctx = await setup(), s = await ctx.open();
    await s.refresh();
    await s.drain();
    const restored = await ctx.open(false);
    ctx.calls.length = 0;
    const [poster, ratings] = await Promise.all([restored.posters.get('bgm:11', 'card'), restored.ratings('bgm:11', true)]);
    expect(poster.contentType).toBe('image/png');
    expect(ratings?.sources[0]).toMatchObject({score:7.9, votes:99});
    expect(ctx.calls.some(u => u.href === 'https://lain.bgm.tv/monthly.png')).toBe(true);
    expect(ctx.calls.some(u => u.pathname === '/v0/subjects/11')).toBe(false);
    expect(JSON.stringify(restored.catalog())).not.toContain('monthly.png');
  });
  it('跨年取两季，同一轮复用，增量更新搜索和详情，不向客户端暴露原始条目',async()=>{
    const ctx=await setup(), s=await ctx.open();
    await Promise.all([s.refresh(),s.refresh()]);
    const before=catalogRevision(s.catalog()!);
    await s.drain();
    expect(catalogRevision(s.catalog()!)).not.toBe(before);
    expect(ctx.calls.filter(x=>x.hostname==='api.annict.com').map(u=>u.searchParams.get('filter_season'))).toEqual(['2026-autumn','2027-winter']);
    expect(ctx.errors()).toBe(false);
    expect(searchCatalog(s.catalog()!.items,'天空之旅',1).total).toBe(1);
    expect(JSON.stringify(s.catalog())).not.toMatch(/episodes_count|annict|mal_anime_id/i);
    expect(await s.detail('bgm:11',true)).toMatchObject({episodes:12,externalIds:{mal:21},begin:subject.begin});
    ctx.calls.length=0;
    await s.refresh();await s.drain();
    expect(ctx.calls.every(u=>u.hostname!=='api.annict.com' && u.pathname!=='/v0/subjects')).toBe(true);
    expect((await ctx.open(false)).item('bgm:11')?.title).toBe(subject.titleCn);
  });
  it('分页截断、鉴权失效或暂时下线都保留已保存的作品，小时内不反复触发',async()=>{
    const ctx=await setup(),s=await ctx.open();
    await s.refresh();await s.drain();
    for(const failure of ['pages','401']){
      ctx.advance(25);ctx.fail(failure);
      await s.refresh('stale');await s.drain();
      expect(s.item('bgm:11')?.id).toBe('bgm:11');
      expect(s.status().warnings.join()).toContain('补充资料暂未更新');
      expect(s.needsRefresh()).toBe(false);
    }
    expect((await ctx.open()).item('bgm:11')?.id).toBe('bgm:11');
  });
  it('仅重试失败月份，不再获取成功的分页',async()=>{
    const ctx=await setup(),s=await ctx.open();
    ctx.fail('month');await s.refresh();await s.drain();
    expect(s.item('bgm:11')).toBeUndefined();
    ctx.advance(1);ctx.fail('');ctx.calls.length=0;
    expect(s.needsRefresh()).toBe(true);
    await s.refresh('stale');await s.drain();
    expect(ctx.calls.map(u=>u.searchParams.get('month'))).toEqual(['1']);
    expect(s.item('bgm:11')).toBeDefined();
  });
  it('缺月时暂缓收录，标题未标注的剪辑版也不能进入目录，改期需重新核对', async () =>{
    const ctx=await setup(),s=await ctx.open();
    ctx.fail('feb');await s.refresh();await s.drain();
    expect(s.item('bgm:11')).toBeUndefined();
    ctx.advance(25);ctx.fail('recap');await s.refresh();await s.drain();
    expect(s.item('bgm:11')).toBeUndefined();
    ctx.advance(25);ctx.fail('');await s.refresh();await s.drain();
    expect(s.item('bgm:11')?.begin).toBe(subject.begin);
    ctx.advance(25);ctx.fail('rescheduled');await s.refresh();await s.drain();
    expect(s.item('bgm:11')?.begin).toBe('2027-01-15');
    expect(s.catalog()?.items.filter(x=>x.id==='bgm:11')).toHaveLength(1);
  });
  it('无凭据时不请求补充来源，已有人工补充和修正仍有效',async()=>{
    const ctx=await setup();
    await writeFile(join(ctx.directory,'catalog-additions.json'),JSON.stringify([{...subject,begin:'',season:'2027-1'}]));
    await writeFile(join(ctx.directory,'catalog-facts.json'),JSON.stringify({version:1,facts:[{animeId:'bgm:11',adaptation:null,episodes:8,episodesSource:site,sourceUrl:site}]}));
    const s=await ctx.open(false);
    await s.refresh();await s.drain();
    expect(ctx.calls).toHaveLength(2);
    expect(await s.detail('bgm:11',true)).toMatchObject({episodes:8,season:'2027-1',begin:''});
  });
  it('缓存无法落盘时不发布本次临时条目，继续使用原目录', async () => {
    const ctx = await setup(), service = await ctx.open();
    await mkdir(join(ctx.directory, 'catalog-supplement.json'));
    await service.refresh();
    await service.drain();
    expect(service.catalog()?.items.map(a => a.id)).toEqual(['bgm:1', 'bgm:2']);
    expect(service.status().warnings.join()).toContain('补充目录缓存未保存');
  });
  it('当前补充缓存损坏后离线启动恢复上一版', async () => {
    const ctx = await setup(), service = await ctx.open();
    await service.refresh();
    await service.drain();
    ctx.advance(25);
    await service.refresh('stale');
    await service.drain();
    await writeFile(join(ctx.directory, 'catalog-supplement.json'), '{');
    const restarted = await ctx.open(false);
    expect(restarted.item('bgm:11')?.title).toBe(subject.titleCn);
    expect(restarted.status().warnings.join()).not.toContain('上一有效备份');

    // A first import still recovers a damaged source from its previous snapshot.
    const fresh = await setup();
    fresh.advance(25);
    for (const file of ['catalog.json', 'calendar.json', 'catalog-supplement.json', 'catalog-supplement.json.previous']) {
      await copyFile(join(ctx.directory, file), join(fresh.directory, file));
    }
    const restored = await fresh.open(false);
    expect(restored.item('bgm:11')?.title).toBe(subject.titleCn);
    expect(restored.status().warnings.join()).toContain('上一有效备份');
    expect(fresh.calls).toHaveLength(0);
  });
});
