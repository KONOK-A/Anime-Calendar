import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyCatalogOverrides, readOverrides } from '../server/catalog-overrides';
import { normalizeCatalog } from '../server/normalize';
import { timedCatalog } from '../server/sqlite/publication';
import { applyStreamingSchedules, normalizeStreamingSchedulePage } from '../server/streaming-sources';
import { buildSchedule, getAiringStatus } from '../shared/schedule';
import type { CatalogSnapshot } from '../shared/types';
import { rawCatalog } from './fixtures';

const overrides = readOverrides(JSON.parse(readFileSync('data/overrides.json', 'utf8')));
const item = normalizeCatalog(rawCatalog).items[0]!;
const empty = { version: 1 as const, active: [], events: [] };

function reviewed(id: number): CatalogSnapshot {
  const animeId = 'bgm:' + id;
  const base = { ...item, id: animeId, bangumiId: id };
  const items = applyCatalogOverrides([base], overrides, new Map());
  return { schemaVersion: 1, items, activeIds: [animeId], overrides, warnings: [], fetchedAt: { catalog: null, calendar: null } };
}
const week = (s: CatalogSnapshot, start: string) => buildSchedule(s, {
  start, end: new Date(Date.parse(start) + 7 * 86_400_000).toISOString(),
}).filter(e => e.animeId === s.items[0].id && e.status === 'scheduled').map(e => e.at);

describe('年末常规配信收尾', () => {
  it.each([
    [505550, '2026-12-23T03:00:00.000Z'],
    [537738, '2026-12-25T15:30:00.000Z'],
    [694622, '2026-12-26T03:00:00.000Z'],
    [635258, '2026-12-27T01:05:00.000Z'],
    [704737, '2026-12-29T10:35:00.000Z'],
    [393010, '2026-12-30T13:00:00.000Z'],
    [613256, '2026-12-31T03:00:00.000Z'],
    [665390, '2026-12-31T15:30:00.000Z'],
    [664395, '2027-01-01T09:00:00.000Z'],
  ] as const)('%s 保留最后一档，过后即使仍在放送名单也不续排', (id, last) => {
    const s = reviewed(id);
    const after = new Date(Date.parse(last) + 1).toISOString();
    expect(week(s, last)).toEqual([last]);
    expect(getAiringStatus(s.items[0], s, last)).not.toBe('ended');
    expect(getAiringStatus(s.items[0], s, after)).toBe('ended');
    expect(week(s, after)).toEqual([]);
    expect(timedCatalog(s, [], Date.parse(after)).snapshot.warnings).toEqual([]);
  });

  it('年末停更不算完结，1 月首周恢复原档', () => {
    const s = reviewed(624085);
    expect(week(s, '2026-12-27T16:00:00Z')).toEqual([]);
    expect(week(s, '2027-01-03T16:00:00Z')).toEqual(['2027-01-05T12:55:00.000Z']);
  });

  it.each([
    [638081, '2026-10-31T22:30:00Z', '2027-01-02T22:30:00Z'],
    [646586, '2026-11-01T00:30:00Z', '2027-01-03T00:30:00Z'],
    [623249, '2026-10-18T15:15:00Z', '2027-01-03T15:15:00Z'],
    [899, '2009-04-18T11:30:00Z', '2027-01-02T11:30:00Z'],
    [541538, '2026-10-13T14:30:00Z', '2026-12-29T14:30:00Z'],
    [637206, '2026-10-10T07:30:00Z', '2027-01-02T07:30:00Z'],
  ] as const)('%s 元旦周停更，跨日按同一时间判断，下周恢复', (id, anchor, skip) => {
    const s = reviewed(id);
    const anime = s.items[0];
    anime.rule = { frequency: 'weekly', raw: 'R/' + anchor + '/P7D', anchor, end: null };
    delete anime.networkAiring;
    expect(week(s, '2026-12-27T16:00:00Z')).toEqual([]);
    expect(week(s, '2027-01-03T16:00:00Z')).toEqual([new Date(Date.parse(skip) + 7 * 86400000).toISOString()]);
  });

  it('双周更只取消元旦当日，其他日期仍以原来的两档展开', () => {
    const s = reviewed(688204);
    expect(week(s, '2026-12-27T16:00:00Z')).not.toContain('2027-01-01T07:00:00.000Z');
    expect(week(s, '2027-01-03T16:00:00Z')).toEqual(['2027-01-04T07:00:00.000Z', '2027-01-08T07:00:00.000Z']);
  });

  it('跨年常规配信的末次确认即使在播名单提前撤掉也只展示一次', () => {
    const s = reviewed(664395);
    s.activeIds = [];
    expect(week(s, '2026-12-27T16:00:00Z')).toEqual(['2027-01-01T09:00:00.000Z']);
    expect(week(s, '2027-01-03T16:00:00Z')).toEqual([]);
  });
});

describe('来源优先级与截止依据', () => {
  const records = normalizeStreamingSchedulePage(`<title>2026年秋アニメ</title>
    <div id="autumn_tuesday"></div><p class="lead">10/6配信開始 以降12:00更新</p><h4>新作</h4>`).records;
  function catalog(platform: string, hour: number) {
    const first = '2026-10-06T0' + hour + ':00:00Z';
    const stream = { site: 'video', id: '1', begin: first, broadcast: 'R/' + first + '/P7D', end: '2026-12-22T03:00:00Z' };
    return normalizeCatalog({
      siteMeta: { video: { type: 'onair', title: platform, regions: ['JP'], urlTemplate: 'https://example.com/{{id}}' } },
      items: [{ title: '新作', type: 'tv', lang: 'ja', begin: first, sites: [{ site: 'bangumi', id: '1' }, stream] }],
    });
  }
  it('同一平台、同一配信档的官方周表缺少完结时间，不能清空独立网络截止日', () => {
    const updated = applyStreamingSchedules(catalog('U-NEXT', 3), records).items[0];
    expect(updated.rule.end).toBe('2026-12-22T03:00:00.000Z');
    expect(updated.networkAiring?.rule.end).toBe(updated.rule.end);
  });
  it('不同平台、改档或官方另有截止日，不得套用旧周期截止日', () => {
    for (const base of [catalog('其他平台', 3), catalog('U-NEXT', 5)]) {
      expect(applyStreamingSchedules(base, records).items[0].rule.end).toBeNull();
    }
    const changed = structuredClone(records);
    changed[0].rule.end = '2026-12-29T03:00:00.000Z';
    expect(applyStreamingSchedules(catalog('U-NEXT', 3), changed).items[0].rule.end).toBe(changed[0].rule.end);
  });

  it('排期已核实后只保留内部诊断，独立异常仍可见', () => {
    const s = reviewed(537738);
    const diagnostics = [
      'bgm:537738 旧平台 的周期疑似来自共用播放页的旧季，未采用。',
      '来源冲突：作品（bgm:537738）采用官方网络排期；原平台 https://example.com/old。',
      '重复或冲突ID：bgm:10，保留首条',
    ];
    const result = timedCatalog(s, diagnostics, Date.parse('2026-12-28T00:00:00Z'));
    expect(result.snapshot.warnings).toEqual([diagnostics[2]]);
    expect(diagnostics).toHaveLength(3);
  });
  it('在播作品没有可替代的有效周期且未经人工核实，仍提示异常', () => {
    const s = reviewed(537738);
    const unverified = { ...s, overrides: empty };
    delete unverified.items[0].networkAiring;
    delete unverified.items[0].scheduleSource;
    const missing = 'bgm:537738 旧平台 的周期疑似来自共用播放页的旧季，未采用。';
    const result = timedCatalog(unverified, [missing], Date.parse('2026-12-28T00:00:00Z'));
    expect(result.snapshot.warnings).toContain(missing);
    expect(result.snapshot.warnings.some(text => text.includes('已有结束日期'))).toBe(true);
  });
});
