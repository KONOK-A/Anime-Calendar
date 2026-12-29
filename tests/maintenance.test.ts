import { afterEach, describe, expect, it, vi } from 'vitest';
import { ratingRefreshAt } from '../server/rating-maintenance.js';
import { startCatalogMaintenance } from '../server/maintenance.js';

afterEach(() => vi.useRealTimers());

describe('常驻服务基础数据维护', () => {
  it('评分维护低频单发，停止时清理定时器', async () => {
    vi.useFakeTimers();
    const service = { needsRefresh: () => false, refresh: vi.fn(), maintainRatings: vi.fn(async () => {}) };
    const stop = startCatalogMaintenance(service);
    expect(service.maintainRatings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.maintainRatings.mock.calls.length).toBeGreaterThan(0);
    expect(service.maintainRatings.mock.calls.length).toBeLessThanOrEqual(12);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('每15分钟检查过期状态，不为未过期来源发送刷新', async () => {
    vi.useFakeTimers();
    const service = { needsRefresh: vi.fn(() => false), refresh: vi.fn(async () => {}) };
    const stop = startCatalogMaintenance(service);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(service.needsRefresh).toHaveBeenCalledTimes(1);
    expect(service.refresh).not.toHaveBeenCalled();
    service.needsRefresh.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(service.refresh).toHaveBeenCalledTimes(1);
    stop();
  });
  it('停止后不再检查或刷新，不保留活动定时器', async () => {
    vi.useFakeTimers();
    const service = { needsRefresh: vi.fn(() => true), refresh: vi.fn(async () => {}) };
    const stop = startCatalogMaintenance(service);
    stop();
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    expect(service.needsRefresh).not.toHaveBeenCalled();
    expect(service.refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('外站评分刷新周期', () => {
  const at = Date.parse('2026-10-31T00:00:00Z'), day = 86_400_000;
  const item = { id: 'bgm:1', bangumiId: 1, begin: '2010-01-01', type: 'tv' as const };
  it('放送中每天更新，结束时间取网络和电视中较晚的一个，按周年切换周期', () => {
    const rule = (end: string) => ({ frequency: 'weekly' as const, raw: '', anchor: null, end });
    expect(ratingRefreshAt(item, true, at)).toBe(at + day);
    expect(ratingRefreshAt({ ...item, rule: rule('2027-01-01') }, false, at)).toBe(at + day);
    expect(ratingRefreshAt({ ...item, rule: rule('2023-01-01'), broadcastRule: rule('2026-10-10') }, false, at)).toBe(at + 7 * day);
    expect(ratingRefreshAt({ ...item, begin: '2025-10-31' }, false, at)).toBe(at + 30 * day);
    expect(ratingRefreshAt({ ...item, begin: '2021-10-31' }, false, at)).toBe(at + 60 * day);
  });
  it('未知完结日的新连载按日维护，单部电影按周，首映前的无分记录最迟首映时重查', () => {
    const recent = { ...item, begin: '2026-10-20' };
    expect(ratingRefreshAt(recent, false, at)).toBe(at + day);
    expect(ratingRefreshAt({ ...recent, type: 'movie' }, false, at)).toBe(at + 7 * day);
    expect(ratingRefreshAt({ ...item, begin: '2026-10-31T06:00:00Z' }, false, at)).toBe(at + day / 4);
  });
});
