import { describe, expect, it } from 'vitest';
import { normalizeCatalog, type DuplicateEntries } from '../server/normalize.js';
import { rawCatalog } from './fixtures.js';

const siteMeta = { ...rawCatalog.siteMeta,
  gamer: { title: '動畫瘋', type: 'onair', regions: ['TW'], urlTemplate: 'https://example.org/gamer/{{id}}' },
  danime: { title: 'dアニメ', type: 'onair', regions: ['JP'], urlTemplate: 'https://example.org/danime/{{id}}' },
};
const weekly = (begin: string) => ({ begin, broadcast: 'R/' + begin + '/P7D' });
const shared = { site: 'gamer', id: '133843', ...weekly('2024-12-31T14:00:00.000Z') };
const identity = { site: 'bangumi', id: '443831' };
const preview = {
  title: 'Fate/strange Fake', titleTranslate: { en: ['Preview title'] }, type: 'tv', lang: 'ja',
  officialSite: 'https://fate-strange-fake.com/', ...weekly('2024-12-31T16:00:00.000Z'), end: '2024-12-31T16:00:00.000Z',
  sites: [identity, shared, { ...shared, id: 'extra' }, { site: 'mal', id: '55830' }],
};
const series = {
  ...preview, title: 'Fate/strange Fake(TVシリーズ)', titleTranslate: { en: [preview.title], 'zh-Hans': ['命运-奇异赝品'] },
  ...weekly('2026-01-03T14:30:00.000Z'), end: '2026-03-28T15:00:00.000Z',
  sites: [identity, shared, { site: 'danime', id: '28628', ...weekly('2026-01-03T15:30:00.000Z') }],
};
const seasons = ['2016-04-11', '2017-02-01', '2022-01-31', '2022-01-31'].map((date, index) => ({
  title: 'インド版 忍者ハットリくん', type: 'tv', lang: 'ja', officialSite: '', begin: date + 'T16:00:00.000Z',
  titleTranslate: { 'zh-Hant': ['新 忍者哈特利 第' + '三四五六'[index] + '季'] },
  sites: [{ site: 'tmdb', id: 'tv/158198/season/' + (index + 3) }],
}));

describe('目录作品身份', () => {
  it('同一作品先行单集和正式周播只收录一次，平台、别名和外站关联保留，排期取正式播出', () => {
    for (const items of [[preview, series], [series, preview]]) {
      const duplicates: DuplicateEntries = new Map();
      const catalog = normalizeCatalog({ siteMeta, items }, [], duplicates);
      expect(catalog.items).toHaveLength(1);
      const item = catalog.items[0]!;
      expect(item).toMatchObject({
        id: 'bgm:443831', originalTitle: series.title, title: '命运-奇异赝品', begin: series.begin, season: '2026-1',
        broadcastRule: { anchor: series.begin, frequency: 'weekly', end: series.end },
        networkAiring: { platform: 'dアニメ' }, rule: { anchor: '2026-01-03T15:30:00.000Z', frequency: 'weekly' },
        externalIds: { mal: 55830 },
      });
      expect(item.aliases).toEqual(expect.arrayContaining([preview.title, 'Preview title']));
      expect(item.platforms.map(p => p.url).sort()).toEqual([
        'https://example.org/danime/28628', 'https://example.org/gamer/133843', 'https://example.org/gamer/extra',
      ]);
      expect(catalog.warnings).toEqual(['bgm:443831 巴哈姆特动画疯（台湾） 的周期疑似来自共用播放页的旧季，未采用。']);
      expect(duplicates.size).toBe(0);
    }
  });

  it('只有先行页残留的周期时不替正式周播推导网络更新', () => {
    const { items } = normalizeCatalog({ siteMeta, items: [preview, { ...series, sites: [identity] }] });
    expect(items[0]!.networkAiring).toBeUndefined();
    expect(items[0]!.platforms).toHaveLength(2);
    expect(items[0]!.broadcastRule.anchor).toBe(series.begin);
  });

  it('名称、官网不相符或两条都是完整周期时保留首条，冲突仍留档', () => {
    for (const first of [{ ...preview, title: '另一部作品' }, { ...preview, officialSite: 'https://example.com/other' },
      { ...preview, end: '2025-03-01T00:00:00Z' }]) {
      const duplicates: DuplicateEntries = new Map();
      const { items, warnings } = normalizeCatalog({ siteMeta, items: [first, series] }, [], duplicates);
      expect(items).toHaveLength(1);
      expect(items[0]!.begin).toBe(first.begin);
      expect(duplicates.get('bgm:443831')).toEqual([{ title: series.title, begin: series.begin }]);
      expect(warnings).toContain('重复或冲突ID：bgm:443831，保留首条');
    }
  });

  it('同名同站的 TMDB 分季使用不同稳定 ID，即使第五季与第六季同日，第三季沿用收藏 ID', () => {
    const catalog = normalizeCatalog({ siteMeta, items: seasons });
    expect(catalog.items).toHaveLength(4);
    expect(catalog.items[0]!.id).toBe('bd:0506a493d06fb4d240eac65d');
    expect(catalog.items.map(item => item.title)).toEqual(seasons.map(item => item.titleTranslate['zh-Hant'][0]));
    const ids = new Map(catalog.items.map(item => [item.title, item.id]));
    expect(new Set(ids.values()).size).toBe(4);
    for (const id of ids.values()) expect(id).toMatch(/^bd:[a-f0-9]{24}$/);
    const reverse = normalizeCatalog({ siteMeta, items: seasons.toReversed() });
    expect(new Map(reverse.items.map(item => [item.title, item.id]))).toEqual(ids);
    expect(catalog.warnings).toEqual([]);
  });

  it('同一季的重复记录、不同集号或无充分依据的同名不拆成新作品', () => {
    const row = seasons[0]!;
    for (const id of ['tv/158198/season/3', 'tv/158198/season/4/episode/1', 'tv/42/season/6', '']) {
      const { items, warnings } = normalizeCatalog({ siteMeta, items: [row, { ...row, sites: [{ site: 'tmdb', id }] }] });
      expect(items).toHaveLength(1);
      expect(warnings.join()).toContain('重复或冲突ID');
    }
  });

  it('暂缺第三季或补录更早季时旧收藏不转移，普通独立条目不改 ID', () => {
    const current = normalizeCatalog({ siteMeta, items: seasons }).items;
    const earlier = { ...seasons[0], sites: [{ site: 'tmdb', id: 'tv/158198/season/2' }], titleTranslate: {} };
    const later = { ...seasons[3], begin: '2023-01-01', titleTranslate: { 'zh-Hans': ['修改译名'] } };
    expect(normalizeCatalog({ siteMeta, items: [later] }).items[0]!.id).toBe(current[3]!.id);
    const expanded = normalizeCatalog({ siteMeta, items: [earlier, ...seasons] }).items;
    expect(expanded.slice(1)).toEqual(current);
    expect(expanded[0]!.id).not.toBe(current[0]!.id);
    const single = { ...earlier, title: '独立作品' };
    expect(normalizeCatalog({ siteMeta, items: [single] }).items[0]!.id)
      .toBe(normalizeCatalog({ siteMeta, items: [{ ...single, sites: [] }] }).items[0]!.id);
  });

  it('混入无法判定的分季记录时保留已知各季，避免原 ID 被其他作品抢占', () => {
    const ambiguous = { ...seasons[0], begin: '2024-01-01', sites: [{ site: 'tmdb', id: 'tv/42/season/1' }] };
    const current = normalizeCatalog({ siteMeta, items: seasons }).items;
    const result = normalizeCatalog({ siteMeta, items: [ambiguous, ...seasons] });
    expect(result.items).toEqual(current);
    expect(result.warnings.join()).toContain('重复或冲突ID');
  });

  it('未登记的同名作品也仅按相同节目下的完整分季路径区分，季号按照数值排序', () => {
    const row = (season: number) => ({ ...seasons[0], title: '另一部', titleTranslate: {},
      sites: [{ site: 'tmdb', id: 'tv/7/season/' + season }] });
    const original = normalizeCatalog({ siteMeta, items: [row(2)] }).items[0]!.id;
    const { items } = normalizeCatalog({ siteMeta, items: [row(10), row(2)] });
    expect(items.map(item => item.title)).toEqual(['另一部 第10季', '另一部 第2季']);
    expect(items[1]!.id).toBe(original);
    expect(items[0]!.id).not.toBe(original);
  });
});
