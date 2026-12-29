import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnimeService } from '../server/service.js';
import { CacheStore } from '../server/cache.js';
import { normalizeStreamingData, normalizeStreamingSchedulePage } from '../server/streaming-sources.js';
import { buildSchedule, dateKey, formatClock, getAiringStatus } from '../shared/schedule.js';
import { rawCalendar, rawCatalog } from './fixtures.js';

const directories: string[] = [], services: AnimeService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { await service.drain(); service.close(); }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const html = (clock: number) => `<title>2026年秋アニメ 配信ラインアップ</title><div id="autumn_saturday"></div><p class="x__lead">10/3配信開始 以降${clock}:00更新</p><h4>ロメリア戦記</h4>`;
const currentWeek = { start: '2026-10-25T16:00:00Z', end: '2026-11-01T16:00:00Z' };
function raw() {
  return { siteMeta: { ...rawCatalog.siteMeta, unext: { type: 'onair', title: 'U-NEXT', urlTemplate: 'https://video.unext.jp/title/{{id}}' } }, items: [{ ...rawCatalog.items[0], title: 'ロメリア戦記', titleTranslate: {}, begin: '2026-10-10T13:00:00Z', broadcast: 'R/2026-10-10T13:00:00Z/P7D', sites: [{ site: 'bangumi', id: '1' }, { site: 'unext', id: 'SID0000001' }] }] };
}
async function setup(options: { time?: { value: string }; clock?: number; overrides?: object; cachedClock?: number; sourceFailure?: { value: boolean }; premiere?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'anime-streaming-test-')); directories.push(directory);
  const overridesPath = join(directory, 'overrides.json'), store = new CacheStore(directory), source = raw(), time = options.time ?? { value: '2026-10-29T04:00:00Z' };
  if (options.premiere) {
    source.items[0]!.begin = options.premiere;
    source.items[0]!.broadcast = 'R/' + options.premiere + '/P7D';
  }
  await writeFile(overridesPath, JSON.stringify(options.overrides ?? { version: 1, active: [], events: [] }));
  await writeFile(join(directory, 'streaming-schedules.json'), JSON.stringify(normalizeStreamingSchedulePage(html(21))));
  await store.write('catalog', source, time.value); await store.write('calendar', rawCalendar, time.value);
  if (options.cachedClock) await store.write('streaming-2026-4', normalizeStreamingSchedulePage(html(options.cachedClock)), time.value);
  let officialReads = 0;
  const service = await AnimeService.open({ directory, overridesPath, now: () => new Date(time.value), fetcher: async url => {
    if (url === 'https://www.video.unext.jp/season_anime/autumn') { officialReads++; return options.sourceFailure?.value ? new Response('temporary failure', { status: 400 }) : new Response(html(options.clock ?? 23)); }
    if (url.includes('/calendar')) return new Response(JSON.stringify(rawCalendar));
    if (url.includes('bangumi-data')) return new Response(JSON.stringify(source));
    throw new Error(`Unexpected upstream: ${url}`);
  } });
  services.push(service);
  return { service, directory, officialReads: () => officialReads };
}

describe('官方网络排期服务接合', () => {
  it('杀手旅店终话按平台改档，旧档和之后的常规周播均不重复', async () => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const match = (item: { animeId: string }) => item.animeId === 'bgm:589775';
    const { service } = await setup({ overrides: {
      version: 1, active: [],
      events: data.events.filter(match).map((event: object) => ({ ...event, animeId: 'bgm:1' })),
      rules: [{ ...data.rules.find(match), animeId: 'bgm:1' }],
    } });
    const events = buildSchedule(service.catalog()!, { start: '2026-12-25T00:00:00Z', end: '2027-01-06T00:00:00Z' });
    expect(events.map(event => event.at)).toEqual(['2026-12-27T16:15:00.000Z']);
    expect(dateKey(events[0]!.at, 'Asia/Shanghai')).toBe('2026-12-28');
    expect(formatClock(events[0]!.at, 'Asia/Tokyo')).toBe('01:15');
  });

  it('未入在播名单时保留魂环的首批配信和第八话两个公告，不提前外推后续更新', async () => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const rule = data.rules.find((row: { animeId: string }) => row.animeId === 'bgm:718694');
    const { service } = await setup({ premiere: '2026-12-27T09:00:00Z', overrides: { version: 1, active: [], events: [], rules: [{ ...rule, animeId: 'bgm:1' }] } });
    const snapshot = { ...service.catalog()!, activeIds: [] };
    expect(snapshot.items[0]).toMatchObject({ season: '2027-1', begin: '2026-12-27T09:00:00Z' });
    const first = { start: '2026-12-24T00:00:00Z', end: '2027-01-05T00:00:00Z' };
    const second = { start: first.end, end: '2027-01-18T00:00:00Z' };
    expect(buildSchedule(snapshot, first).map(e => e.at)).toEqual(['2026-12-27T09:00:00.000Z']);
    expect(buildSchedule(snapshot, second).map(e => e.at)).toEqual(['2027-01-08T14:30:00.000Z']);
    expect(buildSchedule(service.catalog()!, second).map(e => e.at)).toEqual(['2027-01-08T14:30:00.000Z', '2027-01-15T14:30:00.000Z']);
  });

  it.each([
    ['bgm:598013', '2027-01-07T13:00:00.000Z'],
    ['bgm:705345', '2027-01-10T15:15:00.000Z'],
    ['bgm:619074', '2027-01-08T16:53:00.000Z'],
  ])('官网校正年份后 %s 归入冬季，未在播不向下一周外推', async (id, at) => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const rule = data.rules.find((row: { animeId: string }) => row.animeId === id);
    const { service } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ ...rule, animeId: 'bgm:1' }] } });
    const snapshot = { ...service.catalog()!, activeIds: [] };
    expect(snapshot.items[0]?.season).toBe('2027-1');
    expect(buildSchedule(snapshot, { start: '2027-01-06T00:00:00Z', end: '2027-01-20T00:00:00Z' }).map(e => e.at)).toEqual([at]);
  });

  it('补齐播放平台链接且保留排期证据，不重复已有的作品页', async () => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const platform = data.platforms.find((item: { animeId: string }) => item.animeId === 'bgm:548156');
    const correction = data.rules.find((rule: { animeId: string }) => rule.animeId === 'bgm:548156');
    const { service } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ ...correction, animeId: 'bgm:1' }], platforms: [
      { ...platform, animeId: 'bgm:1' }, { animeId: 'bgm:1', name: 'U-NEXT', url: 'https://video.unext.jp/title/SID0000001', regions: ['JP'] },
    ] } });
    const item = service.item('bgm:1')!;
    expect(item.platforms.map(link => link.name)).toEqual(['Disney+', 'U-NEXT']);
    expect(item.platforms[0]?.url).toContain('/browse/entity-');
    expect(item.networkAiring?.sourceUrl).toContain('/explore/articles/');
    expect(item.networkAiring?.begin).toBe('');
  });
  it.each([
    ['bgm:622288', '2026-12-17T13:00:00.000Z', 'ended'],
    ['bgm:551304', '2026-10-25T11:30:00.000Z', 'ended'],
    ['bgm:568244', '2026-12-18T15:00:00.000Z', 'paused'],
    ['bgm:548905', '2027-01-10T08:30:00.000Z', 'upcoming'],
  ])('跨季排期与播出状态使用相同的官方边界 %s', async (id, date, expected) => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const correction = data.rules.find((rule: { animeId: string }) => rule.animeId === id);
    expect(correction).toBeDefined();
    const { service } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ ...correction, animeId: 'bgm:1' }] } });
    const snapshot = service.catalog()!;
    const at = '2026-12-21T00:00:00Z';
    expect(buildSchedule(snapshot, { start: at, end: '2027-01-03T00:00:00Z' })).toEqual([]);
    expect(buildSchedule(snapshot, { start: date, end: new Date(Date.parse(date) + 86400000).toISOString() }).map(event => event.at)).toEqual([date]);
    expect(getAiringStatus(snapshot.items[0]!, snapshot, at)).toBe(expected);
    if (expected === 'paused') {
      expect(snapshot.items[0]?.resumeDate).toBe('2027-04-02');
      expect(getAiringStatus(snapshot.items[0]!, snapshot, '2027-04-03T00:00:00Z')).toBe('unknown');
      expect(buildSchedule(snapshot, { start: '2027-04-01T00:00:00Z', end: '2027-04-08T00:00:00Z' })).toEqual([]);
    }
  });
  it('暗部采用ABEMA常规配信，日本周六零点对应北京时间周五深夜', async () => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const correction = data.rules.find((rule: { animeId: string }) => rule.animeId === 'bgm:537738');
    expect(correction).toBeDefined();
    const { service } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ ...correction, animeId: 'bgm:1' }] } });
    const item = service.item('bgm:1')!;
    expect(item.networkAiring?.platform).toBe('ABEMA');
    expect(item.networkAiring?.releaseKind).toBe('regular');
    expect(item.scheduleSource).toBe('https://toaru-project.com/item/onair/');
    expect(item.scheduleNote).not.toMatch(/会员|免费|Premium/);
    const events = buildSchedule(service.catalog()!, currentWeek);
    expect(events.map(event => event.at)).toEqual(['2026-10-30T15:30:00.000Z']);
    expect(events[0]!.sourceUrl).toBe('https://toaru-project.com/item/onair/');
    expect(dateKey(events[0]!.at, 'Asia/Shanghai')).toBe('2026-10-30');
    expect(formatClock(events[0]!.at, 'Asia/Shanghai')).toBe('23:30');
    expect(dateKey(events[0]!.at, 'Asia/Tokyo')).toBe('2026-10-31');
    expect(formatClock(events[0]!.at, 'Asia/Tokyo')).toBe('00:30');
    expect(events).toHaveLength(1);
  });
  it('千岁君保留dAnime常规配信时间并使用单一平台标签', async () => {
    const data = JSON.parse(await readFile(new URL('../data/overrides.json', import.meta.url), 'utf8'));
    const correction = data.rules.find((rule: { animeId: string }) => rule.animeId === 'bgm:584847');
    expect(correction).toBeDefined();
    const { service } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ ...correction, animeId: 'bgm:1' }] } });
    const item = service.item('bgm:1')!;
    expect(item.networkAiring?.platform).toBe('dアニメストア');
    expect(item.networkAiring?.releaseKind).toBe('regular');
    expect(item.scheduleSource).toBe('https://chiramune.com/onair/');
    expect(item.scheduleNote).not.toMatch(/会员|免费|Premium/);
    const events = buildSchedule(service.catalog()!, currentWeek);
    expect(events.map(event => event.at)).toEqual(['2026-10-27T15:30:00.000Z']);
    expect(events[0]!.sourceUrl).toBe('https://chiramune.com/onair/');
    expect(dateKey(events[0]!.at, 'Asia/Shanghai')).toBe('2026-10-27');
    expect(formatClock(events[0]!.at, 'Asia/Shanghai')).toBe('23:30');
    expect(dateKey(events[0]!.at, 'Asia/Tokyo')).toBe('2026-10-28');
    expect(formatClock(events[0]!.at, 'Asia/Tokyo')).toBe('00:30');
  });
  it('自动失败退避保留种子，手动刷新可在来源恢复后立即重试', async () => {
    const sourceFailure = { value: true };
    const { service, officialReads } = await setup({ sourceFailure });
    await service.refresh('stale');
    const failedReads = officialReads(); expect(failedReads).toBe(1);
    expect(service.catalog()!.items[0]!.networkAiring?.platform).toBe('U-NEXT');
    sourceFailure.value = false;
    await service.refresh('stale'); expect(officialReads()).toBe(failedReads);
    await service.refresh(); expect(officialReads()).toBe(failedReads + 1);
    expect(service.catalog()!.items[0]!.rule.anchor).toBe('2026-10-10T14:00:00.000Z');
  });
  it('启动直接使用种子展示网络时刻，原电视参考保留，无上游读取', async () => {
    const { service, officialReads } = await setup();
    expect(buildSchedule(service.catalog()!, currentWeek).map(event => event.at)).toEqual(['2026-10-31T12:00:00.000Z']);
    expect(service.catalog()!.items[0]!.broadcastRule.anchor).toBe('2026-10-10T13:00:00.000Z');
    expect(officialReads()).toBe(0);
  });
  it('同源缓存替换种子，24小时内复用，过期后仅读取一次官方页并保存新周期', async () => {
    const time = { value: '2026-10-29T04:00:00Z' };
    const { service, directory, officialReads } = await setup({ time, cachedClock: 22, clock: 23 });
    expect(service.catalog()!.items[0]!.rule.anchor).toBe('2026-10-10T13:00:00.000Z');
    expect(service.needsRefresh()).toBe(false);
    time.value = '2026-10-30T03:00:00Z'; await service.refresh('stale');
    expect(officialReads()).toBe(0);
    time.value = '2026-10-30T05:00:00Z'; await service.refresh('stale');
    expect(officialReads()).toBe(1);
    expect(service.catalog()!.items[0]!.rule.anchor).toBe('2026-10-10T14:00:00.000Z');
    const refreshed = await new CacheStore(directory).read('streaming-2026-4', normalizeStreamingData);
    expect(refreshed?.data.records[0]!.rule.anchor).toBe('2026-10-10T14:00:00.000Z');
  });
  it('官方刷新后仍保留人工一周两播，未知首次日期保持待定', async () => {
    const { service, officialReads } = await setup({ overrides: { version: 1, active: [], events: [], rules: [{ animeId: 'bgm:1', kind: 'network', begin: '', broadcast: 'R/2026-10-05T07:00:00Z/P7D', broadcasts: ['R/2026-10-05T07:00:00Z/P7D', 'R/2026-10-09T07:00:00Z/P7D'], platform: 'YouTube / FOD / TVer', regions: ['JP'], sourceUrl: 'https://yusanchi-anime.jp/', note: '官网周一、五日本16:00配信。' }] } });
    await service.refresh();
    expect(officialReads()).toBe(1);
    expect(service.catalog()!.items[0]!.networkAiring?.begin).toBe('');
    expect(buildSchedule(service.catalog()!, currentWeek).map(event => event.at)).toEqual(['2026-10-26T07:00:00.000Z', '2026-10-30T07:00:00.000Z']);
  });
});
