import { computed, inject, onUnmounted, reactive, ref, shallowReactive, shallowRef, watch, type InjectionKey } from 'vue';
import type { Anime, AnimeCredits, AnimeDetail, AppStatus, CatalogSnapshot, CatalogView, CharacterNames, Timezone } from '../shared/types';
import { SEARCH_PAGE_SIZE, type CatalogSearchItem, type CatalogSearchResult } from '../shared/catalog-search';
import { discoveryParams, type DiscoveryQuery, type DiscoveryResult, type SeasonDiscovery } from '../shared/discovery';
import { isRelease, watchMode } from '../shared/work-format';
import { getAiringStatus, seasonFrom } from '../shared/schedule';
import { exportBackup, FAVORITES_KEY, readFavorites, saveFavorites } from './favorites';
import { useTheme } from './theme';
import { useBrowseState } from './browse';
import type { CatalogColumns, WeeklyLayout } from './presentation';
import { DataCache, type CachedData } from './data-cache';
import { isAnimeDetail, isCatalogView, isCurrentCatalogView, validCardRating } from './data-validation';
import { catalogRequests, type CatalogRequest } from './catalog-requests';
import { createSeasonRatings, ratingItemIdentity, ratingMatchesItem } from './season-ratings';
import { createCardRatings } from './card-ratings';
import { expireFilmarks, retainUnavailableRatings, validRatingSummary, type CardRating, type RatingSummary } from '../shared/scores';
import { createWatchCatalog, watchReferenceEvents, watchWeekRequests } from './watchlist/catalog';
import { useWatchLibrary } from './watchlist/library';
import { watchTitle } from './watchlist/model';

type NoticeAction = { label: string; run: () => void };
const QUEUE_RETRY_LIMIT_MS = 5000;
type AnimeRatings = RatingSummary & { id: string };
function isAnimeRatings(value: unknown): value is AnimeRatings {
  return validRatingSummary(value) && 'id' in value && typeof value.id === 'string' && /^(bgm:\d+|bd:[\w-]+)$/.test(value.id);
}

const storage = { getItem: (key: string) => window.localStorage.getItem(key), setItem: (key: string, value: string) => window.localStorage.setItem(key, value) };
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) }); } catch { throw new Error('连不上服务器，请稍后再试'); }
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error ?? `服务暂时不可用（${response.status}）`), { statusCode: response.status });
  return value as T;
}
type SearchPage = DiscoveryResult & { hiddenSaved?: number };

export function createAppState() {
  const catalog = ref<CatalogSnapshot | null>(null), status = ref<AppStatus | null>(null), loading = ref(true);
  const seasons = ref<CatalogView['seasons']>([]), missingIds = ref<string[]>([]), unresolvedIds = ref<string[]>([]), viewError = ref<string | null>(null);
  const lastCatalogSearch = shallowRef<{ key: string; requestedPage: number; result: SearchPage }>();
  const notice = ref<{ text: string; kind: 'info' | 'error'; action?: NoticeAction } | null>(null);
  const appearance = useTheme(text => notify(text));
  const browse = useBrowseState(text => notify(text));
  const favorites = ref<string[]>([]), timezone = ref<Timezone>('Asia/Shanghai');
  const weeklyLayout = ref<WeeklyLayout>('columns');
  const catalogColumns = ref<CatalogColumns>(4);
  const details = reactive(new Map<string, AnimeDetail>()), detailLoading = reactive(new Set<string>()), detailErrors = reactive(new Map<string, string>());
  const pending = new Map<string, Promise<void>>();
  const ratingSummaries = reactive(new Map<string, RatingSummary>()), ratingsLoading = reactive(new Set<string>()), ratingErrors = reactive(new Map<string, string>());
  const pendingRatings = new Map<string, { identity: string; controller: AbortController; task: Promise<void> }>(), ratingIdentities = new Map<string, string>();
  const missingDetails = new Set<string>();
  const credits = reactive(new Map<string, AnimeCredits>()), creditsLoading = reactive(new Set<string>()), creditsErrors = reactive(new Map<string, string>());
  const pendingCredits = new Map<string, Promise<void>>();
  const characterNamesLoading = reactive(new Set<string>()), characterNameErrors = reactive(new Map<string, string>());
  const pendingNames = new Map<string, Promise<void>>(), namedPages = new Map<string, number>();
  const now = ref(new Date().toISOString());
  const currentSeason = computed(() => seasonFrom(now.value));
  const cache = new DataCache(text => { if (notice.value?.kind !== 'error') notify(text); });
  const seasonRatings = createSeasonRatings(cache);
  const cardRatings = createCardRatings(json);
  const seasonBadges = shallowReactive(new Map<string, CardRating>());
  const retryAt = new Map<string, number>();
  onUnmounted(() => seasonRatings.cancel());
  const knownItems = shallowReactive(new Map<string, Anime>()), viewRequests = new Map<string, Promise<{ data: CatalogView; etag: string | null }>>();
  const controllers = new Set<AbortController>();
  const confirmations = new Set<AbortController>();
  const cardOwners = new Map<string, number>();
  let detailId: string | undefined;
  let currentRoute = window.location.hash || '#/weekly', signature = '', viewVersion = 0, disposed = false, initialized = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  function syncClock() {
    if (globalThis.document?.hidden) return;
    const time = Date.now();
    now.value = new Date(time).toISOString();
    for (const [id, summary] of ratingSummaries) {
      const current = expireFilmarks(summary, time);
      if (current !== summary) ratingSummaries.set(id, current);
    }
    for (const [id, badge] of seasonBadges) {
      if (badge.expiresAt && time >= badge.expiresAt) {
        seasonBadges.delete(id);
        if (cardOwners.get(id) && /^#?\/season(?:\/|$)/.test(currentRoute)) void loadRatings(id);
      }
    }
    seasonRatings.expire(time);
  }
  const clock = setInterval(syncClock, 60_000);
  globalThis.document?.addEventListener?.('visibilitychange', syncClock);
  onUnmounted(() => globalThis.document?.removeEventListener?.('visibilitychange', syncClock));
  onUnmounted(() => { disposed = true; viewVersion++; for (const controller of controllers) controller.abort(); clearInterval(clock); clearTimeout(pollTimer); });
  const read = readFavorites(storage); favorites.value = read.ids;
  if (read.error) notice.value = { text: read.error, kind: 'error' };
  function syncFavorites(event: StorageEvent) {
    if (event.key !== FAVORITES_KEY && event.key !== null) return;
    const latest = readFavorites(storage);
    if (latest.error) notify(latest.error, 'error'); else favorites.value = latest.ids;
  }
  window.addEventListener('storage', syncFavorites); onUnmounted(() => window.removeEventListener('storage', syncFavorites));
  async function favoritesLock(work: () => void | Promise<void>) {
    if (navigator.locks) await navigator.locks.request('anime-calendar:favorites', work); else await work();
  }
  try { const saved = storage.getItem('anime-calendar:timezone'); if (saved === 'Asia/Tokyo') timezone.value = saved; } catch { /* 北京时间仍可使用，收藏操作另行报告存储失败。 */ }
  try { if (storage.getItem('anime-calendar:weekly-layout') === 'rows') weeklyLayout.value = 'rows'; } catch { /* 可选显示偏好读取失败时使用竖列。 */ }
  try { const saved = storage.getItem('anime-calendar:catalog-columns'); if (saved === '5' || saved === '6') catalogColumns.value = Number(saved) as CatalogColumns; } catch { /* 可选显示偏好读取失败时使用四列。 */ }

  function setWeeklyLayout(value: WeeklyLayout) {
    weeklyLayout.value = value;
    try { storage.setItem('anime-calendar:weekly-layout', value); } catch { notify('布局已切换，但保存失败'); }
  }
  function setCatalogColumns(value: CatalogColumns) {
    catalogColumns.value = value;
    try { storage.setItem('anime-calendar:catalog-columns', String(value)); } catch { notify('列数已切换，但保存失败'); }
  }

  function notify(text: string, kind: 'info' | 'error' = 'info', action?: NoticeAction) { notice.value = { text, kind, action }; }
  const library = useWatchLibrary({ favorites, storage, lock: favoritesLock, notify, singleWork });
  const referenceViews = shallowRef<CatalogView[]>([]), watchReferenceLoading = ref(false), watchReferenceError = ref<string | null>(null);
  const watchReference = computed(() => watchReferenceEvents(referenceViews.value, now.value, timezone.value));
  const pendingWatchIds = computed(() => {
    const ids = new Set<string>();
    for (const view of referenceViews.value) {
      if (!view.catalog || view.scope.type !== 'weekly') continue;
      for (const item of view.catalog.items) {
        if (!isRelease(item) && getAiringStatus(item, view.catalog, now.value) === 'unknown') ids.add(item.id);
      }
    }
    return ids;
  });
  const watchNextEvents = computed(() => watchReferenceEvents(referenceViews.value, now.value, timezone.value, 14));
  let referenceController: AbortController | undefined;
  let referenceSignature = '';
  const onWatchlist = () => currentRoute.replace(/^#/, '') === '/favorites';

  function updateWatchStatus(view: CatalogView, cached = false) {
    if (!onWatchlist()) return;
    if (!cached) watchCatalog.seedSchedule(view);
    if (!cached || !status.value) status.value = { ...view.status, refreshing: cached ? false : view.status.refreshing || status.value?.refreshing === true };
    seasons.value = view.seasons;
    if (status.value?.refreshing && !pollTimer) pollTimer = setTimeout(poll, 1500);
  }

  let watchWarnings: { revision: string; warnings: string[] } | undefined;
  const watchCatalog = createWatchCatalog({
    load: async (request, signal, force) => {
      const known = watchWarnings;
      const batch = known ? { ...request, url: request.url + '&warningsRevision=' + encodeURIComponent(known.revision) } : request;
      const { data } = await fetchView(batch, undefined, force, signal);
      if (data.catalog) {
        if (known && known.revision === data.revision && !data.catalog.warnings.length) {
          data.catalog.warnings = known.warnings;
          data.status.warnings = [...new Set([...data.status.warnings, ...known.warnings])];
        } else watchWarnings = { revision: data.revision, warnings: data.catalog.warnings };
      }
      return data;
    },
    onTitles: library.rememberWatchTitles,
    onStatus: view => {
      for (const item of view.catalog?.items ?? []) knownItems.set(item.id, item);
      updateWatchStatus(view);
    },
  });
  const watchIds = computed(() => [...new Set([...favorites.value, ...library.watchlist.value.records.map(row => row.id), ...library.watchlist.value.memberships.map(row => row.animeId)])]);
  watch(() => library.watchlist.value.titles, titles => watchCatalog.seed(titles));
  watch(watchIds, (ids, previous) => {
    if (initialized && onWatchlist() && (ids.length !== previous.length || ids.some((id, index) => id !== previous[index]))) watchCatalog.activate(ids);
  });
  onUnmounted(() => { watchCatalog.dispose(); referenceController?.abort(); });

  // A fresh catalogue can carry a correction before the cached detail expires.
  function episodeCount(id: string): number | null {
    const item = knownItems.get(id) ?? watchCatalog.items.get(id);
    if (item?.type === 'movie') return null;
    if (item?.reviewedEpisodes !== undefined) return item.reviewedEpisodes;
    const detail = details.get(id);
    if (detail || item?.releaseEpisodes) return detail?.episodes ?? item?.releaseEpisodes ?? null;
    const title = watchCatalog.titles.get(id);
    return title && isRelease(title) && title.type !== 'movie' ? title.episodes : null;
  }

  // An ID-only library entry is not yet known to be episodic.
  function singleWork(id: string): boolean | undefined {
    const item = knownItems.get(id) ?? watchCatalog.items.get(id) ?? details.get(id) ?? watchCatalog.titles.get(id);
    return item && watchMode(item, episodeCount(id)) === 'single';
  }

  function rememberFavoriteItem(target: string | CatalogSearchItem, immediate = false) {
    const id = typeof target === 'string' ? target : target.id;
    const full = knownItems.get(id) ?? watchCatalog.items.get(id) ?? details.get(id);
    const item = full ?? (typeof target === 'string' ? undefined : { ...target, aliases: watchCatalog.titles.get(id)?.aliases ?? [] });
    if (!item) return;
    const title = watchTitle(item, full ? episodeCount(id) : item.releaseEpisodes);
    watchCatalog.seed([title]);
    return library.rememberWatchTitles([title], immediate);
  }

  async function loadWatchReference(force = false) {
    const requests = watchIds.value.length ? watchWeekRequests(now.value, timezone.value, 14) : [];
    const key = requests.map(request => request.scope.key).join('|');
    if (!force && key === referenceSignature && (referenceController || referenceViews.value.length || !requests.length)) return;
    referenceSignature = key;
    referenceController?.abort();
    if (!requests.length) { referenceViews.value = []; watchReferenceLoading.value = false; watchReferenceError.value = null; return; }
    const controller = new AbortController();
    referenceController = controller;
    const current = () => !disposed && onWatchlist() && referenceController === controller && !controller.signal.aborted;
    const valid = new Map(referenceViews.value.filter(view => requests.some(request => request.scope.key === view.scope.key)).map(view => [view.scope.key, view]));
    referenceViews.value = [...valid.values()];
    watchReferenceLoading.value = true;
    watchReferenceError.value = null;
    let failures = 0;
    try {
      for (const request of requests) {
        if (!current()) return;
        const previous = await cache.read<CatalogView>('views', request.scope.key, isCurrentCatalogView);
        if (!current()) return;
        if (previous?.data.catalog && !valid.has(request.scope.key)) {
          valid.set(request.scope.key, previous.data);
          referenceViews.value = [...valid.values()];
          updateWatchStatus(previous.data, true);
        }
        try {
          const result = await fetchView(request, previous, force, controller.signal);
          if (!current()) return;
          valid.set(request.scope.key, result.data);
          referenceViews.value = [...valid.values()];
          void cache.write('views', result.data.scope.key, result.data, result.etag);
          updateWatchStatus(result.data);
          const ids = new Set(watchIds.value);
          const items = (result.data.catalog?.items ?? []).filter(item => ids.has(item.id));
          watchCatalog.seedItems(items);
          for (const item of items) knownItems.set(item.id, item);
          library.rememberWatchTitles(items.map(item => watchTitle(item, episodeCount(item.id))));
        } catch { failures++; }
      }
      if (current() && failures) watchReferenceError.value = '部分排期加载失败';
    } finally {
      if (referenceController === controller) { referenceController = undefined; watchReferenceLoading.value = false; }
    }
  }

  function retryWatchCatalog() {
    const retry = [...watchCatalog.failed];
    if (retry.length) watchCatalog.refresh(retry);
    if (watchReferenceError.value) void loadWatchReference(true);
  }

  function applyViews(views: CatalogView[], cached: boolean, extraItems: Anime[] = []) {
    const last = views.at(-1); if (!last?.catalog) return;
    const byId = new Map(extraItems.map(item => [item.id, item]));
    const changedRatings = new Set<string>();
    for (const view of views) for (const item of view.catalog?.items ?? []) {
      if (ratingItemIdentity(knownItems.get(item.id) ?? details.get(item.id)) !== ratingItemIdentity(item) && (ratingSummaries.has(item.id) || pendingRatings.has(item.id))) changedRatings.add(item.id);
      byId.set(item.id, item); knownItems.set(item.id, item);
      if (missingDetails.delete(item.id)) detailErrors.delete(item.id);
    }
    catalog.value = { ...last.catalog, items: [...byId.values()] };
    // The cached view may already be mounted when revalidation returns.
    // A changed badge does not remount the card or retrigger IntersectionObserver.
    const mounted = last.scope.type === 'season'
      ? [...seasonBadges.keys()].filter(id => cardOwners.get(id) && byId.has(id)) : [];
    seasonBadges.clear();
    if (last.scope.type === 'season' && last.cardRatings) {
      const time = Date.now();
      for (const item of last.catalog.items) {
        const badge = last.cardRatings[item.id];
        if (!validCardRating(badge) || badge.expiresAt && badge.expiresAt <= time) continue;
        if (!changedRatings.has(item.id) && ratingSummaries.get(item.id)?.count && (cached || badge.refreshAt <= time)) continue;
        seasonBadges.set(item.id, badge);
        if (badge.refreshAt > time && cardOwners.get(item.id)) pendingRatings.get(item.id)?.controller.abort('catalog-updated');
      }
    }
    // Only live status polling may finish an already-observed refresh.
    if (!cached || !status.value) {
      const next = structuredClone(last.status);
      next.refreshing = cached ? false : next.refreshing || status.value?.refreshing === true;
      status.value = next;
    }
    seasons.value = last.seasons;
    missingIds.value = [...new Set(views.flatMap(view => view.missingIds ?? []))];
    for (const id of missingIds.value) knownItems.delete(id);
    for (const id of changedRatings) {
      ratingSummaries.delete(id); ratingIdentities.delete(id); retryAt.delete(id);
      if (cardOwners.get(id) !== 0 || detailId === id) void loadRatings(id, true);
    }
    for (const id of mounted) if (!changedRatings.has(id)) void loadRatings(id);
  }
  function fetchView(request: CatalogRequest, previous: CachedData<CatalogView> | undefined, force: boolean, signal?: AbortSignal) {
    const key = `${request.scope.key}|${force ? 'force' : previous?.etag ?? ''}`;
    const pending = signal ? undefined : viewRequests.get(key); if (pending) return pending;
    const task = (async () => {
      const controller = new AbortController(); controllers.add(controller);
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        let response: Response;
        try { response = await fetch(request.url, { headers: !force && previous?.etag ? { 'if-none-match': previous.etag } : {}, signal: requestSignal }); }
        catch { throw new Error(controller.signal.aborted ? '加载超时，请稍后再试' : '连不上服务器，请稍后再试'); }
        if (response.status === 304) {
          if (previous?.data.catalog) return { data: previous.data, etag: previous.etag };
          response = await fetch(request.url, { cache: 'reload', signal: requestSignal });
        }
        const value: unknown = await response.json();
        if (!response.ok) {
          const error = new Error((value as { error?: string }).error ?? '加载失败，请稍后再试');
          if (isCatalogView(value)) Object.assign(error, { appStatus: value.status });
          throw error;
        }
        if (!isCurrentCatalogView(value)) throw new Error('数据异常，请刷新重试');
        const scope = value.scope, wanted = request.scope;
        if (scope.type !== wanted.type || scope.key !== wanted.key) throw new Error('数据异常，请刷新重试');
        return { data: value, etag: response.headers.get('etag') };
      } finally { clearTimeout(timeout); controllers.delete(controller); }
    })().finally(() => { if (!signal) viewRequests.delete(key); });
    if (!signal) viewRequests.set(key, task);
    return task;
  }
  async function loadPage(route = currentRoute, force = false) {
    const previousRoute = currentRoute;
    detailId = undefined;
    currentRoute = route; initialized = true;
    if (onWatchlist()) {
      const version = ++viewVersion;
      if (signature !== 'watchlist') {
        signature = 'watchlist';
        for (const controller of confirmations) controller.abort('route-changed');
        confirmations.clear();
      }
      loading.value = false;
      viewError.value = null;
      await library.ensureWatchLibrary();
      if (disposed || version !== viewVersion) return;
      watchCatalog.seed(library.watchlist.value.titles);
      watchCatalog.seedItems(watchIds.value.flatMap(id => knownItems.has(id) ? [knownItems.get(id)!] : []));
      watchCatalog.activate(watchIds.value);
      if (force) watchCatalog.refresh();
      void loadWatchReference(force);
      if (!status.value && !favorites.value.length) void json<AppStatus>('/api/status').then(value => { if (!disposed && onWatchlist() && !status.value) status.value = value; }).catch(() => {});
      return;
    }
    if (previousRoute.replace(/^#/, '') === '/favorites') {
      watchCatalog.deactivate();
      referenceController?.abort();
      referenceController = undefined;
      referenceSignature = '';
    }
    const requests = catalogRequests(route, now.value, timezone.value, favorites.value), nextSignature = requests.map(request => request.scope.key).join('|');
    const version = ++viewVersion, current = () => !disposed && version === viewVersion;
    const same = signature === nextSignature; signature = nextSignature;
    if (!same) { for (const controller of confirmations) controller.abort('route-changed'); confirmations.clear(); }
    const lookupIds = requests.flatMap(request => request.scope.type === 'items' ? request.scope.ids : []);
    if (route.replace(/^#/, '').startsWith('/anime/') && lookupIds[0]) {
      detailId = lookupIds[0];
      void loadDetail(detailId);
    }
    const seeded = lookupIds.length > 0 && lookupIds.every(id => knownItems.has(id));
    const seedItems = seeded ? lookupIds.map(id => knownItems.get(id)!) : [];
    if (!same && !seeded) catalog.value = null;
    if (seeded && catalog.value) catalog.value = { ...catalog.value, items: seedItems };
    loading.value = !catalog.value; viewError.value = null; unresolvedIds.value = []; missingIds.value = [];
    if (!requests.length) { loading.value = false; return; }
    const cached = await Promise.all(requests.map(request => cache.read<CatalogView>('views', request.scope.key, isCurrentCatalogView)));
    if (!current()) return;
    const available = cached.flatMap(entry => entry?.data.catalog ? [entry.data] : []);
    if (available.length) applyViews(available, true, seedItems);
    const ready = same && !!catalog.value || seeded || available.length === requests.length;
    if (ready) loading.value = false;
    const update = async () => {
      const results = cached.map(entry => entry?.data.catalog ? entry.data : undefined);
      const failures: { request: CatalogRequest; error: Error & { appStatus?: AppStatus } }[] = [];
      for (let index = 0; index < requests.length; index += 2) {
        await Promise.all(requests.slice(index, index + 2).map(async (request, offset) => {
          try {
            const result = await fetchView(request, cached[index + offset], force);
            results[index + offset] = result.data;
            void cache.write('views', result.data.scope.key, result.data, result.etag);
          } catch (error) { failures.push({ request, error: error as Error & { appStatus?: AppStatus } }); }
        }));
      }
      if (!current()) return;
      const valid = results.filter((value): value is CatalogView => !!value);
      if (valid.length) applyViews(valid, false);
      if (failures.length) {
        const failure = failures[0]!;
        if (failure.error.appStatus) status.value = failure.error.appStatus;
        if (status.value && !failure.error.appStatus) status.value.refreshing = false;
        viewError.value = failure.error.message;
        unresolvedIds.value = failures.flatMap(item => item.request.scope.type === 'items' ? item.request.scope.ids : []).filter(id => !catalog.value?.items.some(item => item.id === id) && !missingIds.value.includes(id));
        const message = failure.error.message.replace(/[。！]$/, '');
        notify(catalog.value ? `${message}。先显示上次的结果。` : message, 'error');
      }
      loading.value = false;
      if (status.value?.refreshing && !pollTimer) pollTimer = setTimeout(poll, 1500);
    };
    if (ready) void update(); else await update();
  }
  async function poll() {
    if (polling || disposed) return;
    polling = true; clearTimeout(pollTimer); pollTimer = undefined;
    try {
      const latest = await json<AppStatus>('/api/status', { signal: AbortSignal.timeout(15_000) });
      if (disposed) return;
      status.value = latest;
      if (status.value.refreshing) { if (!pollTimer) pollTimer = setTimeout(poll, 1500); }
      else { await loadPage(currentRoute, true); }
    } catch (error) { if (!disposed) { if (status.value) status.value = { ...status.value, refreshing: false }; notify((error as Error).message, 'error'); } }
    finally { polling = false; }
  }
  async function initialize(route = window.location.hash || '#/weekly') { await loadPage(route); }
  async function retryView() { await loadPage(currentRoute, true); }
  async function loadSearchYears(signal: AbortSignal) {
    if (seasons.value.length) return;
    const data = await json<CatalogView>('/api/catalog/items?ids=', { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (!signal.aborted && !seasons.value.length) seasons.value = data.seasons;
  }
  function seasonDiscovery(season: string, signal: AbortSignal) {
    return json<SeasonDiscovery>(`/api/catalog/discovery?season=${season}`,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  }
  async function searchDiscovery(query: DiscoveryQuery, signal: AbortSignal, hideSaved = false, countOnly = false) {
    const get = (params: DiscoveryQuery) => json<DiscoveryResult>(`/api/catalog/search?${discoveryParams(params)}`,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (!hideSaved) return get(query);
    // Keep private membership in the browser. Only hydrate visible, non-saved public IDs.
    const saved = new Set(favorites.value);
    for (let attempt = 0; attempt < 2; attempt++) {
      const { ids, ...matches } = await get({ ...query, idsOnly: true });
      const visible = (ids ?? []).filter(id => !saved.has(id));
      const result: SearchPage = { ...matches, total: visible.length, hiddenSaved: matches.total - visible.length };
      result.page = Math.max(1, Math.min(query.page ?? 1, Math.ceil(result.total / SEARCH_PAGE_SIZE)));
      const start = (result.page - 1) * SEARCH_PAGE_SIZE;
      const pick = visible.slice(start, start + SEARCH_PAGE_SIZE);
      if (!pick.length || countOnly) return result;
      result.items = (await get({ ...query, pick })).items;
      if (result.items.length === pick.length && result.items.every((item, i) => item.id === pick[i])) return result;
      // A new publication may have landed between the two local reads.
    }
    throw Error('目录已变化，请重试');
  }
  function searchCatalog(query: string, page: number, signal: AbortSignal) {
    const params = new URLSearchParams({ q: query, page: String(page) });
    return json<CatalogSearchResult>(`/api/catalog/search?${params}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  }
  watch([timezone, currentSeason, () => catalogRequests('#/weekly', now.value, timezone.value, [])[0]!.scope.key], (next, previous) => {
    if (!initialized) return;
    const path = currentRoute.replace(/^#/, '');
    if (path === '/weekly' || path === '/' || path === '/season' && next[1] !== previous[1]) void loadPage(currentRoute);
  });
  watch([timezone, () => watchWeekRequests(now.value, timezone.value, 14).map(request => request.scope.key).join('|')], () => { if (initialized && onWatchlist()) void loadWatchReference(); });
  watch(watchIds, (ids, previous) => {
    if (!initialized || !onWatchlist()) return;
    if (!ids.length || !previous.length) void loadWatchReference();
  });
  async function refresh() {
    try {
      status.value = await json<AppStatus>('/api/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (status.value.refreshing) void poll(); else await loadPage(currentRoute, true);
    } catch (error) { notify((error as Error).message, 'error'); }
  }
  function relevant(id: string) { return onWatchlist() ? favorites.value.includes(id) : !!catalog.value?.items.some(item => item.id === id); }
  function ratingItem(id: string) { return knownItems.get(id) ?? details.get(id); }
  // A hero and several cards can share a title. Only the last consumer stops the confirmation.
  function observeCard(id: string, withDetail = true) {
    cardOwners.set(id, (cardOwners.get(id) ?? 0) + 1);
    if (withDetail) void loadDetail(id);
    else void loadRatings(id);
    return () => {
      const remaining = (cardOwners.get(id) ?? 1) - 1;
      cardOwners.set(id, remaining);
      if (!remaining && detailId !== id) pendingRatings.get(id)?.controller.abort('card-hidden');
    };
  }
  function loadRatings(id: string, force = false): Promise<void> {
    const item = ratingItem(id), identity = ratingItemIdentity(item), pending = pendingRatings.get(id);
    if (pending?.identity === identity && !pending.controller.signal.aborted && (!force || ratingsLoading.has(id))) return pending.task;
    pending?.controller.abort('rating-identity-changed');
    const stored = ratingSummaries.get(id);
    const known = stored && expireFilmarks(stored, Date.now());
    if (known && known !== stored) ratingSummaries.set(id, known);
    const card = !!cardOwners.get(id) && detailId !== id;
    const batch = card && /^#?\/season(?:\/|$)/.test(currentRoute);
    if (batch && (seasonBadges.get(id)?.refreshAt ?? 0) > Date.now()) return Promise.resolve();
    // Scrolling a card back into view must not bypass a provider cooldown.
    if (!force && card && known && ratingIdentities.get(id) === identity && (retryAt.get(id) ?? 0) > Date.now()) return Promise.resolve();
    if (!force && known && ratingIdentities.get(id) === identity && !known.revalidating && !known.retryAfterMs && known.fetchedAt && Date.now() - Date.parse(known.fetchedAt) < 24 * 3_600_000 && !known.sources.some(source => source.status === 'unavailable' || source.error)) return Promise.resolve();
    if (ratingIdentities.get(id) !== identity) ratingSummaries.delete(id);
    if (force || !ratingSummaries.get(id)?.count) ratingsLoading.add(id);
    ratingErrors.delete(id);
    const controller = new AbortController(), deadline = Date.now() + 180_000; controllers.add(controller);
    const current = () => !disposed && !controller.signal.aborted && ratingItemIdentity(ratingItem(id)) === identity && pendingRatings.get(id)?.controller === controller;
    const apply = (value: unknown) => {
      if (!isAnimeRatings(value) || value.id !== id) throw new Error('数据异常，请刷新重试');
      if (!current()) return value;
      const incoming = expireFilmarks(value, Date.now());
      const data = retainUnavailableRatings(incoming, ratingSummaries.get(id));
      if (data !== incoming) ratingErrors.set(id, '部分站点暂不可用，已保留之前的评分'); else ratingErrors.delete(id);
      ratingSummaries.set(id, data); ratingIdentities.set(id, identity);
      if (data.count || !data.revalidating && !data.sources.some(row => row.status === 'unavailable')) seasonBadges.delete(id);
      if (!data.revalidating && data.retryAfterMs && data.retryAfterMs > QUEUE_RETRY_LIMIT_MS) retryAt.set(id, Date.now() + data.retryAfterMs);
      else retryAt.delete(id);
      // After the first response, individual sources show their own state.
      ratingsLoading.delete(id);
      const saved = { ...data, revalidating: false }; delete saved.retryAfterMs; delete saved.confirmAfterMs;
      void cache.write('ratings', id, saved, null);
      return data;
    };
    const task = (async () => {
      const cached = await cache.read('ratings', id, (value): value is AnimeRatings => isAnimeRatings(value) && ratingMatchesItem(value, item));
      if (!current()) return;
      if (cached && !ratingSummaries.has(id)) {
        const restored = { ...cached.data, revalidating: false };
        delete restored.retryAfterMs;
        ratingSummaries.set(id, expireFilmarks(restored, Date.now()));
        ratingIdentities.set(id, identity);
        if (!force && ratingSummaries.get(id)?.count) ratingsLoading.delete(id);
      }
      const request = (confirm = false) => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, Math.min(18_000, deadline - Date.now())))]);
        return batch ? cardRatings(id, signal) : json(`/api/anime/${encodeURIComponent(id)}/ratings${confirm ? '?wait=1' : ''}`, { signal });
      };
      let latest = apply(await request());
      let nextConfirmation = Date.now(), interval = 1000;
      // A short queue overflow can clear quickly. Provider cooldowns have no
      // running work to confirm and must not keep the page busy or polling.
      while (current() && relevant(id) && (latest.revalidating || latest.retryAfterMs && latest.retryAfterMs <= QUEUE_RETRY_LIMIT_MS)) {
        const hint = latest.revalidating ? latest.confirmAfterMs : latest.retryAfterMs;
        // Batch confirmations are non-blocking. Round estimates up so nearby
        // cards rejoin one request instead of polling on separate timers.
        const due = batch ? Math.max(1000, Math.ceil((hint ?? 0) / 2500) * 2500) : hint ?? 0;
        const delay = Math.max(due, nextConfirmation - Date.now());
        if (delay >= deadline - Date.now()) break;
        confirmations.add(controller);
        if (delay) await new Promise<void>((resolve, reject) => {
          const finish = () => { controller.signal.removeEventListener('abort', abort); resolve(); };
          const timer = setTimeout(finish, delay);
          const abort = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); reject(controller.signal.reason); };
          controller.signal.addEventListener('abort', abort, { once: true });
          if (controller.signal.aborted) abort();
        });
        if (!current() || !relevant(id) || Date.now() >= deadline) break;
        nextConfirmation = Date.now() + interval;
        interval = Math.min(interval * 2, 8000);
        latest = apply(await request(true));
      }
      if (current() && relevant(id) && (latest.revalidating || latest.retryAfterMs)) ratingErrors.set(id, '部分站点暂时没拿到评分，请稍后再试');
    })().catch(() => {
      if (current()) ratingErrors.set(id, '评分加载失败，请稍后再试');
    }).finally(() => { confirmations.delete(controller); controllers.delete(controller); if (pendingRatings.get(id)?.controller === controller) { pendingRatings.delete(id); ratingsLoading.delete(id); } });
    pendingRatings.set(id, { identity, controller, task }); return task;
  }
  function loadDetail(id: string, force = false, withRatings = true): Promise<void> {
    const initialItem = ratingItem(id);
    if (withRatings && initialItem) void loadRatings(id);
    if (pending.has(id)) return pending.get(id)!;
    const cached = details.get(id);
    if (!force && cached && (!cached.bangumiId || !cached.detailError && !cached.revalidating && cached.detailFetchedAt && Date.now() - Date.parse(cached.detailFetchedAt) < 24 * 3_600_000)) return Promise.resolve();
    detailLoading.add(id);
    detailErrors.delete(id);
    let activeController: AbortController | undefined;
    const task = (async () => {
      const stored = await cache.read('details', id, isAnimeDetail);
      if (disposed) return;
      if (stored) details.set(id, stored.data);
      if (!force && stored?.data.detailFetchedAt && Date.now() - Date.parse(stored.data.detailFetchedAt) < 24 * 3_600_000) return;
      const controller = new AbortController(); activeController = controller; controllers.add(controller);
      try {
        const value: unknown = await json<unknown>(`/api/anime/${encodeURIComponent(id)}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
        const data = value as AnimeDetail;
        if (!isAnimeDetail(value) || data.id !== id) {
          if (value && typeof value === 'object' && data.id === id && data.rating === undefined && isAnimeDetail({ ...data, rating: null })) { if (!disposed) details.set(id, data); return; }
          throw new Error('数据异常，请刷新重试');
        }
        if (!disposed) details.set(id, data);
        if (!data.detailError && !data.revalidating) void cache.write('details', id, data, null);
        if (data.revalidating === true && relevant(id)) {
          confirmations.add(controller);
          const latest: unknown = await json(`/api/anime/${encodeURIComponent(id)}?wait=1`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
          if (!isAnimeDetail(latest) || latest.id !== id) throw new Error('数据异常，请刷新重试');
          if (!disposed && !controller.signal.aborted) details.set(id, latest);
          if (!latest.detailError && latest.revalidating !== true) void cache.write('details', id, latest, null);
        }
      } finally { confirmations.delete(controller); controllers.delete(controller); }
    })().catch(error => { if (!disposed && activeController?.signal.reason !== 'route-changed') { if (error.statusCode === 404) missingDetails.add(id); detailErrors.set(id, '详情加载失败，请稍后再试'); } }).finally(() => {
      pending.delete(id); detailLoading.delete(id);
      if (!disposed && favorites.value.includes(id) && details.has(id)) rememberFavoriteItem(id);
      if (!disposed && !initialItem && !missingDetails.has(id) && relevant(id)
        && (detailId === id || withRatings && cardOwners.get(id) !== 0)) void loadRatings(id);
    });
    pending.set(id, task); return task;
  }
  function loadCredits(id: string, force = false): Promise<void> {
    if (pendingCredits.has(id)) return pendingCredits.get(id)!;
    const cached = credits.get(id);
    if (!force && cached && !cached.revalidating && Object.values(cached.sources).every(source => !source.error && source.fetchedAt && Date.now() - Date.parse(source.fetchedAt) < 24 * 3_600_000)) return Promise.resolve();
    creditsLoading.add(id); creditsErrors.delete(id);
    const controller = new AbortController(); controllers.add(controller);
    const apply = (data: AnimeCredits) => {
      if (disposed || controller.signal.aborted) return;
      const previous = new Map(credits.get(id)?.cast.map(character => [character.id, character]));
      data.cast = data.cast.map(character => { const old = previous.get(character.id); return old?.originalName ? { ...character, name: old.name, originalName: old.originalName } : character; });
      credits.set(id, data); void loadCharacterNames(id);
    };
    const task = (async () => {
      const url = `/api/anime/${encodeURIComponent(id)}/credits`;
      const data = await json<AnimeCredits>(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) }); apply(data);
      if (data.revalidating === true && relevant(id)) { confirmations.add(controller); apply(await json<AnimeCredits>(`${url}?wait=1`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })); }
    })().catch(() => { if (!disposed && controller.signal.reason !== 'route-changed') creditsErrors.set(id, '制作与配音信息加载失败，请稍后再试'); }).finally(() => { confirmations.delete(controller); controllers.delete(controller); pendingCredits.delete(id); creditsLoading.delete(id); });
    pendingCredits.set(id, task); return task;
  }
  async function loadCharacterNames(id: string, all = false): Promise<void> {
    const current = credits.get(id); if (!current?.cast.length) return;
    characterNameErrors.delete(id);
    const tasks: Promise<void>[] = [], count = all ? current.cast.length : Math.min(8, current.cast.length);
    for (let offset = 0; offset < count; offset += 8) {
      const group = current.cast.slice(offset, offset + 8);
      if (group.every(character => character.linked && character.originalName)) continue;
      const ids = group.map(character => character.id).join(',');
      const key = `${id}:${offset}:${ids}`;
      if (Date.now() - (namedPages.get(key) ?? 0) < 24 * 3_600_000) continue;
      const pending = pendingNames.get(key); if (pending) { tasks.push(pending); continue; }
      characterNamesLoading.add(id);
      const controller = new AbortController(); controllers.add(controller);
      const apply = (result: CharacterNames) => {
        if (disposed || controller.signal.aborted) return;
        const names = new Map(result.names.map(name => [name.id, name]));
        const latest = credits.get(id); if (latest) latest.cast = latest.cast.map(character => { const name = names.get(character.id); return name && (!character.originalName || !result.error) ? { ...character, name: name.name, originalName: name.originalName } : character; });
        if (result.error) characterNameErrors.set(id, result.error); else if (result.revalidating !== true) namedPages.set(key, Date.now());
      };
      const task = (async () => {
        const url = `/api/anime/${encodeURIComponent(id)}/character-names?offset=${offset}`;
        const data = await json<CharacterNames>(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) }); apply(data);
        if (data.revalidating === true && relevant(id)) { confirmations.add(controller); apply(await json<CharacterNames>(`${url}&wait=1`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })); }
      })().catch(() => { if (!disposed && controller.signal.reason !== 'route-changed') characterNameErrors.set(id, '中文角色名加载失败，请稍后再试'); }).finally(() => {
        confirmations.delete(controller); controllers.delete(controller);
        pendingNames.delete(key); if (![...pendingNames.keys()].some(key => key.startsWith(`${id}:`))) characterNamesLoading.delete(id);
      });
      pendingNames.set(key, task); tasks.push(task);
    }
    await Promise.all(tasks);
  }
  async function toggleFavorite(target: string | CatalogSearchItem) {
    const id = typeof target === 'string' ? target : target.id;
    const adding = !favorites.value.includes(id);
    await favoritesLock(async () => {
      const latest = readFavorites(storage);
      if (latest.error) { notify(latest.error, 'error'); return; }
      const next = adding ? [...new Set([...latest.ids, id])] : latest.ids.filter(x => x !== id);
      const result = saveFavorites(storage, next);
      if (!result.saved) { notify(result.error!, 'error'); return; }
      if (adding) await rememberFavoriteItem(target, true);
      favorites.value = next;
    });
  }
  async function relinkFavorite(id: string, target: CatalogSearchItem): Promise<boolean> {
    let done = false;
    try {
      await favoritesLock(async () => {
        const latest = readFavorites(storage);
        if (latest.error) throw new Error(latest.error);
        if (!watchCatalog.missing.has(id) || latest.ids.includes(id) !== favorites.value.includes(id)) throw new Error('追番列表已改变，请重试');
        const next = [...new Set(latest.ids.map(key => key === id ? target.id : key))];
        const saved = latest.ids.includes(id);
        if (saved) {
          const result = saveFavorites(storage, next);
          if (!result.saved) throw new Error(result.error);
        }
        done = await library.mutateWatchlist(snapshot => {
          if (snapshot.records.some(row => row.id === target.id)) throw new Error('目标作品已有观看记录，未覆盖');
          const assigned = new Set(snapshot.memberships.filter(row => row.animeId === target.id).map(row => row.listId));
          const memberships = snapshot.memberships.filter(row => row.animeId !== id || !assigned.has(row.listId))
            .map(row => row.animeId === id ? { ...row, animeId: target.id } : row);
          const titles = snapshot.titles.filter(row => row.id !== id);
          if (!titles.some(row => row.id === target.id)) titles.push(watchTitle({ ...target, aliases: [] }, target.releaseEpisodes));
          return { ...snapshot, titles, memberships, records: snapshot.records.map(row => row.id === id ? { ...row, id: target.id } : row) };
        });
        if (!done) {
          if (saved && !saveFavorites(storage, latest.ids).saved) throw new Error('追番列表恢复失败，原记录仍在归档中');
          return;
        }
        favorites.value = next;
        notify('已重新关联作品');
      });
    } catch (error) { notify(error instanceof Error ? error.message : '重新关联失败', 'error'); }
    return done;
  }
  function setTimezone(zone: Timezone) {
    timezone.value = zone;
    try { storage.setItem('anime-calendar:timezone', zone); } catch { notify('时区已切换，但保存失败'); }
  }
  function downloadFavorites() {
    const blob = new Blob([exportBackup(favorites.value, new Date().toISOString())], { type: 'application/json' });
    const url = URL.createObjectURL(blob), anchor = document.createElement('a'); anchor.href = url; anchor.download = `anime-calendar-${new Date().toISOString().slice(0, 10)}.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { catalog, status, seasons, searchCatalog, searchDiscovery, seasonDiscovery, loadSearchYears, lastCatalogSearch, seasonRatings, seasonBadges, ratingSummaries, ratingsLoading, ratingErrors, loadRatings, observeCard, loading, missingIds, unresolvedIds, viewError, loadPage, retryView, notice, favorites, timezone, weeklyLayout, setWeeklyLayout, catalogColumns, setCatalogColumns, details, episodeCount, singleWork, detailLoading, detailErrors, credits, creditsLoading, creditsErrors, characterNamesLoading, characterNameErrors, now, currentSeason, appearance, browse, notify, initialize, refresh, loadDetail, loadCredits, loadCharacterNames, toggleFavorite, relinkFavorite, setTimezone, downloadFavorites, ...library, watchCatalog, watchReference, pendingWatchIds, watchNextEvents, watchReferenceLoading, watchReferenceError, retryWatchCatalog };
}
export type AppState = ReturnType<typeof createAppState>;
export const appKey: InjectionKey<AppState> = Symbol('anime-calendar');
export function useAppState(): AppState { const value = inject(appKey); if (!value) throw new Error('应用状态尚未初始化'); return value; }
