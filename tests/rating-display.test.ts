import { describe, expect, it } from 'vitest';
import { ratingCaption, ratingSourceRows, resolveRatingSummary } from '../src/rating-display';
import type { RatingSummary } from '../shared/scores';

const summary: RatingSummary = { season: '2026-4', score: 8.4, count: 3, fetchedAt: '2026-10-30T00:00:00Z', sources: [
  { provider: 'bangumi', score: 8, maxScore: 10, votes: 1234, url: 'https://bgm.tv/subject/1', fetchedAt: null, status: 'ready' },
  { provider: 'mal', score: 8.2, maxScore: 10, votes: 2345, url: 'https://myanimelist.net/anime/1', fetchedAt: null, status: 'ready' },
  { provider: 'filmarks', score: 4.2, maxScore: 5, votes: null, url: 'https://filmarks.com/animes/1/1', fetchedAt: null, status: 'ready' },
  { provider: 'anilist', score: 86, maxScore: 100, votes: 3456, url: 'https://anilist.co/anime/1', fetchedAt: null, status: 'ready' },
] };

describe('跨页面评分展示', () => {
  it('其余站点未匹配时，稳定的单站评分也标明唯一来源', () => {
    const only: RatingSummary = { ...summary, count: 1, score: 8, sources: summary.sources.map((row, index) =>
      index ? { ...row, status: 'unlinked', score: null, votes: null, url: null } : row) };
    expect(ratingCaption(only)).toBe('Bangumi 评分');
    expect(ratingCaption(summary)).toBe('综合评分');
  });
  it('Filmarks 短时回退说明上次更新时间，到期后不再展示日期、分数或人数', () => {
    const film = { ...summary.sources[2]!, fetchedAt: '2026-10-30T18:00:00Z', error: '暂时不可用' };
    const cached = ratingSourceRows({ ...summary, sources: [film] })[2]!;
    expect(cached.note).toMatch(/10月31日.*7 天/);
    const historical = { ...film, validDays: 180 as const };
    expect(ratingSourceRows({ ...summary, sources: [historical] })[2]!.note).toContain('180 天');
    const expired = ratingSourceRows({ ...summary, sources: [
      { ...historical, fetchedAt: null, expired: true, score: null, votes: null, status: 'unavailable' },
    ] })[2]!;
    expect(expired.note).toContain('180 天');
    expect(expired).toMatchObject({ scoreLabel: '已过期', votesLabel: '未计入综合分', url: film.url });
  });
  it('等待外站队列期间可显示先到的详情分，保留其他站点状态，不覆盖已确认无分', () => {
    const url = 'https://bgm.tv/subject/1', rating = { score: 7.8, total: 20, rank: null };
    const pending: RatingSummary = { score: null, count: 0, fetchedAt: null, revalidating: true, confirmAfterMs: 20_000,
      sources: summary.sources.map(row => ({ ...row, score: null, votes: null, status: 'unavailable' })) };
    const early = resolveRatingSummary(undefined, pending, rating, url, summary.fetchedAt);
    expect(early).toMatchObject({ score: 7.8, count: 1, revalidating: true });
    expect(early?.sources.slice(1)).toEqual(pending.sources.slice(1));
    expect(resolveRatingSummary(undefined, pending, rating, 'https://bgm.tv/subject/2', summary.fetchedAt)?.score).toBeNull();
    pending.sources[0]!.status = 'unrated';
    expect(resolveRatingSummary(undefined, pending, rating, url, summary.fetchedAt)?.score).toBeNull();
  });
  it('目录快照优先于后来到达的实时分，显式空快照也不能被旧分覆盖', () => {
    const live = { ...summary, score: 7.5 };
    expect(resolveRatingSummary(summary, live, { score: 7.8, total: 20, rank: null }, 'https://bgm.tv/subject/1', null)?.score).toBe(8.4);
    expect(resolveRatingSummary(null, live, { score: 7.8, total: 20, rank: null }, 'https://bgm.tv/subject/1', null)).toBeNull();
  });

  it('摘要未到时仅用真实的 Bangumi 旧评分，不能伪造四站来源', () => {
    const fallback = resolveRatingSummary(undefined, undefined, { score: 7.8, total: 1234, rank: 321 }, 'https://bgm.tv/subject/1', '2026-10-30T00:00:00Z');
    expect(fallback?.score).toBe(7.8);
    expect(fallback?.count).toBe(1);
    expect(fallback?.sources.map(source => source.provider)).toEqual(['bangumi']);
    expect(ratingCaption(fallback)).toBe('Bangumi 评分');
    expect(resolveRatingSummary(undefined, undefined, null, 'https://bgm.tv/subject/1', null)).toBeNull();
    expect(resolveRatingSummary(undefined, summary, { score: 7.8, total: 20, rank: null }, 'https://bgm.tv/subject/1', null)?.score).toBe(8.4);
  });

  it('只有单站临时分时说明来源，加载失败后缺失行不再停在加载中', () => {
    const pending: RatingSummary = { ...summary, score: 8, count: 1, revalidating: true, sources: [
      summary.sources[0]!, { ...summary.sources[1]!, score: null, status: 'unavailable' },
    ] };
    expect(ratingCaption(pending)).toBe('Bangumi 评分');
    expect(ratingCaption(summary)).toBe('综合评分');
    expect(ratingSourceRows(pending, true)[1]?.scoreLabel).toBe('加载中');
    expect(ratingSourceRows(pending, false).map(row => row.scoreLabel)).toEqual(['8.0 / 10', '暂不可用', '暂不可用', '暂不可用']);
    expect(ratingSourceRows(null, false).every(row => row.scoreLabel === '暂不可用')).toBe(true);
  });

  it('保留四站原始量纲和独立评分人数，Filmarks 没有评分人数时保持缺失', () => {
    const rows = ratingSourceRows(summary);
    expect(rows.map(row => [row.provider, row.scoreLabel, row.votesLabel])).toEqual([
      ['bangumi', '8.0 / 10', '1,234 人评分'],
      ['mal', '8.2 / 10', '2,345 人评分'],
      ['filmarks', '4.2 / 5', '人数未知'],
      ['anilist', '86 / 100', '3,456 人评分'],
    ]);
  });

  it('Filmarks评分人数按实际数值显示，保留自己的五分制', () => {
    const rows = ratingSourceRows({ ...summary, sources: [{ ...summary.sources[2]!, votes: 1234 }] });
    expect(rows[2]?.scoreLabel).toBe('4.2 / 5');
    expect(rows[2]?.votesLabel).toBe('1,234 人评分');
  });

  it('缺源仍保留四站位置，disabled 与故障不同，0 人不等于未知人数', () => {
    const rows = ratingSourceRows({ score: null, count: 0, fetchedAt: null, sources: [
      { ...summary.sources[0]!, score: null, votes: 0, status: 'unrated' },
      { ...summary.sources[3]!, score: null, votes: null, status: 'disabled' },
    ] });
    expect(rows).toHaveLength(4);
    expect(rows[0]?.scoreLabel).toBe('暂无评分');
    expect(rows[0]?.votesLabel).toBe('0 人评分');
    expect(rows[1]?.scoreLabel).toBe('加载中');
    expect(rows[3]?.scoreLabel).toBe('未启用');
    expect(rows[3]?.note).toContain('AniList');
    expect(ratingSourceRows(null).every(row => row.score === null)).toBe(true);
  });

  it('来源分数保留原始小数，不把 MAL 和 Filmarks 的精度裁成综合分精度', () => {
    const rows = ratingSourceRows({ ...summary, sources: [
      { ...summary.sources[1]!, score: 8.23 },
      { ...summary.sources[2]!, score: 4.18 },
    ] });
    expect(rows[1]?.scoreLabel).toBe('8.23 / 10');
    expect(rows[2]?.scoreLabel).toBe('4.18 / 5');
  });
});
