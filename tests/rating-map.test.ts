import { describe, expect, it } from 'vitest';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeCatalog } from '../server/normalize.js';
import { applyRatingMap, buildRatingMap } from '../server/rating-map.js';
import { normalizeRatingLinks } from '../server/rating-links.js';
import { importLocalCatalog } from '../server/sqlite/import.js';
import { AnimeService } from '../server/service.js';
import { rawCalendar, rawCatalog } from './fixtures.js';
import type { Anime } from '../shared/types.js';

const item = normalizeCatalog(rawCatalog).items[0]!;
const row = { bgm_id: '1', mal_id: '12', anilist_id: '34', date: '2026-10' };
const pair = { idAL: 34, idMal: 12, type: 'TV', titles: { native: 'テスト の旅' } };
const ids = { mal: 12, aniList: 34 };

describe('外站评分编号校验', () => {
  it('哈萨维两部电影分别使用独立的 Filmarks 页面，第二部可直接找到四站', async () => {
    const links = normalizeRatingLinks(JSON.parse(await readFile(new URL('../data/rating-links.json', import.meta.url), 'utf8')));
    expect(links.get('bgm:243429')?.filmarks).toEqual({ movieId: 82593 });
    expect(links.get('bgm:243430')).toMatchObject({ mal: { id: 38716 }, aniList: { id: 113971 }, filmarks: { movieId: 100617 } });
  });
  it('支持双向 idMal 关联，缺两站时必须有 Bangumi ID 证据', () => {
    for (const anchor of [{ mal: 12 }, { aniList: 34 }]) {
      const source = { ...item, externalIds: anchor };
      expect(buildRatingMap([source], [], [pair]).rows).toMatchObject([{ ...ids }]);
    }
    expect(buildRatingMap([item], [], [pair]).rows).toEqual([]);
    expect(buildRatingMap([item], [{ ...row, mal_id: undefined }], [pair]).rows).toMatchObject([ids]);
  });
  it.each([
    ['tv', undefined, 'TV_SHORT'], ['web', undefined, 'ONA'], ['movie', undefined, 'MOVIE'],
    ['ova', undefined, 'OVA'], ['ova', 'oad', 'OVA'], ['tv', 'special', 'SPECIAL'],
  ] as const)('核对作品类别 %s / %s', (type, edition, format) => {
    const source = { ...item, type, edition };
    const map = buildRatingMap([source], [row], [{ ...pair, type: format }]);
    const items: Anime[] = [source];
    applyRatingMap(items, map.rows, new Map());
    expect(items[0]?.externalIds).toEqual(ids);
    expect(source.externalIds).toBeUndefined();
  });
  it('只对已核对编号的电影兼容日文电影前缀，不省略篇名和序号', () => {
    const film = { ...item, type: 'movie' as const, originalTitle: '劇場版 テストの旅 〜第1章〜' };
    const match = (native: string) => buildRatingMap([film], [row], [{ ...pair, type: 'MOVIE', titles: { native } }]).rows;
    expect(match('テストの旅 ~第1章~')).toHaveLength(1);
    expect(match('映画 テストの旅 〜第1章〜')).toHaveLength(1);
    expect(match('映画 テストの旅 〜第2章〜')).toHaveLength(0);
    expect(match('テストの旅')).toHaveLength(0);
    expect(buildRatingMap([item], [row], [{ ...pair, titles: { native: '劇場版 テストの旅' } }]).rows).toEqual([]);
  });
  it('拒绝同名异版、同系列续篇、无效编号、编号冲突和一对多的来源', () => {
    for (const bad of [{ type: 'MOVIE' }, { titles: { native: 'テストの旅 2' } }, { idMal: 3 }, { idAL: 0 }]) {
      expect(buildRatingMap([item], [row], [{ ...pair, ...bad }]).rows).toEqual([]);
    }
    for (const table of [[{ ...row, date: '2022-07' }], [{ ...row, mal_id: '12a' }], [row, { ...row, bgm_id: '2' }]]) {
      expect(buildRatingMap([item], table, [pair]).rows).toEqual([]);
    }
    expect(buildRatingMap([item], [row], [pair, { ...pair, idAL: 35 }]).rows).toEqual([]);
    expect(buildRatingMap([{ ...item, externalIds: { mal: 98 } }], [row], [pair]).rows).toEqual([]);
  });
  it('重新发布时尊重人工排除、已有编号、作品身份及其他作品的占用', () => {
    const { rows } = buildRatingMap([item], [row], [pair]);
    expect(rows).toHaveLength(1);
    const items = [item];
    applyRatingMap(items, rows, new Map([[item.id, { exclude: { mal: 12 } }]]));
    expect(items[0]?.externalIds).toBeUndefined();
    for (const changed of [{ ...item, externalIds: { mal: 42 } }, { ...item, originalTitle: 'テストの旅 2' }, item]) {
      const batch = changed === item ? [item, { ...item, id: 'bgm:2', bangumiId: 2, externalIds: { mal: 12 } }] : [changed];
      applyRatingMap(batch, rows, new Map());
      expect(batch[0]).toEqual(changed);
    }
  });
});

it('后台补齐不阻塞刷新，SQLite 重开仍可用，失败保留上次关联并冷却', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'anime-rating-map-'));
  const now = new Date('2026-10-31T00:00:00Z');
  let loads = 0, fail = false;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const open = () => AnimeService.open({ directory, ratingMapping: true, now: () => now, fetcher: async url => {
    if (url.endsWith('/anime_map.json') || url.endsWith('/anime-full.json')) {
      loads++;
      await gate;
      return Response.json(fail ? [] : [url.endsWith('/anime_map.json') ? row : pair]);
    }
    return Response.json(url.includes('/calendar') ? rawCalendar : rawCatalog);
  } });
  let service = await open();
  try {
    await service.refresh();
    expect(service.item(item.id)?.externalIds).toBeUndefined();
    resume();
    await service.drain();
    expect(service.item(item.id)?.externalIds).toEqual(ids);
    expect(loads).toBe(2);
    service.close();
    await importLocalCatalog(directory, join(directory, 'overrides.json'), { now });
    service = await open();
    expect(service.item(item.id)?.externalIds).toEqual(ids);
    await service.refresh(); await service.drain();
    expect(loads).toBe(2);
    expect(service.item(item.id)?.externalIds).toEqual(ids);
    now.setUTCDate(now.getUTCDate() + 8);
    fail = true;
    await service.refresh(); await service.drain();
    expect(loads).toBeGreaterThan(2);
    expect(service.status().warnings.join('')).toContain('评分关联');
    const previous = loads;
    await service.refresh(); await service.drain();
    expect(loads).toBe(previous);
    expect(service.item(item.id)?.externalIds).toEqual(ids);
    now.setUTCHours(now.getUTCHours() + 7);
    fail = false;
    await service.refresh(); await service.drain();
    expect(loads).toBe(previous + 2);
    expect(service.status().warnings.join('')).not.toContain('评分关联');
    expect(service.item(item.id)?.externalIds).toEqual(ids);
  } finally {
    resume(); await service.drain(); service.close(); await rm(directory, { recursive: true, force: true });
  }
});
