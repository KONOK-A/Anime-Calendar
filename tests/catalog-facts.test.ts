import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyCatalogFact, catalogSeason, normalizeCatalogFacts } from '../server/catalog-facts.js';
import { applyCatalogOverrides } from '../server/catalog-overrides.js';
import { buildSchedule, getAiringStatus, premiereDate } from '../shared/schedule.js';
import type { CatalogSnapshot } from '../shared/types.js';
import { normalizeCatalog, parseRule } from '../server/normalize.js';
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

  it('仅按首发当日的单次档和下一季首次常规档调整，忽略跨季续播、晚到平台和独立发行', () => {
    const first = parseRule('R/2026-03-30T14:00:00Z/P0D', '', '');
    const weekly = parseRule('R/2026-04-03T14:00:00Z/P7D', '', '');
    const item = { ...normalizeCatalog(rawCatalog).items[0]!, begin: '2026-03-30', season: '2026-1' };
    const airing = { ...item.networkAiring!, rule: first, rules: [first, weekly] };
    const split = { ...item, networkAiring: airing };
    expect(catalogSeason(split)).toBe('2026-2');
    expect(catalogSeason(split, { season: '2026-1' })).toBe('2026-1');
    expect(catalogSeason({ ...split, type: 'web' })).toBe('2026-2');
    expect(catalogSeason({ ...split, resumeDate: '2026-04-03' })).toBe('2026-1');
    expect(catalogSeason({ ...split, begin: '2026-02-02' })).toBe('2026-1');
    expect(catalogSeason({ ...split, networkAiring: { ...airing, rules: [weekly] } })).toBe('2026-1');
    for (const type of ['movie', 'ova'] as const) expect(catalogSeason({ ...split, type })).toBe('2026-1');
    for (const anchor of ['2026-03-31T15:30:00Z', '2026-07-01T09:00:00Z']) {
      const rules = [first, { ...weekly, anchor }];
      expect(catalogSeason({ ...split, networkAiring: { ...airing, rules } })).toBe('2026-1');
    }
  });

  it('核实季度独立于首播日期，刷新和重开后保持，独立特别篇按实际日期', async () => {
    const facts = [{ ...fact, season: '2027-1' }, { animeId: 'bgm:2', edition: 'special', season: '2027-1', sourceUrl: fact.sourceUrl }];
    const { service, directory } = await setup(facts);
    const before = service.item('bgm:1')!;
    expect(before.season).toBe('2027-1');
    expect(Date.parse(before.begin)).toBe(Date.parse(rawCatalog.items[0]!.begin));
    expect(service.item('bgm:2')?.season).toBe('2026-4');
    const reopened = await setup(facts, 0, directory);
    expect(reopened.service.item(before.id)).toMatchObject({ begin: before.begin, season: '2027-1' });
  });

  it('更正网络单次首发年份后移除同源的错误时刻，保留有独立证据的网络排期', () => {
    const original = normalizeCatalog(rawCatalog).items[0]!;
    const once = parseRule('', original.begin, original.begin);
    const item = { ...original, type: 'web' as const, rule: once, broadcastRule: once,
      networkAiring: { ...original.networkAiring!, rule: once } };
    const corrected = applyCatalogFact(item, { releaseDate: '2027-01-07' });
    expect(corrected).toMatchObject({ begin: '2027-01-07', season: '2027-1', rule: { anchor: null }, broadcastRule: { anchor: null, end: null } });
    expect(corrected.networkAiring).toBeUndefined();
    expect(corrected.rule.end).toBeNull();
    expect(applyCatalogFact(original, { releaseDate: '2026-10-18' }).networkAiring).toEqual(original.networkAiring);
  });

  it('仅核实首发日时不继承 Web 自身旧周期，也不推断整批完结', () => {
    const item = { ...rawCatalog.items[0]!, type: 'web' };
    const [derived] = normalizeCatalog({ ...rawCatalog, items: [{ ...item, sites: item.sites.slice(0, 1) }] }).items;
    const [independent] = normalizeCatalog({ ...rawCatalog, items: [item] }).items;
    const correction = { releaseDate: '2027-01-07' };
    const corrected = applyCatalogFact(derived!, correction);
    expect(premiereDate(corrected, 'Asia/Shanghai')).toBe(correction.releaseDate);
    expect(corrected.networkAiring).toBeUndefined();
    expect(corrected.rule).toMatchObject({ anchor: null, frequency: 'unknown', end: null });
    expect(applyCatalogFact(independent!, correction).networkAiring).toEqual(independent!.networkAiring);
  });

  it('核实整批上线后按首发日结束，不沿用错误年份或共用播放页的周播档', async () => {
    const facts = normalizeCatalogFacts(JSON.parse(await readFile(new URL('../data/catalog-facts.json', import.meta.url), 'utf8')));
    const netflix = { site: 'netflix', id: '81281582', begin: '2022-06-29T16:00:00.000Z', broadcast: 'R/2022-06-29T16:00:00.000Z/P7D' };
    const cour = (id: string, begin: string) => ({ type: 'web', lang: 'ja', title: 'BASTARD!!', begin, end: begin,
      sites: [{ site: 'bangumi', id }, netflix] });
    const first = cour('367726', '2021-06-29T16:00:00.000Z'), second = cour('390312', '2022-09-15T16:00:00.000Z');
    const siteMeta = { netflix: { title: 'Netflix', type: 'onair', urlTemplate: 'https://www.netflix.com/title/{{id}}' } };
    const overrides = { version: 1 as const, active: [], events: [] };
    // The mistaken weekly slot is selected only when the second cour is absent.
    for (const rows of [[first, second], [first]]) {
      const base = normalizeCatalog({ siteMeta, items: rows });
      const items = applyCatalogOverrides(base.items, overrides, facts);
      const item = items[0]!;
      const snapshot: CatalogSnapshot = { ...base, items, schemaVersion: 1, overrides, activeIds: [], fetchedAt: { calendar: null, catalog: null } };
      expect(getAiringStatus(item, snapshot, '2022-06-30T16:00:00Z')).toBe('ended');
      expect(getAiringStatus(item, snapshot, '2022-06-29T15:59:59Z')).toBe('upcoming');
      expect(getAiringStatus(item, snapshot, '2022-06-30T12:00:00Z')).toBe('unknown');
      expect(item).toMatchObject({ begin: '2022-06-30', season: '2022-2', rule: { frequency: 'once', anchor: null }, broadcastRule: { anchor: null } });
      expect(premiereDate(item, 'Asia/Tokyo')).toBe('2022-06-30');
      expect(item.networkAiring).toBeUndefined();
      expect(item.platforms[0]?.name).toBe('Netflix');
      expect(buildSchedule({ ...snapshot, activeIds: [item.id] }, { start: '2022-06-29T00:00:00Z', end: '2022-07-10T00:00:00Z' })).toEqual([]);
    }
  });

  it('核实的首播日参与共用平台的旧季判断，不给其他季度套用错误的首发周期', () => {
    const begin = '2022-06-29T16:00:00Z';
    const platform = { site: 'stream', id: 'shared', begin, broadcast: 'R/' + begin + '/P7D' };
    const row = (id: string, start: string) => ({
      title: 'Season ' + id, lang: 'ja', type: 'tv', begin: start, end: start, broadcast: 'R/' + start + '/P7D',
      sites: [{ site: 'bangumi', id }, platform],
    });
    const feed = {
      siteMeta: { stream: { title: '平台', type: 'onair', urlTemplate: 'https://example.org/{{id}}' } },
      items: [row('1', '2021-06-29T16:00:00Z'), row('2', '2022-09-15T16:00:00Z')],
    };
    const facts = normalizeCatalogFacts({ version: 1, facts: [{ animeId: 'bgm:1', releaseDate: '2022-06-30', sourceUrl: 'https://example.org/a' }] });
    const base = normalizeCatalog(feed, [], undefined, facts);
    expect(base.items[0].networkAiring?.rule.anchor).toBe('2022-06-29T16:00:00.000Z');
    expect(base.items[0].networkAiring?.rule.end).toBeNull();
    expect(base.items[1].networkAiring).toBeUndefined();
    expect(base.items[1].platforms).toHaveLength(1);
  });

  it('首发日改为较早的网络档时仍沿用同一轮完整放送的截止依据', () => {
    const start = '2025-12-09T13:55:00Z';
    const feed = { ...rawCatalog, items: [{
      ...rawCatalog.items[0], begin: start, broadcast: 'R/' + start + '/P7D', end: '2026-03-17T14:00:00Z',
      sites: [{ site: 'bangumi', id: '1' }, { site: 'bilibili', id: '10', begin: '2025-12-04T03:30:00Z',
        broadcast: 'R/2025-12-04T03:30:00Z/P7D' }],
    }] };
    const facts = new Map([['bgm:1', { releaseDate: '2025-12-04' }]]);
    const result = normalizeCatalog(feed, [], undefined, facts);
    expect(result.items[0].rule.end).toBe('2026-03-12T03:30:00.000Z');
  });

  it('同一 Netflix 页面两批正片各取独立核实日期，后一批不会沿用前一批的 6 月周播', async () => {
    const facts = normalizeCatalogFacts(JSON.parse(await readFile(new URL('../data/catalog-facts.json', import.meta.url), 'utf8')));
    expect(facts.get('bgm:390312')).toMatchObject({ releaseDate: '2022-09-15', singleBatch: true });
  });

  it('历史短片按日本首次公映核实，不把制作年、海外影展或修复重映当成首映', async () => {
    const facts = normalizeCatalogFacts(JSON.parse(await readFile(new URL('../data/catalog-facts.json', import.meta.url), 'utf8')));
    expect(facts.get('bgm:114040')).toMatchObject({ releaseDate: '1993-08-03', releaseRegion: 'JP' });
    expect(facts.get('bgm:369749')).toMatchObject({ releaseDate: '1998-07-18', releaseRegion: 'JP' });
    expect(facts.get('bgm:393733')).toMatchObject({ releaseDate: '2023-01-27', releaseRegion: 'JP' });
    expect(facts.get('bgm:536828')).toMatchObject({ releaseDate: '2025-02-28', releaseRegion: 'JP' });
    expect(facts.get('bgm:28242')?.releaseDate).toBe('1999-01-21');
  });

  it('核对资料必须包含有效的发行事实', () => {
    for (const invalid of [
      { season: '2027-5' }, { season: '2027-1', seasonSource: 'bad' }, { releaseDate: '2026-02-29' },
      { singleBatch: true }, { singleBatch: 'yes', releaseDate: '2026-10-22' }, { distinctRelease: true },
      { edition: 'demo' }, { specials: [{ episodeId: 0, title: 'SP' }] },
    ]) {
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
