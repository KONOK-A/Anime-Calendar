import { describe, expect, it } from 'vitest';
import { expireRatings, retainUnavailableRatings, summarizeRatings, validProviderRating, validRatingSummary, type ProviderRating } from '../shared/scores.js';

const source = (provider: ProviderRating['provider'], score: number | null, maxScore: ProviderRating['maxScore'], votes: number | null = null): ProviderRating => ({ provider, score, maxScore, votes, url: null, fetchedAt: '2026-10-31T00:00:00Z', status: score === null ? 'unrated' : 'ready' });
describe('跨站评分摘要', () => {
  it('归档只在截止前回退，到期重算其他来源，同时间的在线分不受影响', () => {
    const online = { ...source('bangumi', 8, 10, 120), url: 'https://bgm.tv/subject/1' };
    const archiveUntil = Date.parse(online.fetchedAt!) + 14 * 86_400_000;
    const archive = { ...online, archiveUntil };
    const missing = summarizeRatings([{ ...online, score: null, votes: null, status: 'unavailable', fetchedAt: null }]);
    const previous = summarizeRatings([archive]);
    const fallback = retainUnavailableRatings(missing, previous, archiveUntil - 1);
    expect(fallback.score).toBe(8);
    expect(retainUnavailableRatings(missing, fallback, archiveUntil)).toBe(missing);
    expect(retainUnavailableRatings(missing, summarizeRatings([online]), archiveUntil).score).toBe(8);
    const mal = source('mal', 7, 10, 100);
    const expired = expireRatings(summarizeRatings([archive, mal]), archiveUntil);
    expect(expired).toMatchObject({ score: 7, count: 1, sources: [{ score: null, votes: null, fetchedAt: null }, mal] });
    expect(validRatingSummary(expired)).toBe(true);
    expect(validProviderRating({ ...mal, archiveUntil })).toBe(false);
    expect(validProviderRating({ ...archive, archiveUntil: 'tomorrow' })).toBe(false);
  });
  it('Filmarks 七天截止后不回填旧分，已过期标记也阻止浏览器用更旧的缓存复活分数', () => {
    const now = Date.parse('2026-11-07T00:00:00Z');
    const film = { ...source('filmarks', 4, 5, 45), url: 'https://filmarks.com/animes/1/2' };
    const previous = summarizeRatings([film]);
    const missing = summarizeRatings([{ ...film, status: 'unavailable', votes: null, score: null, fetchedAt: null }]);
    expect(retainUnavailableRatings(missing, previous, now - 1)).toMatchObject({ count: 1, score: 8 });
    const expired = retainUnavailableRatings(missing, previous, now);
    expect(expired).toMatchObject({ score: null, count: 0, sources: [{ expired: true, score: null, votes: null }] });
    expect(validRatingSummary(expired)).toBe(true);
    expect(retainUnavailableRatings(expired, previous, now - 1)).toBe(expired);
    expect(expireRatings(summarizeRatings([{ ...film, fetchedAt: null }]), now).count).toBe(0);
    expect(validProviderRating({ ...film, expired: true })).toBe(false);
  });
  it('历史评分在原始期限内可回退，禁止其它来源或无效期限扩大有效期', () => {
    const film = { ...source('filmarks', 4, 5, 45), url: 'https://filmarks.com/animes/1/2', validDays: 90 as const };
    const previous = summarizeRatings([film]);
    const deadline = Date.parse(film.fetchedAt!) + 90 * 86_400_000;
    const missing = summarizeRatings([{ ...film, status: 'unavailable', votes: null, score: null, fetchedAt: null }]);
    expect(retainUnavailableRatings(missing, previous, deadline - 1)).toMatchObject({ score: 8, count: 1 });
    expect(retainUnavailableRatings(missing, previous, deadline)).toMatchObject({ score: null, count: 0 });
    expect(validProviderRating({ ...film, validDays: 365 })).toBe(false);
    expect(validProviderRating({ ...source('mal', 8, 10), validDays: 90 })).toBe(false);
  });
  it('保留同源旧分与最新重试标记，不能将失联、换绑或确认无分的数据还原', () => {
    const item = { ...source('mal', 8.6, 10, 40), url: 'https://myanimelist.net/anime/1' };
    const previous = summarizeRatings([item]);
    const missing = { ...item, score: null, status: 'unavailable' as const, votes: null };
    const next = { ...summarizeRatings([missing], undefined, true), id: 'bgm:1', retryAfterMs: 900 };
    const fallback = retainUnavailableRatings(next, previous);
    expect(fallback).toMatchObject({ id: 'bgm:1', revalidating: true, retryAfterMs: 900, score: 8.6, count: 1, sources: [{ votes: 40, error: expect.any(String) }] });
    expect(validRatingSummary(fallback)).toBe(true);
    for (const unavailable of [{ ...missing, url: null }, { ...missing, url: 'https://myanimelist.net/anime/2' }, ...(['unlinked', 'unrated', 'disabled'] as const).map(status => ({ ...missing, status }))]) {
      const current = summarizeRatings([unavailable]);
      expect(retainUnavailableRatings(current, previous)).toBe(current);
    }
  });
  it('按人数加权后才四舍五入，未知人数保留原始分但不参与合分', () => {
    const result = summarizeRatings([source('bangumi', 7.7, 10, 50000), source('mal', 8.21, 10, 100), source('filmarks', 3.6, 5), source('anilist', 79, 100, 10)]);
    expect(result).toMatchObject({ score: 7.9, count: 3 });
    expect(result.sources[2]).toMatchObject({ score: 3.6, maxScore: 5, votes: null });
    expect(validRatingSummary(result)).toBe(true);
  });
  it('缺分和无效分数不当零分，也不重复计数同一来源', () => {
    expect(summarizeRatings([source('bangumi', 7.8, 10, 100), source('mal', null, 10), source('filmarks', 6, 5), source('bangumi', 9, 10)])).toMatchObject({ score: 7.8, count: 1 });
    expect(summarizeRatings([source('bangumi', null, 10)])).toMatchObject({ score: null, count: 0 });
  });
  it('拒绝异常分数、来源满分不匹配、不可信链接和伪造摘要', () => {
    expect(validProviderRating(source('mal', 8.2, 10))).toBe(true);
    for (const score of [0, -1, 11, NaN, Infinity]) expect(validProviderRating(source('mal', score, 10))).toBe(false);
    expect(validProviderRating(source('filmarks', 4, 10))).toBe(false);
    expect(validProviderRating({ ...source('mal', 8, 10), url: 'javascript:alert(1)' })).toBe(false);
    expect(validProviderRating({ ...source('mal', 8, 10), url: 'https://evil.invalid/anime/1' })).toBe(false);
    expect(validProviderRating(source('mal', 8, 10, -1))).toBe(false);
    expect(validRatingSummary({ ...summarizeRatings([source('mal', 8, 10)]), count: 2 })).toBe(false);
  });
});
