import { ref, shallowRef } from 'vue';
import type { Anime, SeasonRatingEntry, SeasonRatings } from '../shared/types';
import { expireSeasonRatings, isSeasonRatings, bangumiScore } from '../shared/ratings';
import type { DataCache } from './data-cache';
import { retainUnavailableRatings, type RatingSummary } from '../shared/scores';

type RatingItem = Pick<Anime, 'id' | 'externalIds' | 'filmarksUrl'> & Partial<Pick<Anime, 'season'>>;
export const ratingItemIdentity = (item?: RatingItem) => `${item?.id ?? 'unknown'}:${item?.season ?? ''}:${item?.externalIds?.mal ?? ''}:${item?.externalIds?.aniList ?? ''}:${item?.filmarksUrl ?? ''}`;
export function ratingMatchesItem(summary: RatingSummary | null | undefined, item?: RatingItem): boolean {
  if (!item) return true;
  // Old multi-source summaries lack the premiere season needed to apply V1.0 offsets.
  if (item.season && summary && (summary.season || summary.count > 1) && item.season !== summary.season) return false;
  if ((summary?.sources.find(row => row.provider === 'filmarks')?.url ?? null) !== (item.filmarksUrl ?? null)) return false;
  return (['mal', 'anilist'] as const).every(provider => {
    const id = item.externalIds?.[provider === 'mal' ? 'mal' : 'aniList'];
    const expected = id ? `${provider === 'mal' ? 'https://myanimelist.net' : 'https://anilist.co'}/anime/${id}` : null;
    return (summary?.sources.find(source => source.provider === provider)?.url ?? null) === expected;
  });
}

/** Show the first usable snapshot early, then keep its ranking until the task finishes. */
export function createSeasonRatings(cache: DataCache, fetcher: typeof fetch = fetch) {
  const snapshot = shallowRef<SeasonRatings | null>(null), loading = ref(false), error = ref<string | null>(null);
  const progress = ref({ processed: 0, total: 0 });
  let controller: AbortController | undefined, version = 0, signature = '', snapshotSignature = '', readyPromise = Promise.resolve();
  const owners = new Set<object>(), defaultOwner = {};
  const matches = (data: SeasonRatings, season: string, ids: string[]) => data.scope.season === season && data.ids.length === ids.length && [...data.ids].sort().join(',') === ids.join(',');
  const complete = (data: SeasonRatings) => data.entries.length === data.total && (data.status !== 'loading' || data.processed === data.total) && data.updatedAt !== null;
  const scored = (entry: SeasonRatingEntry | undefined) => entry?.summary !== undefined ? entry.summary.score !== null : bangumiScore(entry?.rating) !== null;
  function expire(now: number) {
    if (snapshot.value) snapshot.value = expireSeasonRatings(snapshot.value, now);
  }
  function cancel(owner?: object) {
    if (owner) { owners.delete(owner); if (owners.size) return; } else owners.clear();
    version++; controller?.abort('cancelled'); controller = undefined; signature = ''; loading.value = false;
  }
  function load(season: string, requestedIds: string[], owner: object = defaultOwner, items: readonly RatingItem[] = []): Promise<void> {
    expire(Date.now());
    const ids = [...requestedIds].sort(), key = `ratings:${season}`, byId = new Map(items.map(item => [item.id, item]));
    const subset = items.length > ids.length;
    const params = new URLSearchParams({ season });
    if (subset) params.set('ids', ids.join(','));
    const wanted = `${key}|${ids.map(id => ratingItemIdentity(byId.get(id) ?? { id })).join(',')}`;
    if (signature === wanted && loading.value) { owners.add(owner); return readyPromise; }
    cancel(); signature = wanted; const round = version; controller = new AbortController();
    owners.add(owner);
    const active = controller, current = () => round === version && !active.signal.aborted;
    if (snapshot.value && (!matches(snapshot.value, season, ids) || snapshotSignature !== wanted)) snapshot.value = null;
    loading.value = true; error.value = null; progress.value = { processed: 0, total: ids.length };
    let settle!: () => void; readyPromise = new Promise<void>(resolve => { settle = resolve; });
    const limit = setTimeout(() => active.abort(new Error('评分加载超时，请稍后再试')), 60_000);
    void (async () => {
      const stored = await cache.read('views', key, (value): value is SeasonRatings => isSeasonRatings(value) && value.entries.every(entry => ratingMatchesItem(entry.summary, byId.get(entry.id))));
      if (!current()) return;
      // A filtered result may reuse the full edition but must never replace it.
      if (stored && complete(stored.data) && matches(stored.data, season, subset ? [...byId.keys()].sort() : ids) && (!snapshot.value?.updatedAt || !stored.data.updatedAt || Date.parse(stored.data.updatedAt) >= Date.parse(snapshot.value.updatedAt))) {
        const selected = new Set(ids);
        const data = subset ? { ...stored.data, ids, total: ids.length, processed: ids.length,
          entries: stored.data.entries.filter(entry => selected.has(entry.id)) } : stored.data;
        snapshot.value = expireSeasonRatings(data, Date.now());
        snapshotSignature = wanted; settle();
      }
      // After the first usable ranking only the final update can change the UI.
      let finalOnly = false, delay = 0;
      while (current()) {
        if (delay) await new Promise<void>((resolve, reject) => {
          const done = () => { active.signal.removeEventListener('abort', abort); resolve(); };
          const timer = setTimeout(done, delay);
          const abort = () => { clearTimeout(timer); reject(active.signal.reason); };
          active.signal.addEventListener('abort', abort, { once: true });
        });
        if (!current()) return;
        const response = await fetcher(`/api/catalog/ratings?${params}`, {
          headers: finalOnly ? { Prefer: 'return=minimal' } : {},
          signal: AbortSignal.any([active.signal, AbortSignal.timeout(15_000)]),
        });
        if (!current()) return;
        if (finalOnly && response.status === 204) {
          delay = Math.min(5000, delay * 2);
          continue;
        }
        const value: unknown = await response.json();
        if (!current()) return;
        if (!response.ok) throw new Error((value as { error?: string }).error ?? '评分加载失败，请稍后再试');
        if (!isSeasonRatings(value) || !matches(value, season, ids)) throw new Error('评分数据异常，请刷新重试');
        progress.value = { processed: value.processed, total: value.total };
        // A cold season may have gaps in SQLite. Show the scored titles now,
        // but never replace a better ranking or persist an incomplete scan.
        if (!snapshot.value && value.status === 'loading' && value.updatedAt && !complete(value)) {
          const preview = expireSeasonRatings(value, Date.now());
          if (preview.entries.some(scored)) {
            snapshot.value = preview;
            snapshotSignature = wanted; settle();
          }
        }
        if (complete(value) && (value.status !== 'loading' || !snapshot.value || !complete(snapshot.value)) && (!snapshot.value?.updatedAt || !value.updatedAt || Date.parse(value.updatedAt) >= Date.parse(snapshot.value.updatedAt))) {
          const now = Date.now();
          const old = new Map(snapshot.value?.entries.map(entry => [entry.id, entry]));
          const entries = value.entries.map(entry => {
            const previous = old.get(entry.id);
            if (!previous) return entry;
            if (!entry.summary) return entry.error && !scored(entry) && scored(previous) ? { ...previous, error: entry.error } : entry;
            const summary = retainUnavailableRatings(entry.summary, previous.summary, now);
            return summary === entry.summary ? entry : { ...entry, summary, fetchedAt: summary.fetchedAt };
          });
          snapshot.value = expireSeasonRatings({ ...value, entries }, now);
          snapshotSignature = wanted;
          if (!subset) void cache.write('views', key, snapshot.value, null);
          settle();
        }
        if (value.status !== 'loading') { if (value.status === 'partial') error.value = '部分评分暂时没拿到，已先显示其余结果'; return; }
        finalOnly = !!snapshot.value;
        delay = 1000;
      }
    })().catch(reason => {
      if (round === version && active.signal.reason !== 'cancelled') error.value = active.signal.reason instanceof Error ? active.signal.reason.message : reason instanceof Error ? reason.message : '评分加载失败，请重试';
    }).finally(() => { clearTimeout(limit); if (round === version) loading.value = false; settle(); });
    return readyPromise;
  }
  return { snapshot, loading, error, progress, load, cancel, expire };
}
