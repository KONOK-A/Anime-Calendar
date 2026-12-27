import { describe, expect, it, vi } from 'vitest';
import { buildSchedule, dateKey, effectiveActiveIds, formatClock, getAiringStatus, isPendingSchedule, premiereDate, releaseAiring, weekWindow } from '../shared/schedule.js';
import type { CatalogSnapshot } from '../shared/types.js';
import { normalizeCatalog } from '../server/normalize.js';
import { rawCatalog } from './fixtures.js';

function snapshot(): CatalogSnapshot {
  return { ...normalizeCatalog(rawCatalog), schemaVersion: 1, activeIds: ['bgm:1'], fetchedAt: { catalog: null, calendar: null }, overrides: { version: 1, active: [], events: [] } };
}
const window = { start: '2026-10-25T16:00:00Z', end: '2026-11-01T16:00:00Z' };

describe('排期与时区', () => {
  it('电影只展示已核实的常规网络档，时区可跨周，重复、抢先档与旧片库不计入', () => {
    const data = snapshot(), item = data.items[0]!;
    data.items = [item];
    const sourceUrl = 'https://example.org/network', at = '2026-11-01T15:30:00.000Z';
    const once = { raw:'R/' + at + '/P0D', anchor:at, frequency:'once' as const, end:at };
    item.type = 'movie'; item.begin = '2026-03-31'; item.scheduleSource = sourceUrl; item.rule = once;
    item.networkAiring = { platform:'星网', regions:['JP'], begin:at, rule:once, sourceUrl, rules:[once,once] };
    const jp = weekWindow(at,'Asia/Tokyo'), cn = weekWindow(at,'Asia/Shanghai');
    expect(buildSchedule(data, cn)).toMatchObject([{ animeId:item.id,at }]);
    expect(buildSchedule(data, jp)).toMatchObject([{ animeId:item.id,at }]);
    expect(dateKey(at,'Asia/Tokyo')).toBe('2026-11-02');
    expect(dateKey(at,'Asia/Shanghai')).toBe('2026-11-01');
    expect(premiereDate(item,'Asia/Tokyo')).toBe('2026-03-31');
    const special = { ...item, type:'web' as const, edition:'special' as const };
    expect(premiereDate(special,'Asia/Shanghai')).toBe('2026-11-01');
    expect(premiereDate(special,'Asia/Tokyo')).toBe('2026-11-02');
    expect(buildSchedule(data, weekWindow('2026-11-09','Asia/Tokyo'))).toEqual([]);
    item.networkAiring.releaseKind = 'member-advance';
    expect(buildSchedule(data, jp)).toEqual([]);
    item.networkAiring.releaseKind = 'regular';
    data.overrides.events.push({ animeId:item.id, originalAt:at, at:'2026-11-02T15:30:00Z', status:'scheduled', sourceUrl });
    expect(buildSchedule(data, jp)).toMatchObject([{animeId:item.id,at:'2026-11-02T15:30:00.000Z'}]);
    data.overrides.events[0]!.status = 'cancelled';
    expect(buildSchedule(data, jp).filter(e=>e.status==='scheduled')).toEqual([]);
    data.overrides.events = [];
    delete item.scheduleSource;
    expect(buildSchedule(data, jp)).toEqual([]);
    item.scheduleSource = sourceUrl;
    delete item.networkAiring;
    expect(buildSchedule(data, jp)).toEqual([]);
  });
  it('只按已核实首发对应的改期更新发行详情和 WEB 特别篇日期，独立分集、发售日与影院日期不受影响', () => {
    const data = snapshot(), item = data.items[0]!;
    data.items = [item];
    const sourceUrl = 'https://example.org/launch', first = '2026-10-28T15:30:00.000Z', next = '2026-10-31T15:30:00Z';
    const once = (at: string) => ({ raw:'R/' + at + '/P0D', anchor:at, frequency:'once' as const, end:at });
    item.type = 'web'; item.edition = 'special'; item.begin = first; item.scheduleSource = sourceUrl;
    item.rule = once(first);
    item.networkAiring = { platform:'星网', regions:['JP'], begin:first, rule:item.rule, sourceUrl, rules:[item.rule, once(next)] };
    const events = data.overrides.events;
    events.push({ animeId:item.id, originalAt:first, at:'2026-10-30T02:00:00Z', basis:'estimated', status:'scheduled', sourceUrl });
    expect(releaseAiring(item, events)?.begin).toBe(first);
    expect(buildSchedule(data,window)[0]?.at).toBe(first);
    events.pop();
    events.push({ animeId:item.id, originalAt:next, at:'2026-11-01T03:00:00Z', status:'scheduled', sourceUrl });
    expect(releaseAiring(item, events)?.begin).toBe(first);
    const moved = '2026-10-29T15:30:00Z';
    events.push({ animeId:item.id, originalAt:'2026-10-28T15:30:00Z', at:moved, status:'scheduled', sourceUrl });
    expect(releaseAiring(item, events)?.begin).toBe(moved);
    expect(premiereDate(item,'Asia/Shanghai',events)).toBe('2026-10-29');
    expect(premiereDate(item,'Asia/Tokyo',events)).toBe('2026-10-30');
    expect(buildSchedule(data,window).map(row => row.at)).toEqual(['2026-10-29T15:30:00.000Z','2026-11-01T03:00:00.000Z']);
    for (const type of ['movie','ova'] as const) {
      const work = { ...item, type, edition:undefined, begin:'2026-03-25' };
      expect(releaseAiring(work,events)?.begin).toBe(moved);
      expect(premiereDate(work,'Asia/Shanghai',events)).toBe('2026-03-25');
    }
    const online = { ...item, type:'movie' as const, edition:undefined, onlineFilm:true, begin:'2026-10-28' };
    expect(premiereDate(online,'Asia/Shanghai')).toBe('2026-10-28');
    expect(premiereDate(online,'Asia/Shanghai',events)).toBe('2026-10-29');
    events[1]!.status = 'cancelled';
    expect(premiereDate(online,'Asia/Shanghai',events)).toBe('');
    expect(releaseAiring(item,events)).toBeUndefined();
    expect(premiereDate(item,'Asia/Tokyo',events)).toBe('');
    expect(buildSchedule(data,window).filter(row => row.status === 'scheduled').map(row => row.at)).toEqual(['2026-11-01T03:00:00.000Z']);
  });
  it('当季电影、影碟和特别篇不从发行日或来源周播周期推算，不挤占待定栏', () => {
    const data = snapshot();
    const series = data.items[0]!;
    data.items = [{ ...series, type: 'movie' }, { ...series, id: 'bgm:3', type: 'ova' },
      { ...series, id: 'bgm:4', edition: 'special' }];
    data.activeIds = data.items.map(item => item.id);
    expect(buildSchedule(data, window)).toEqual([]);
    for (const item of data.items) {
      const noRule = { ...item, rule: { ...item.rule, anchor: null } };
      expect(isPendingSchedule(noRule, data, window.start, item.season)).toBe(false);
      expect(premiereDate({ ...item, begin: '2026-03-31' }, 'Asia/Tokyo')).toBe('2026-03-31');
    }
  });
  it('整周重复格式化只按时区创建时钟，跨日仍按各自的当地时间显示', () => {
    const formatter = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      for (const minute of ['00', '15', '30', '45']) {
        const iso = '2026-10-26T15:' + minute + ':00Z';
        expect(formatClock(iso, 'Asia/Shanghai')).toBe('23:' + minute);
        expect(formatClock(iso, 'Asia/Tokyo')).toBe('00:' + minute);
      }
      expect(formatter.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      formatter.mockRestore();
    }
  });

  it('首播日期优先正式网播、仅日期不跨日，缺失则回退原首播', () => {
    const item = snapshot().items[0]!;
    item.networkAiring!.begin = '2026-10-17T15:30:00Z';
    expect(premiereDate(item, 'Asia/Shanghai')).toBe('2026-10-17');
    expect(premiereDate(item, 'Asia/Tokyo')).toBe('2026-10-18');
    item.networkAiring!.begin = '2026-10-17';
    expect(premiereDate(item, 'Asia/Tokyo')).toBe('2026-10-17');
    item.networkAiring!.begin = '';
    expect(premiereDate(item, 'Asia/Tokyo')).toBe('2026-10-20');
  });
  it('后续平台补上架不推迟作品的首播日或重置为未开播，保留人工安排和实际排期', () => {
    const data = snapshot();
    const item = data.items[0]!;
    item.begin = '2026-01-08T14:00:00Z';
    item.broadcastRule.end = '2026-03-26T15:00:00Z';
    item.networkAiring!.begin = '2026-10-31T15:00:00Z';
    expect(premiereDate(item, 'Asia/Shanghai')).toBe('2026-01-08');
    expect(getAiringStatus(item, data, '2026-05-01T00:00:00Z')).not.toBe('upcoming');
    expect(item.networkAiring!.begin).toBe('2026-10-31T15:00:00Z');
    item.scheduleSource = 'https://example.com/announced-premiere';
    expect(premiereDate(item, 'Asia/Tokyo')).toBe('2026-11-01');
  });

  it('单次首播时间已过、缺少在播依据都不等于已完结', () => {
    const data = snapshot(), now = '2026-11-01T00:00:00Z';
    expect(getAiringStatus(data.items[1]!, data, now)).toBe('unknown');
    const item = data.items[0]!;
    expect(getAiringStatus(item, data, now)).toBe('airing');
    data.activeIds = [];
    expect(getAiringStatus(item, data, now)).toBe('unknown');
    expect(isPendingSchedule(item, data, now, '2026-4')).toBe(true);
    item.rule.end = '2026-10-26T15:30:00Z';
    expect(getAiringStatus(item, data, now)).toBe('ended');
    expect(isPendingSchedule(item, data, now, '2026-4')).toBe(false);
  });
  it('休播只影响对应更新间隔，改到已有时段时不重复放送', () => {
    const data = snapshot(), item = data.items[0]!;
    const event = { animeId: item.id, at: '2026-10-26T15:30:00Z', sourceUrl: 'https://example.com/notice' };
    data.overrides.events = [{ ...event, status: 'cancelled' }];
    expect(getAiringStatus(item, data, '2026-10-25T00:00:00Z')).toBe('paused');
    expect(getAiringStatus(item, data, '2026-11-03T00:00:00Z')).toBe('airing');
    data.overrides.events = [{ ...event, status: 'scheduled', originalAt: '2026-10-19T15:30:00Z' }];
    expect(buildSchedule(data, window).filter(entry => entry.animeId === item.id)).toEqual([expect.objectContaining({ basis: 'official' })]);
  });
  it('人工在播修正同时供排期和待定区使用', () => {
    const data = snapshot(); data.overrides.active = [{ animeId: 'bgm:1', active: false, sourceUrl: 'https://example.com/news' }, { animeId: 'bgm:2', active: true, sourceUrl: 'https://example.com/news' }];
    expect([...effectiveActiveIds(data)]).toEqual(['bgm:2']);
    expect(buildSchedule(data, window).filter(x => x.animeId === 'bgm:1')).toHaveLength(0);
  });
  it('日本周二00:30转换为北京时间周一23:30，并保留原季度', () => {
    expect(formatClock('2026-10-26T15:30:00Z', 'Asia/Tokyo')).toBe('00:30');
    expect(formatClock('2026-10-26T15:30:00Z', 'Asia/Shanghai')).toBe('23:30');
    expect(dateKey('2026-10-26T15:30:00Z', 'Asia/Tokyo')).toBe('2026-10-27');
    expect(snapshot().items[0].season).toBe('2026-4');
  });
  it('从显示时区的周一零点建立窗口，包含本周已经过去的排期', () => {
    expect(weekWindow('2026-10-29T04:00:00Z', 'Asia/Shanghai')).toMatchObject(window);
    expect(buildSchedule(snapshot(), window).map(x => x.at)).toEqual(['2026-10-26T15:30:00.000Z', '2026-10-30T10:00:00.000Z']);
  });
  it('周期排期必须有当前在播依据，时间差不会产生已更新集数', () => {
    const data = snapshot(); data.activeIds = [];
    expect(buildSchedule(data, window).map(x => x.animeId)).toEqual(['bgm:2']);
    expect(buildSchedule(snapshot(), window)[0]).toMatchObject({ basis: 'estimated', status: 'scheduled' });
    expect(buildSchedule(snapshot(), window)[0]).not.toHaveProperty('episode');
  });
  it('未知周期不按周播，已知结束日期限制展开，窗口最多14天', () => {
    const data = snapshot(); data.items[0].rule.frequency = 'unsupported';
    expect(buildSchedule(data, window)).toHaveLength(1);
    data.items[0].rule.frequency = 'weekly'; data.items[0].rule.end = '2026-10-25T00:00:00Z';
    expect(buildSchedule(data, window)).toHaveLength(1);
    expect(() => buildSchedule(data, { start: window.start, end: '2027-01-01T00:00:00Z' })).toThrow();
  });
  it('休播和跨窗口改档覆盖周期，不丢失从窗口外移入的公告', () => {
    const data = snapshot();
    data.overrides.events = [{ animeId: 'bgm:1', originalAt: '2026-10-26T15:30:00Z', at: '2026-10-26T15:30:00Z', status: 'cancelled', sourceUrl: 'https://example.com/news' }];
    expect(buildSchedule(data, window)[0].status).toBe('cancelled');
    data.overrides.events = [{ animeId: 'bgm:1', originalAt: '2026-10-19T15:30:00Z', at: '2026-10-28T15:30:00Z', status: 'scheduled', sourceUrl: 'https://example.com/news' }];
    expect(buildSchedule(data, window).find(x => x.at === '2026-10-28T15:30:00.000Z')?.basis).toBe('official');
  });
});
