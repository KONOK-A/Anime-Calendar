import type { DatabaseSync } from 'node:sqlite';
import { readResource, writeResource, type CachedResource } from './sqlite/detail-cache.js';
import { UpstreamClient, UpstreamError } from './upstream.js';

export interface ResourceValue<T> { data: T | null; fetchedAt: string | null; error: string | null; errorSource?: 'upstream' | 'persistence'; revalidating: boolean }
interface PendingResource<T> { task: Promise<ResourceValue<T>>; cached: CachedResource<T> | null }

export class ResourceCache {
  private readonly pending = new Map<string, PendingResource<unknown>>();
  private readonly failures = new Map<string, { until: number; error: string }>();
  constructor(private readonly db: DatabaseSync, private readonly upstream: UpstreamClient, private readonly now: () => Date) {}
  read<T>(key: string) {
    return readResource<T>(this.db, key, this.now().getTime());
  }
  async get<T>(key: string, url: string, validate: (raw: unknown) => T, wait = false): Promise<ResourceValue<T>> {
    const existing = this.pending.get(key) as PendingResource<T> | undefined;
    if (existing) {
      if (wait || !existing.cached) {
        this.upstream.promote(url);
        return existing.task;
      }
      return { ...existing.cached, error: null, revalidating: true };
    }
    const cached = this.read<T>(key);
    const fallback = { data: cached?.data ?? null, fetchedAt: cached?.fetchedAt ?? null, error: null, revalidating: false };
    if (cached && this.now().getTime() - Date.parse(cached.fetchedAt) < 24 * 3_600_000) return fallback;
    const failure = this.failures.get(key);
    if (failure && failure.until > this.now().getTime()) return { ...fallback, error: failure.error, errorSource: 'upstream' };
    this.failures.delete(key);
    const task = this.load(key, url, validate, cached, !!cached && !wait).finally(() => this.pending.delete(key));
    this.pending.set(key, { task, cached });
    if (cached && !wait) return { ...fallback, revalidating: true };
    return task;
  }
  private async load<T>(key: string, url: string, validate: (raw: unknown) => T, cached: CachedResource<T> | null, background: boolean): Promise<ResourceValue<T>> {
    try {
      const response = await this.upstream.request(url, { background }), raw: unknown = JSON.parse(response.bytes.toString('utf8')), data = validate(raw), fetchedAt = this.now().toISOString();
      this.failures.delete(key);
      try {
        const saved = writeResource(this.db, key, data, fetchedAt);
        return { data: saved, fetchedAt, error: null, revalidating: false };
      } catch {
        return { data: cached?.data ?? null, fetchedAt: cached?.fetchedAt ?? null,
          error: '资料未保存，请稍后重试。', errorSource: 'persistence', revalidating: false };
      }
    } catch (error) {
      const message = `资料更新失败：${error instanceof Error ? error.message : '未知错误'}。可稍后重试。`;
      // The scheduler already handles source-wide pauses; a queued item did not fail individually.
      if (!(error instanceof UpstreamError && (error.failure === 'queue' || error.failure === 'cooldown'))
          && (!(error instanceof Error) || !/队列|排队/.test(error.message))) {
        const retry = error instanceof UpstreamError && error.retryAt ? Math.max(60_000, error.retryAt - Date.now()) : 60_000;
        this.failures.set(key, { until: this.now().getTime() + retry, error: message });
        if (this.failures.size > 256) this.failures.delete(this.failures.keys().next().value!);
      }
      return { data: cached?.data ?? null, fetchedAt: cached?.fetchedAt ?? null, error: message, errorSource: 'upstream', revalidating: false };
    }
  }
  async drain() {
    while (this.pending.size) await Promise.allSettled([...this.pending.values()].map(entry => entry.task));
  }
}
