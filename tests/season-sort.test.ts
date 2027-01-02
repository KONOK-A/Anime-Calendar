import { describe, expect, it } from 'vitest';
import { matchingTitles } from '../server/catalog-search';
import { sortSeasonAnime } from '../src/season-sort';
import type { Anime, AnimeRating } from '../shared/types';
import { summarizeRatings } from '../shared/scores';
import { createCatalogMatcher, createWorkMatcher, indexWorkTitles, normalizeSearchTitle } from '../shared/catalog-search';
const items = Array.from({ length: 25 }, (_, index) => ({ id: `bgm:${index + 1}`, begin: `2026-10-${String(index + 1).padStart(2, '0')}` }) as Anime);
const rating = (score: number): AnimeRating => ({ score, total: 20, rank: null });
describe('季度目录排序', () => {
  it('首播与同分时依卡片网络日期排序，未知网络首播回退原播，显示时区影响跨日顺序', () => {
    const network = { ...items[0]!, networkAiring: { begin: '2026-10-02T15:30:00Z' } } as Anime;
    const fallback = { ...items[1]!, networkAiring: { begin: '' } } as Anime;
    const unknown = { ...items[2]!, begin: '' };
    for (const sort of ['premiere', 'rating'] as const) {
      expect(sortSeasonAnime([unknown, fallback, network], sort, new Map()).map(x => x.id)).toEqual(['bgm:1', 'bgm:2', 'bgm:3']);
      expect(sortSeasonAnime([network, fallback, unknown], sort, new Map(), 'Asia/Tokyo').map(x => x.id)).toEqual(['bgm:2', 'bgm:1', 'bgm:3']);
    }
  });
  it('评分先对整季度排序，再分页；最高分即使原在第二页也进入第一页', () => {
    const scores = new Map(items.map((anime, index) => [anime.id, rating(index === 24 ? 9.9 : 6)]));
    expect(sortSeasonAnime(items, 'rating', scores).slice(0, 24)[0]!.id).toBe('bgm:25');
    expect(items[0]!.id).toBe('bgm:1');
  });
  it('无评分、零投票及无效分数放末尾，同分按首播和ID稳定排序', () => {
    const scores = new Map<string, AnimeRating | null>([['bgm:1', null], ['bgm:2', rating(8)], ['bgm:3', rating(8)], ['bgm:4', { ...rating(9), total: 0 }], ['bgm:5', rating(NaN)]]);
    expect(sortSeasonAnime(items.slice(0, 5), 'rating', scores).map(anime => anime.id)).toEqual(['bgm:2', 'bgm:3', 'bgm:1', 'bgm:4', 'bgm:5']);
  });
  it('默认首播顺序不受评分影响，重复首播时间按ID', () => {
    const list = [{ ...items[0]!, id: 'bgm:2' }, { ...items[0]!, id: 'bgm:1' }];
    expect(sortSeasonAnime(list, 'premiere', new Map([['bgm:2', rating(10)]])).map(anime => anime.id)).toEqual(['bgm:1', 'bgm:2']);
  });
  it('综合分按换算结果排序，未知评分人数不参与排名，低样本单站原始分也排在有效分之后', () => {
    const scores = new Map([['bgm:2', summarizeRatings([{ provider: 'filmarks', score: 4.4, maxScore: 5, votes: null, url: null, fetchedAt: null, status: 'ready' }])], ['bgm:1', summarizeRatings([{ provider: 'bangumi', score: 8, maxScore: 10, votes: 10, url: null, fetchedAt: null, status: 'ready' }])]]);
    expect(scores.get('bgm:2')?.sources[0]?.score).toBe(4.4);
    expect(sortSeasonAnime(items.slice(0, 3), 'rating', scores).map(anime => anime.id)).toEqual(['bgm:1', 'bgm:2', 'bgm:3']);
    const single = new Map([['bgm:1', { ...rating(10), total: 9 }], ['bgm:2', rating(6)]]);
    expect(sortSeasonAnime(items.slice(0, 2), 'rating', single)[0].id).toBe('bgm:2');
  });
});

describe('全站、追番和季度共用标题匹配', () => {
  const work = (title: string, aliases: string[] = []): Anime => ({
    ...items[0]!, title, originalTitle: title, type: 'tv', aliases, season: '2026-4',
  });

  it('对标题、原名和别名容忍常见装饰与不可见字符，不合并不同别名', () => {
    for (const [title, query] of [
      ['恋とプロデューサー～EVOL×LOVE～', '恋とプロデューサー～EVOL×LOVE～'],
      ['恋とプロデューサー～EVOL×LOVE～', '恋とプロデューサー EVOLxLOVE'],
      ['安倍桥魔法☆商店街', '安倍桥魔法商店街'], ['摇曳露营△ 第二季', '摇曳露营第二季'],
      ['Candy☆Boy OVA', 'CandyBoy OVA'], ['少女歌剧', '少女☆歌剧'], ['七色♥旋律♪', '七色♡旋律'],
      ['旅途～归来～', '旅途归来'], ['旅途～归来～', '旅途〜归来'], ['星\u200b之\u034f旅', '星之旅'],
      ['You`re Under Arrest', "You're Under Arrest"], ['IS ＜学园＞ 2', 'IS学园2'],
      ['妖狐×仆SS', '妖狐仆SS'], ['妖狐×仆SS', '妖狐x仆SS'], ['HUNTER×HUNTER', 'Hunter X Hunter'],
    ]) {
      expect(matchingTitles([work(title)], query), title).toHaveLength(1);
    }
    expect(matchingTitles([work('无关', ['少女☆甲', '乙☆歌剧'])], '少女 歌剧')).toHaveLength(0);
    expect(matchingTitles([work('星☆旅', ['旧~星☆旅'])], '旧星旅')).toHaveLength(1);
  });

  it('同等级先匹配原样标题，保留有意义的符号和作品形式边界', () => {
    const titles = [work('剧场版 星旅'), work('星旅前传'), work('星☆旅'), work('星旅')];
    expect(matchingTitles(titles, '星旅').map(x => x.title)).toEqual(['星旅', '星☆旅', '星旅前传', '剧场版 星旅']);
    expect(matchingTitles(titles, '星☆旅')[0]?.title).toBe('星☆旅');
    expect(matchingTitles(titles, '☆').map(x => x.title)).toEqual(['星☆旅']);
    for (const [title, query] of [['BLOOD', 'BLOOD+'], ['星旅', '星∞旅'], ['东京食尸鬼√A', '东京食尸鬼A'],
      ['3×3 EYES', '33eyes'], ['DD 北斗神拳', 'D×D'], ['星旅', '星☆'], ['妖狐×仆SS', 'x'], ['星☆旅 ROAD', '星旅 OAD'], ['星☆旅 SPY', '星旅 SP']]) {
      expect(matchingTitles([work(title)], query), query).toHaveLength(0);
    }
    expect(matchingTitles([{ ...work('星☆旅'), type: 'movie' }], '星旅剧场版')).toHaveLength(1);
    expect(normalizeSearchTitle('星☆旅')).not.toEqual(normalizeSearchTitle('星旅'));
  });

  it('重复关键词要在同一个名称中出现足够次数', () => {
    const titles = [work('Hunter'), work('City Hunter'), work('Hunter and Hunter'), work('HUNTER×HUNTER')];
    expect(matchingTitles(titles, 'hunter hunter').map(x => x.title)).toEqual(['HUNTER×HUNTER', 'Hunter and Hunter']);
  });

  it('缩写命中对应作品形式和独立标题词，不误中英文单词的局部字母', () => {
    function matches(query: string, title: string, fields: Partial<Anime> = {}) {
      const work = { ...items[0]!, title, originalTitle: title, type: 'tv' as const, aliases: [], ...fields };
      return createWorkMatcher(query)(indexWorkTitles([title, ...work.aliases]), work) >= 0;
    }
    expect(matches('OAD', 'RELOADED')).toBe(false);
    expect(matches('OVA', 'Nova')).toBe(false);
    expect(matches('SP', 'SPY FAMILY')).toBe(false);
    expect(matches('OAD', '星旅', {type:'ova', edition:'oad'})).toBe(true);
    expect(matches('ＯＶＡ', '星旅', {type:'ova'})).toBe(true);
    expect(matches('sp', '星旅', {edition:'special'})).toBe(true);
    expect(matches('星旅 SP', '星旅', {edition:'special'})).toBe(true);
    expect(matches('星旅 OAD','星旅 ROAD')).toBe(false);
    expect(matches('OVA', '星旅', {aliases:['Star OVA Vol. 2']})).toBe(true);
    expect(matches('SPY', 'SPY FAMILY')).toBe(true);
    expect(matches('ROAD', 'CROSSROAD')).toBe(true);
  });
  it('忽略标点、空格、全角与大小写，允许同一标题内多个分词', () => {
    const names = ['魔法少女育成计划 restart', '魔法少女育成計画restart'].map(normalizeSearchTitle);
    for (const query of ['魔法少女育成计划restart', '魔法少女 · 育成计划 ＲＥＳＴＡＲＴ', '少女 計画', 'restart 魔法']) {
      expect(createCatalogMatcher(query)(names)).toBeGreaterThanOrEqual(0);
    }
    expect(createCatalogMatcher('作品 别名')(['无关作品', '另一个别名'])).toBe(-1);
    expect(createCatalogMatcher('……')(names)).toBe(-1);
  });
  it('排序优先精确匹配，其次是前缀、连续片段、分词', () => {
    const rank = createCatalogMatcher('星 旅');
    expect(['星旅', '星旅第二季', '我的星旅', '星之旅', '眼镜'].map(name => rank([normalizeSearchTitle(name)]))).toEqual([0, 1, 2, 3, -1]);
  });
});
