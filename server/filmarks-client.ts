import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { filmarksUrlFromKey, parseFilmarksUrl } from '../shared/filmarks.js';
import { atomicWrite } from './cache.js';
import { isFilmarksTarget, isObservation, type FilmarksObservation } from './filmarks-sync.js';
import { parseFilmarksRating } from './rating-providers.js';
import { UpstreamClient, UpstreamError } from './upstream.js';

interface ClientOptions {
  directory: string;
  plan(): Promise<unknown>;
  send(rows: FilmarksObservation[]): Promise<{ updated: number; skipped: number }>;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const HOUR = 3_600_000;
interface SyncState { pending: FilmarksObservation[]; pauseUntil: number; retry: Record<string, number> }

async function readState(path: string): Promise<SyncState> {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(state?.pending) || !state.pending.every(isObservation) ||
        !Number.isSafeInteger(state.pauseUntil) || !state.retry || typeof state.retry !== 'object') throw new Error('Filmarks 待传数据损坏。');
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pending: [], pauseUntil: 0, retry: {} };
    throw error;
  }
}

// Only the verified IDs cross the transport boundary. Never fetch URLs from a job.
export async function syncFilmarks(options: ClientOptions) {
  const path = join(options.directory, 'filmarks-pending.json');
  const state = await readState(path);
  const save = () => atomicWrite(path, JSON.stringify(state));
  const now = options.now ?? Date.now;
  const result = { requested: 0, updated: 0, skipped: 0, failed: 0, pauseUntil: 0 };
  async function flush() {
    if (!state.pending.length) return;
    const { updated, skipped } = await options.send(state.pending);
    if (!Number.isSafeInteger(updated) || !Number.isSafeInteger(skipped) || updated < 0 || skipped < 0 ||
        updated + skipped !== state.pending.length) throw new Error('Filmarks 同步回执不完整。');
    result.updated += updated;
    result.skipped += skipped;
    state.pending = [];
    await save();
  }
  await flush();
  if (state.pauseUntil > now()) return { ...result, pauseUntil: state.pauseUntil };
  state.retry = Object.fromEntries(Object.entries(state.retry).filter(([, at]) => at > now()));
  const plan = await options.plan();
  if (!Array.isArray(plan) || !plan.every(isFilmarksTarget)) throw new Error('Filmarks 同步计划无效。');
  const upstream = new UpstreamClient(options.fetcher);
  try {
    let failures = 0;
    const seen = new Set<string>();
    for (const { id, key } of plan) {
      if (result.requested >= 120) break;
      if (seen.has(key) || state.retry[key] > now()) continue;
      seen.add(key);
      if (result.requested) await (options.sleep ?? delay)(5000);
      result.requested++;
      const url = filmarksUrlFromKey(key);
      try {
        const response = await upstream.request(url, { redirect: 'error', retry: false, headers: { accept: 'text/html' } });
        const parsed = parseFilmarksRating(response.bytes.toString('utf8'), parseFilmarksUrl(url)!);
        const row = { id, key, ...parsed, fetchedAt: new Date(now()).toISOString() };
        if (isObservation(row)) state.pending.push(row);
        else {
          state.retry[key] = now() + 24 * HOUR;
          result.skipped++;
        }
        failures = 0;
      } catch (error) {
        result.failed++;
        failures++;
        state.retry[key] = now() + 6 * HOUR;
        const failure = error instanceof UpstreamError ? error.failure : undefined;
        const until = error instanceof UpstreamError ? error.retryAt : undefined;
        if (failure === 403 || failure === 429 || until || failures >= 3) {
          const hours = failure === 403 ? 24 : 6;
          result.pauseUntil = state.pauseUntil = Math.max(now() + hours * HOUR, until ?? 0);
          await save();
          break;
        }
      }
      await save();
      if (state.pending.length >= 30) await flush();
    }
    await flush();
    return result;
  } finally { upstream.close(); }
}
