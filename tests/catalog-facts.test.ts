import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeCatalogFacts } from '../server/catalog-facts.js';
import { AnimeService } from '../server/service.js';
import { rawCatalog, rawCalendar } from './fixtures.js';

const directories: string[] = [];
const services: AnimeService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function setup(facts: unknown[], eps = 0, previous?: string) {
  const directory = previous ?? await mkdtemp(join(tmpdir(), 'calendar-facts-'));
  if (!previous) directories.push(directory);
  await writeFile(join(directory, 'catalog-facts.json'), JSON.stringify({ version: 1, facts }));
  const calls: string[] = [];
  const service = await AnimeService.open({ directory, overridesPath: join(directory, 'overrides.json'), fetcher: async url => {
    calls.push(url);
    if (url.includes('/subjects/')) return Response.json({ id: 1, name: '星旅', eps, total_episodes: 24, tags: [{name:'漫画改', count:10}, {name:'冒险'}] });
    return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
  } });
  services.push(service); await service.refresh();
  return { service, calls, directory };
}
const platform = rawCatalog.items[0]!.sites[1]!;
if (!('url' in platform) || !platform.url) throw new Error('缺少平台样本');
const bilibiliUrl = platform.url;
const fact = { animeId: 'bgm:1', adaptation: '小说改', sourceUrl: 'https://example.com/books', episodes: 12, episodesSource: 'https://example.com/episodes' };
describe('按作品核对的原作、集数与播放入口', () => {
  it('特别篇的归类不改变已有集数，附属剧情只在详情中列出', async () => {
    const extra = { episodeId: 123, title: '雾中车站', sourceUrl: 'https://example.com/bonus' };
    const { service } = await setup([{ ...fact, edition: 'special' },
      { animeId: 'bgm:2', sourceUrl: 'https://example.com/extras', specials: [extra] }]);
    expect(service.item('bgm:1')).toMatchObject({ type: 'tv', edition: 'special', reviewedEpisodes: 12, adaptation: '小说改' });
    expect(service.item('bgm:2')).not.toHaveProperty('specials');
    expect(await service.detail('bgm:2')).toMatchObject({ specials: [extra] });
    expect(service.catalog()?.items).toHaveLength(2);
  });

  it('核对资料必须包含有效的发行事实', () => {
    for (const invalid of [{ releaseDate: '2026-02-29' }, { distinctRelease: true }, { edition: 'demo' }, { specials: [{ episodeId: 0, title: 'SP' }] }]) {
      expect(() => normalizeCatalogFacts({ version: 1, facts: [{ ...fact, ...invalid }] })).toThrow();
    }
  });
  it('项目数据保留分季和地区特例，绘本不标为漫画', async () => {
    const data = JSON.parse(await readFile(new URL('../data/catalog-facts.json', import.meta.url), 'utf8'));
    const facts = normalizeCatalogFacts(data);
    for (const id of [92509,1879,3780,10954,47684,118107,166348,212240]) {
      expect(facts.get('bgm:' + id)?.edition).toBe('oad');
    }
    for (const id of [24546,66523,112822]) expect(facts.get('bgm:' + id)?.edition).not.toBe('oad');
    expect(facts.get('bgm:735484')).toMatchObject({ distinctRelease: true, edition: 'oad', releaseDate: '2016-01-04' });
    expect(facts.get('bgm:2910')).toMatchObject({ distinctRelease: true, releaseDate: '2012-01-18' });
    expect(facts.get('bgm:664389')?.episodes).toBe(12);
    expect(facts.get('bgm:679732')?.episodes).toBe(22);
    expect(facts.get('bgm:484835')?.episodes).toBeNull();
    expect(facts.get('bgm:568244')?.platforms?.get('https://abema.tv/video/title/19-174')?.url).toContain('19-174_s3');
    expect(facts.get('bgm:354700')?.officialSite).toBe('https://www.anime-chiikawa.jp/');
    expect(data.facts.find((item: { sourceUrl: string }) => item.sourceUrl.includes('pandorobo-anime.com')).adaptation).toBeNull();
  });
  it('原作筛选、详情与重新读取的缓存采用同一份核对结果，目录不触发上游详情', async () => {
    const { service, calls } = await setup([fact]);
    const item = service.item('bgm:1')!;
    expect(item.adaptation).toBe('小说改');
    expect(item.reviewedEpisodes).toBe(12);
    expect(service.withAdaptations([item])[0]?.adaptation).toBe('小说改');
    expect(calls.some(url => url.includes('/subjects/'))).toBe(false);
    expect(await service.detail(item.id)).toMatchObject({ episodes: 12, adaptation: '小说改', tags: ['冒险'] });
    expect(await service.detail(item.id)).toMatchObject({ episodes: 12, adaptation: '小说改' });
    expect(service.item('bgm:2')?.adaptation).toBeUndefined();
  });
  it('证据不足时禁止误标，已核准的链接只替换指定条目并保留地区与排期引用', async () => {
    const from = bilibiliUrl;
    const target = 'https://www.bilibili.com/bangumi/play/ss88';
    const { service } = await setup([{ ...fact, adaptation: null, episodes: null, platforms: [{ from, to: target }] }], 3);
    const detail = await service.detail('bgm:1');
    expect(detail).toMatchObject({ episodes: null, adaptation: null, tags: ['冒险'], platforms: [{ url: target, regions: ['TW'] }] });
    expect(detail?.networkAiring?.sourceUrl).toBe(from);
  });
  it('按精确网址移除错误入口，过期修正不能替换新链接', async () => {
    const from = bilibiliUrl;
    const { service } = await setup([{ ...fact, platforms: [{ from, to: null }, { from: 'https://example.com/obsolete', to: 'https://example.com/other' }] }]);
    expect(service.item('bgm:1')?.platforms).toEqual([]);
  });
  it.each([{ episodes: -1 }, { adaptation: '错误类型' }, { sourceUrl: 'javascript:alert(1)' }, { episodesSource: '' },
    { platforms: [{from:'https://example.com/1',to:'https://other.example.com/2'}] }])('不采纳无效核对结果 %j', async invalid => {
    const { directory, service: initial } = await setup([]);
    const accepted = initial.catalog();
    expect(accepted?.items).toHaveLength(2);
    const { service } = await setup([{ ...fact, ...invalid }], 0, directory);
    expect(service.catalog()).toEqual(accepted);
    expect(service.status().sources.catalog.error).toContain('未保存到 SQLite');
    expect((await service.detail('bgm:1'))?.adaptation).toBe('漫改');
    expect(service.status().warnings).toContain('部分作品的核对资料无法读取。');
  });
});
