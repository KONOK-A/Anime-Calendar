import { ratingMatchesItem } from '../src/season-ratings.js';
import { resolveRatingSummary } from '../src/rating-display.js';
import { describe, expect, it } from 'vitest';
import { expireRatings, retainUnavailableRatings, scales, summarizeRatings, validRatingSummary, type ProviderRating, type RatingProvider } from '../shared/scores.js';

const at = '2026-10-01T00:00:00.000Z';
const row = (provider: RatingProvider, score: number, votes: number | null): ProviderRating => ({
  provider, score, votes, maxScore: scales[provider], fetchedAt: at, status: 'ready', url: null,
});
const bgm = (score: number, votes: number) => row('bangumi', score, votes);
const mal = (score: number, votes: number) => row('mal', score, votes);

describe('番时记综合评分 V1.0', () => {
  it('按站点判断门槛，少量票数不累加，未知人数仅保留原始分', () => {
    const rows = [bgm(10, 9), mal(9, 9), row('anilist', 80, null)];
    const summary = summarizeRatings(rows, '2026-4');
    expect(summary).toMatchObject({ score: null, count: 0, insufficient: true, sources: rows });
    expect(validRatingSummary(summary)).toBe(true);
    expect(validRatingSummary({ ...summary, score: 9, count: 3 })).toBe(false);
    expect(summarizeRatings([mal(8.55, 10), row('anilist', 40, null)])).toMatchObject({ score: 8.6, count: 1 });
    expect(summarizeRatings([row('filmarks', 3.6, 10)])).toMatchObject({ score: 7.2, count: 1 });
    expect(summarizeRatings([row('anilist', 95, null)]).score).toBeNull();
    expect(summarizeRatings([]).insufficient).toBeFalsy();
  });

  it('拒绝复用缺少季度或来自其他季度的多站结果', () => {
    const item = { id: 'bgm:1', season: '2026-4' };
    const sources = [bgm(6, 100), mal(8, 100)];
    expect(ratingMatchesItem(summarizeRatings(sources), item)).toBe(false);
    expect(ratingMatchesItem(summarizeRatings(sources, '2008-1'), item)).toBe(false);
    expect(ratingMatchesItem(summarizeRatings(sources, item.season), item)).toBe(true);
  });

  it('真实样本覆盖极小样本、不同年代和校正上限', () => {
    expect(summarizeRatings([bgm(1, 1), mal(6.18, 141)], '2008-2').score).toBe(6.2);
    expect(summarizeRatings([bgm(5, 25), row('filmarks', 3.8, 4)], '2026-4').score).toBe(5.2);
    expect(summarizeRatings([bgm(8.5, 37272), mal(9.24, 964127), row('filmarks', 4.3, 4627), row('anilist', 90, 220792)], '2023-4').score).toBe(8.8);
    const pair = [bgm(6, 100), mal(8, 100)];
    expect(summarizeRatings(pair, '1999-1').score).toBe(7.1);
    expect(summarizeRatings(pair, '2017-3').score).toBe(7.2);
    expect(summarizeRatings(pair, '2025-1').score).toBe(7.3);
    expect(summarizeRatings(pair, '2030-3').score).toBe(7.3);
    expect(summarizeRatings([bgm(7, 20), mal(7, 30)], '2026-4').score).toBe(7);
    expect(summarizeRatings([bgm(7, 100), mal(7.2, 100)], '2026-4').score).toBe(7.2);
  });

  it('临时的低样本摘要不会盖住先到的可用详情，也不会用低样本详情抬高分数', () => {
    const url = 'https://bgm.tv/subject/1';
    const live = summarizeRatings([{ ...bgm(6, 20), url, status: 'unavailable', votes: null, score: null }, mal(10, 1)], '2026-4', true);
    expect(live.insufficient).toBe(true);
    const ready = resolveRatingSummary(undefined, live, { score: 6, total: 100, rank: null }, url, at)!;
    expect(ready.score).toBe(6);
    expect(ready.insufficient).toBeFalsy();
    expect(validRatingSummary(ready)).toBe(true);
    expect(resolveRatingSummary(undefined, null, { score: 10, total: 1, rank: null }, url, at))
      .toMatchObject({ score: null, insufficient: true });
  });

  it('校正后仍落在有效来源范围内，固定人数时提高任一来源分数不会降分', () => {
    for (const season of ['2000-1', '2017-3', '2026-4']) {
      for (const votes of [1, 9, 10, 30, 1000]) {
        let last = 0;
        for (let n = 1; n <= 100; n++) {
          const score = summarizeRatings([bgm(n / 10, votes), mal(7, 100), row('filmarks', 4, 10)], season).score!;
          expect(score).toBeGreaterThanOrEqual(Math.max(last, Math.min(n / 10, 7)));
          expect(score).toBeLessThanOrEqual(Math.max(n / 10, 8));
          last = score;
        }
      }
    }
  });

  it('过期与暂时失败保留季度并重新核算人数和来源', () => {
    const film = { ...row('filmarks', 3, 100), url: 'https://filmarks.com/animes/1/1' };
    const other = [bgm(6, 100), mal(8, 100)];
    const full = summarizeRatings([...other, film], '2026-4');
    const cutoff = Date.parse(at) + 7 * 86400_000;
    expect(expireRatings(full, cutoff)).toMatchObject({ score: 7.3, count: 2, season: '2026-4' });
    const tiny = summarizeRatings([bgm(10, 1), film], '2026-4');
    expect(expireRatings(tiny, cutoff)).toMatchObject({ score: null, insufficient: true });
    const failed = summarizeRatings([bgm(10, 1), { ...film, score: null, votes: null, status: 'unavailable' }], '2026-4');
    const retained = retainUnavailableRatings(failed, tiny, cutoff - 1);
    expect(retained.score).toBe(tiny.score);
    expect(retained.insufficient).toBeFalsy();
    expect(validRatingSummary(retained)).toBe(true);
  });
});
