import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { metadata } from '../server/metadata.js';
import { writeResource } from '../server/sqlite/detail-cache.js';
import { createApp } from '../server/app.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { publishArchive } from '../server/archive-builder.js';
import { listenTestServer } from './support/listen.js';
import { closeTestServices, openTestService } from './support/test-service.js';
import { rawCalendar, rawCatalog } from './fixtures.js';
import { discoveryFixture } from './support/discovery.mjs';

let server: Server, directory: string;
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  await closeTestServices();
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function boot(data = discoveryFixture(), paged = false, lateNight = false, releases = false) {
  directory = await mkdtemp(join(tmpdir(), 'discovery-query-'));
  let now = Date.parse("2026-10-29T04:00:00Z");
  const catalog = structuredClone(rawCatalog);
  if (releases) {
    for (const [id, type, episodes] of [[11,'movie',3], [12,'ova',1], [13,'ova',null]] as const) {
      data.rows.push({ ...data.rows[0], type, id, include:true, date:'2026-10-01', name:'星旅番外' + id, episodes,
        ...(id === 12 && { edition:'oad' }) });
      data.discovery.staff.push([id,12,67]);
      data.discovery.cast.push([id,100,200,1,0]);
    }
    await writeFile(join(directory, 'catalog-facts.json'), JSON.stringify({ version: 1, facts: [
      { animeId:'bgm:1', sourceUrl:'https://example.org/sp', edition:'special', episodes:2, episodesSource:'https://example.org/sp' },
    ] }));
  }
  if (lateNight) {
    const platform = catalog.items[0].sites.find(site => site.site === 'bilibili')!;
    platform.begin = '2026-10-29T15:30:00Z';
    platform.broadcast = 'R/2026-10-29T15:30:00Z/P7D';
  }
  catalog.items.push({ ...structuredClone(catalog.items[1]), title: '蓝工房', begin: '2025-07-01T00:00:00Z',
    sites: [{ site: 'bangumi', id: '3' }] });
  if (paged) {
    for (let i = 0; i < 25; i++) {
      const id = 100 + i;
      catalog.items.push({ ...structuredClone(catalog.items[0]), title: '系列样本' + i, titleTranslate: {},
        begin: (1990 + i) + '-07-02T00:00:00Z', end: (1990 + i) + '-09-02T00:00:00Z', broadcast: '', sites: [{ site: 'bangumi', id: String(id) }] });
      data.rows.push({ ...data.rows[0], id, name: '系列样本' + i, date: (1990 + i) + '-07-02', end: (1990 + i) + '-09-02',
        tags: i ? ['原创'] : ['漫画改'], episodes: i ? 24 : 12, rating: { score: i ? 7.1 : 8.2, total: 200, rank: null } });
    }
    await writeFile(join(directory, 'rating-links.json'), JSON.stringify({version: 1, links: [
      {animeId:'bgm:1',sourceUrl:'https://filmarks.com/animes/99/22',filmarks:{seriesId:99,seasonId:22},
        aniList:{id:881,sourceUrl:'https://anilist.co/anime/881'}, mal:{id:882,sourceUrl:'https://myanimelist.net/anime/882'}},
    ]}));
    await writeFile(join(directory, 'catalog-facts.json'), JSON.stringify({version: 1, facts: [
      {animeId: 'bgm:101', sourceUrl: 'https://example.com/', episodesSource: 'https://example.com/', episodes: null, adaptation: null},
      {animeId: 'bgm:102', sourceUrl: 'https://example.com/', episodesSource: 'https://example.com/', episodes: 52, adaptation: '小说改'},
    ]}));
  }
  if (data) await publishArchive(directory, data);
  let calls = 0;
  const service = await openTestService({ directory, overridesPath: join(directory, 'overrides.json'), now: () => new Date(now),
    fetcher: async url => {
      calls++;
      if (url.endsWith('/subjects/1/characters')) return Response.json([
        {id:100, name:'原名0', relation:'主角', actors:[{id:200, name:'声优零'}]},
      ]);
      return Response.json(url.endsWith('/calendar') ? rawCalendar : catalog);
    } });
  await service.refresh();
  const start = calls;
  server = await listenTestServer(createServer(createApp(service, directory)));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('Missing test server port');
  const fetchPath = (path: string) => fetch('http://127.0.0.1:' + addr.port + '/api/catalog/' + path);
  const query = async (args: string) => {
    const res = await fetchPath('search?discover=1&' + args);
    expect(res.status).toBe(200);
    return res.json();
  };
  return { service, query, fetchPath, advance: (days: number) => { now += days * 86400000; }, calls: () => calls - start };
}

it('按形式过滤先于分页，片名补匹配、关联和隐藏收藏一致，电影不计入集数或待定', async () => {
  const { query, fetchPath, calls } = await boot(discoveryFixture(), false, false, true);
  expect(await query('type=movie&studios=12')).toMatchObject({ total:1, items:[{ id:'bgm:11', type:'movie' }] });
  expect(await query('type=ova&actors=200&idsOnly=1')).toMatchObject({ ids:['bgm:12','bgm:13'] });
  expect(await query('type=ova&pick=bgm:11&pick=bgm:12')).toMatchObject({ total:2, items:[{id:'bgm:12',edition:'oad',releaseEpisodes:1}] });
  expect(await query('type=special&includeTags=校园')).toMatchObject({ total:1, items:[{id:'bgm:1',type:'tv',edition:'special',releaseEpisodes:2}] });
  expect((await (await fetchPath('search?q=星旅 OAD')).json()).items[0]).toMatchObject({id:'bgm:12',releaseEpisodes:1});
  expect(await query('type=tv')).toMatchObject({ total:0 });
  expect(await query('type=movie&episodes=short')).toMatchObject({total:0});
  expect((await query('type=movie&episodes=short')).missingEpisodes).toBeUndefined();
  expect((await query('type=movie&airing=unknown')).total).toBe(0);
  expect(await query('type=ova&episodes=short')).toMatchObject({total:1,missingEpisodes:1,items:[{id:'bgm:12'}]});
  for (const [q, id] of [['星旅 OAD', 'bgm:12'], ['剧场版星旅', 'bgm:11'], ['星旅 特别篇', 'bgm:1']]) {
    expect((await query('q='+q)).items[0].id).toBe(id);
    expect((await (await fetchPath('search?q='+q)).json()).items[0].id).toBe(id);
  }
  expect(calls()).toBe(0);
});

it('低样本电影保留在排序末尾，不参与最低评分筛选', async () => {
  const data = discoveryFixture();
  data.rows.push({ ...data.rows[0], type:'movie', id:15, include:true, date:'1990-04-01', name:'旧城电影',
    rating:{score:10, total:1, rank:null} });
  const { query, calls } = await boot(data);
  expect((await query('type=movie&sort=rating')).items).toMatchObject([{id:'bgm:15',score:null,insufficient:true}]);
  expect(await query('type=movie&minScore=1')).toMatchObject({total:0,missingScore:1});
  expect(calls()).toBe(0);
});

it('仅有盘片发行日的多集 OVA 不属于播出待定，集数查询仍可用', async () => {
  const data = discoveryFixture();
  data.rows.push({ ...data.rows[0], type:'ova', id:14, include:true, date:'1990-04-01', name:'影碟系列', episodes:3 });
  const { query } = await boot(data);
  expect((await query('type=ova&episodes=short')).items).toMatchObject([{id:'bgm:14'}]);
  expect((await query('type=ova&airing=unknown')).items).toEqual([]);
});

it('最近首播按季度卡片的网络日期和用户时区排序，资料取回和隐藏收藏顺序一致', async () => {
  const { query, fetchPath } = await boot(discoveryFixture(), false, true);
  const params = 'yearFrom=2026&sort=recent';
  const initial = (await query(params)).items.map(x => x.id);
  expect(initial).toEqual(['bgm:2', 'bgm:1']);
  expect(await query(params + '&timezone=Asia/Tokyo&idsOnly=1')).toMatchObject({ ids: ['bgm:1', 'bgm:2'] });
  expect(await query(params + '&timezone=Asia/Shanghai&idsOnly=1')).toMatchObject({ ids: initial });
  expect((await fetchPath('search?discover=1&' + params + '&timezone=local')).status).toBe(400);
});

it('片名和名称分列，按任一制作方联合筛选，保持公开 ID 与旧协议', async () => {
  const { query, fetchPath, calls } = await boot();
  const plain = await (await fetchPath('search?q=蓝工房')).json();
  expect(plain.items.map(x => x.id)).toEqual(['bgm:3']);
  expect(plain.suggestions).toBeUndefined();
  for (const name of ['海の工房', '制作公司丙', '蓝工房', '蓝工']) {
    expect((await query('q=' + name)).suggestions).toMatchObject([{ kind: 'studio', id: 12, label: '制作公司丙' }]);
  }
  expect((await query('studios=12')).items.map(x => x.id).sort()).toEqual(['bgm:1','bgm:2']);
  expect((await query('studios=12&studios=13')).total).toBe(3);
  expect((await query('studios=12&q=星旅')).total).toBe(1);
  for (const invalid of ['', 'studios=hello', 'q=星&q=旅', 'page=0&q=abc', 'q=123&typo=1']) {
    expect((await fetchPath('search?discover=1&' + invalid)).status).toBe(400);
  }
  expect(calls()).toBe(0);
});

it('按同一人及其实际职位筛选，主配角交集和标签排除均在分页前生效', async () => {
  const { query, calls } = await boot();
  const ids = async (params: string) => (await query(params)).items.map(item => item.id).sort();
  const choices = (await query('q=导演甲')).suggestions;
  expect(choices.map(s => s.id).sort()).toEqual([10, 14]);
  expect(new Set(choices.map(s => s.hint)).size).toBe(2);
  expect(await ids('staff=10&position=2')).toEqual(['bgm:1']);
  expect(await ids('staff=10&position=6')).toEqual(['bgm:2']);
  expect((await query('staff=10&position=6')).items[0].reason).toBe('音乐 · 导演甲');
  expect((await query('q=声优零')).suggestions[0]).toMatchObject({ kind: 'actor', id: 200, label: '声优0' });
  expect(await ids('actors=200')).toEqual(['bgm:1', 'bgm:3']);
  expect(await ids('actors=200&actors=201')).toEqual(['bgm:1']);
  expect(await ids('actors=200&actors=201&mainOnly=true')).toEqual([]);
  expect((await query('actors=200&mainOnly=true')).items[0].reason).toBe('声优0 饰 主角甲 · 主角');
  expect(await ids('includeTags=校园&includeTags=推理')).toEqual(['bgm:1']);
  expect(await ids('includeTags=校园&excludeTags=推理')).toEqual(['bgm:2']);
  expect(await ids('includeTags=推理&actors=200&studios=12')).toEqual(['bgm:1']);
  expect((await query('q=推理')).suggestions[0]).toMatchObject({ kind: 'tag', label: '推理' });
  expect(calls()).toBe(0);
});
it('同名且原名相同的声优和主创用参与作品区分，选择后仍按各自的 ID 命中', async () => {
  const data = discoveryFixture();
  data.discovery.people.push([202, '同名乙', '同名乙', []], [203, '同名乙', '同名乙', []]);
  data.discovery.cast.push([1, 100, 202, 1, 0], [2, 100, 203, 1, 0]);
  data.discovery.staff.push([1, 202, 3], [2, 203, 3]);
  const { query, calls } = await boot(data);
  for (const scope of ['kind=actor', 'kind=staff', 'kind=staff&position=3']) {
    const { suggestions } = await query('q=同名乙&' + scope);
    expect(suggestions).toHaveLength(2);
    expect(suggestions.find(item => item.id === 202).hint).toContain('星旅');
    expect(suggestions.find(item => item.id === 203).hint).toContain('帰り道');
  }
  expect(await query('actors=203')).toMatchObject({total: 1, items: [{id: 'bgm:2'}]});
  expect(calls()).toBe(0);
});

it('关联缺失时片名可用，不忽略未能执行的筛选', async () => {
  const { query } = await boot(null);
  expect(await query('q=星旅')).toMatchObject({available: false, total: 1});
  expect(await query('q=星旅&actors=200')).toMatchObject({available: false, total: 0});
});

it('先筛完整作品集，再排序分页。未知值、人工修正和过期资料与作品页一致', async () => {
  const { query, fetchPath, calls, advance } = await boot(discoveryFixture(), true);
  const base = 'q=系列样本&';
  expect((await query(base + 'page=3')).items.map(x => x.id)).toEqual(['bgm:100']);
  expect(await query(base + 'episodes=short&minScore=8.2&yearFrom=1990&yearTo=1990&sort=rating&page=3'))
    .toMatchObject({ page: 1, total: 1, items: [{id: 'bgm:100', score: 8.2, episodes: 12}] });
  expect(await query('yearFrom=1990&yearTo=2014&airing=ended')).toMatchObject({total:25});
  expect(await query('season=1990-3&includeTags=校园')).toMatchObject({ total: 0 });
  expect(await query(base+'episodes=medium')).toMatchObject({ total: 22 });
  expect(await query(base+'episodes=long')).toMatchObject({total:1,items:[{id:'bgm:102'}]});
  expect(await query('adaptation=原创')).toMatchObject({ total: 22 });
  expect(await query('adaptation=小说改')).toMatchObject({total:1,items:[{id:'bgm:102'}]});
  expect(await query(base+'minScore=8.3')).toMatchObject({total:0});
  expect((await query(base+'sort=rating')).items[0].id).toBe('bgm:100');
  expect((await query(base+'sort=recent')).items[0].id).toBe('bgm:124');
  expect((await query(base+'idsOnly=1')).ids).toHaveLength(25);
  expect((await query(base+'pick=bgm:110&pick=bgm:124&pick=bgm:1')).items.map(x=>x.id)).toEqual(['bgm:124','bgm:110']);
  for (const v of ['yearTo=123','yearFrom=2025&yearTo=2010','sort=unknown','minScore=11','minScore=-1','type=trailer','episode=12','episodes=bad','pick=bgm:2&idsOnly=1']) {
    expect((await fetchPath('search?discover=1&'+base+v)).status).toBe(400);
  }
  advance(15);
  expect(await query(base+'minScore=8.2')).toMatchObject({total:0});
  expect(await query(base+'episodes=short')).toMatchObject({ total: 1 });
  expect(calls()).toBe(0);
});

it('只读本地多站分，Filmarks 在硬过期后从评分与门槛立即剔除，季度卡与搜索口径相同', async () => {
  const { query, service, calls, advance } = await boot(discoveryFixture(), true);
  const db = openDatabase(join(directory,databaseName));
  try {
    const seed = db.prepare("INSERT INTO ratings VALUES (?,?,?,100,'ready','2026-10-29T00:00:00.000Z',?)");
    seed.run('filmarks','99/22',5,'filmarks');
    seed.run('anilist','881',70,'anilist');
    seed.run('mal','882',7,'mal-api');
  } finally { db.close(); }
  const card = () => service.catalogRatings([service.item('bgm:1')!]).ratings['bgm:1']?.score;
  expect((await query('q=星旅&minScore=7.7')).items[0]?.score).toBe(7.7);
  expect((await query('q=星旅&minScore=7.8')).total).toBe(0);
  expect(card()).toBe(7.7);
  advance(7);
  expect(card()).toBe(7);
  expect((await query('q=星旅&sort=rating')).items[0].score).toBe(7);
  expect((await query('q=星旅&minScore=8')).total).toBe(0);
  expect(calls()).toBe(0);
});

it('同名角色按 ID 识别，声优和角色同时选择时核对配音组合，系列遇环、分支和断链只返回公开作品', async () => {
  const data = discoveryFixture();
  data.discovery.characters.push([102, '主角甲', '另一位', []], [3, '甲', '甲', ['主角甲']]);
  data.discovery.cast.push([1,3,0,2,0]);
  data.discovery.cast.push([3,102,201,2,0]);
  data.discovery.related.push([3,1,3],[3,1,3],[1,3,2],[1,99,2],[2,100,3]);
  const { service, query } = await boot(data, true);
  const matches = (await query('q=主角甲')).suggestions;
  expect(matches.map(s=>s.id)).toEqual([100,102,3]);
  expect(matches[0].hint).not.toEqual(matches[1].hint);
  expect((await query('character=102')).items.map(x=>x.id)).toEqual(['bgm:3']);
  expect((await query('character=100&actors=201')).items.map(x=>x.id)).toEqual(['bgm:2']);
  expect((await query('character=100&actors=201')).items[0].reason).toContain('声优1 饰 主角甲');
  expect((await query('character=100&actors=200&mainOnly=true')).items.map(x=>x.id)).toEqual(['bgm:1']);
  const series = (await service.credits('bgm:2'))?.series;
  expect(series?.map(x=>x.id)).toEqual(['bgm:100','bgm:3','bgm:1','bgm:2']);
  expect((await service.credits('bgm:101'))?.series).toBeUndefined();
});

it('衍生与番外共用反向本篇标记，保留具体关系，真正冲突时不猜测', async () => {
  const data = discoveryFixture();
  data.discovery.related.push([1,11,11], [11,1,12], [12,1,12], [1,12,6], [1,13,6], [1,13,11]);
  const { service } = await boot(data, false, false, true);
  const main = (await service.credits('bgm:1'))!.series!;
  expect(main.filter(r => r.id === 'bgm:11')).toMatchObject([{type:'movie',relation:'衍生'}]);
  expect(main.find(r => r.id === 'bgm:12')?.relation).toBe('番外');
  expect(main.find(r => r.id === 'bgm:13')?.relation).toBeUndefined();
  const film = (await service.credits('bgm:11'))!.series!;
  expect(film.find(r => r.id === 'bgm:1')?.relation).toBe('本篇');
});

it('正传和直接番外双向可达，不沿番外继续递归，往返不重复', async () => {
  const data = discoveryFixture();
  data.discovery.related.push([1,11,10], [11,1,10], [12,1,12], [12,13,3], [1,99,6]);
  const { service } = await boot(data, false, false, true);
  const main = (await service.credits('bgm:1'))!.series!;
  expect(main.filter(r => r.id === 'bgm:11')).toMatchObject([{type:'movie',relation:'另一版本'}]);
  expect(main.find(r => r.id === 'bgm:12')).toMatchObject({type:'ova',edition:'oad',relation:'番外'});
  expect(main.some(r => r.id === 'bgm:13' || r.id === 'bgm:99')).toBe(false);
  const extra = (await service.credits('bgm:12'))!.series!;
  expect(extra.find(r => r.id === 'bgm:1')).toMatchObject({type:'tv',edition:'special',relation:'本篇'});
  expect(extra.some(r => r.id === 'bgm:2')).toBe(false);
  expect(extra.find(r => r.id === 'bgm:13')?.relation).toBe('续集');
});

it('合法的多标签排除可以超过一页，职位单独查人物时不返回全站作品', async () => {
  const { query } = await boot();
  const tags = '奇幻 恋爱 穿越 悬疑 推理 职场 战斗 冒险 音乐 日常 运动 青春 搞笑'.split(' ');
  expect(await query(tags.map(t=>'excludeTags='+t).join('&'))).toMatchObject({total:0});
  const data = await query('kind=staff&position=2');
  expect(data.items).toEqual([]);
  expect(data.suggestions.map(item=>item.id).sort()).toEqual([10,14]);
});

it('隐藏的作品不能作为系列中间节点或姓名候选来源', async () => {
  const { query, service } = await boot();
  const db = openDatabase(join(directory, databaseName));
  try {
    db.prepare("UPDATE anime SET listed=0 WHERE id=(SELECT anime_id FROM public_ids WHERE public_id='bgm:2')").run();
    expect((await service.credits('bgm:1'))?.series).toBeUndefined();
    db.prepare("UPDATE anime SET listed=0 WHERE id=(SELECT anime_id FROM public_ids WHERE public_id='bgm:1')").run();
    expect((await query('q=海の工房')).suggestions).toEqual([]);
  } finally { db.close(); }
});

it('详情已有其他标签但没有可信原作类型时，打开前后筛选与季度卡保持一致', async () => {
  const { service, query } = await boot(discoveryFixture(), true);
  const db = openDatabase(join(directory, databaseName));
  try {
    writeResource(db, 'detail-100', metadata({ id: 100, name: '测试', tags: [{name: '校园'}] }, 100), '2026-10-29T00:00:00.000Z');
  } finally { db.close(); }
  const condition = 'adaptation=漫改&yearFrom=1990&yearTo=1990';
  expect(await query(condition)).toMatchObject({total: 0});
  expect(service.withAdaptations([service.item('bgm:100')!])[0].adaptation).toBeFalsy();
  expect((await service.detail('bgm:100'))?.adaptation).toBeNull();
  expect(await query(condition)).toMatchObject({total: 0});
});

it('评分边界按卡片来源顺序汇总，直接筛分与季度读取一致', async () => {
  const { service, query, calls } = await boot(discoveryFixture(), true);
  const db = openDatabase(join(directory, databaseName));
  try {
    const seed = db.prepare("INSERT INTO ratings VALUES (?,?,?,100,'ready','2026-10-29T00:00:00.000Z',?)");
    seed.run('anilist', '881', 67, 'anilist');
    seed.run('filmarks', '99/22', 3.3, 'filmarks');
    seed.run('mal', '882', 6.4, 'mal-api');
    writeResource(db, 'detail-1', metadata({ id: 1, name: '测试', rating: {score: 6.5, total: 150} }, 1), '2026-10-29T00:00:00.000Z');
  } finally { db.close(); }
  const hit = await query('q=星旅&minScore=6.6');
  expect(service.catalogRatings([service.item('bgm:1')!]).ratings['bgm:1']?.score).toBe(6.6);
  expect(hit.items[0]?.score).toBe(6.6);
  expect(calls()).toBe(0);
});

it('命中本地角色资料时，演职员响应可直接显示中文名与原名', async () => {
  const { service } = await boot();
  const credits = await service.credits('bgm:1');
  expect(credits?.cast.find(c => c.id === 100)).toMatchObject({name:'主角甲', originalName:'原名0',linked:true});
});

it('片名撞到角色前缀或公司别名片段时，仍可以找到相关身份', async () => {
  const data = discoveryFixture();
  data.discovery.characters.push([102, '蓝工坊的猫', 'ねこ', []]);
  data.discovery.cast.push([2, 102, 200, 2, 0]);
  const { query } = await boot(data);
  const prefix = await query('q=蓝工');
  expect(prefix.items.map(i => i.id)).toEqual(['bgm:3']);
  expect(prefix.suggestions).toContainEqual(expect.objectContaining({ kind: 'character', id: 102 }));
  const more = await query('q=工房&more=1');
  expect(more.items.map(i => i.id)).toEqual(['bgm:3']);
  expect(more.suggestions).toContainEqual(expect.objectContaining({ kind: 'studio', id:12 }));
  expect((await query('q=工房&kind=studio&more=1')).suggestions[0].id).toBe(12);
});

it('全站与季度共用同一公司原名、别名和题材同义词',async () => {
  const {query,fetchPath}=await boot();
  for (const [alias,tag] of [['体育','运动'],['治愈系','治愈'],['推理系','推理']]) {
    expect((await query('q='+alias)).suggestions).toContainEqual(expect.objectContaining({kind:'tag', id:tag, label:tag}));
  }
  const season = await (await fetchPath('discovery?season=2026-4')).json();
  expect(season.studios.find(item=>item.id===12)).toMatchObject({label:'制作公司丙', aliases:expect.arrayContaining(['海の工房','蓝工房'])});
  expect((await query('q=海の工房')).suggestions).toContainEqual(expect.objectContaining({kind:'studio',id:12}));
});

it('命中说明按作品列出共同出演的声优及其角色，并指明命中的制作方', async () => {
  const {query}=await boot();
  const both=await query('actors=200&actors=201');
  expect(both.total).toBe(1);
  expect(both.items[0].reason).toContain('声优0 饰 主角甲');
  expect(both.items[0].reason).toContain('声优1 饰 配角1');
  expect(both.items[0].reason.match(/声优0/g)).toHaveLength(1);
  const studios=await query('studios=12&studios=13');
  expect(studios.items.find(i=>i.id==='bgm:1').reason).toBe('动画制作 · 制作公司丙');
  expect(studios.items.find(i=>i.id==='bgm:2').reason).toBe('动画制作 · 制作公司丙、星星社');
});

it('统计其他条件仍匹配但因缺少评分或集数而未列出的作品，不把低分当作缺分', async () => {
  const {query, calls}=await boot(discoveryFixture(), true);
  expect((await query('q=星旅&minScore=7')).missingScore).toBe(1);
  expect((await query('q=系列样本&minScore=9')).missingScore).toBeUndefined();
  expect(await query('q=系列样本&episodes=short')).toMatchObject({ missingEpisodes: 1, total: 1 });
  expect((await query('q=系列样本&episodes=short&minScore=8')).missingEpisodes).toBeUndefined();
  expect((await query('q=系列样本&episodes=short&idsOnly=1')).missingEpisodes).toBe(1);
  expect((await query('q=星旅')).missingScore).toBeUndefined();
  expect(calls()).toBe(0);
});

it('有片名时只为额外的相关名称开放更多匹配，别名命中同一人不重复计算', async () => {
  const data = discoveryFixture();
  data.discovery.people[0][3].push('新蓝工房');
  const { query, calls } = await boot(data);
  expect(await query('q=星旅')).toMatchObject({ titleTotal: 1, total: 1, suggestions: [], hasMore: false });
  expect(await query('q=蓝工房')).toMatchObject({ titleTotal: 1, hasMore: false, suggestions: [{ id: 12 }] });
  expect(await query('q=工房')).toMatchObject({ titleTotal: 1, suggestions: [], hasMore: true });
  expect(await query('q=工房&more=1')).toMatchObject({ hasMore: false, suggestions: [{ id: 12 }] });
  expect(await query('q=工房&studios=12')).toMatchObject({ titleTotal: 1, total: 0, hasMore: true });
  expect(calls()).toBe(0);
});
