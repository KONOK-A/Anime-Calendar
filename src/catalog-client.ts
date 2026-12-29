import type { CatalogView } from '../shared/types';
import { SEARCH_PAGE_SIZE, type CatalogSearchResult } from '../shared/catalog-search';
import { discoveryParams, type DiscoveryQuery, type DiscoveryResult, type SeasonDiscovery } from '../shared/discovery';
import type { CatalogRequest } from './catalog-requests';
import type { CachedData } from './data-cache';
import { isCatalogView, isCurrentCatalogView } from './data-validation';
import { json, type RequestScope } from './requests';

export type SearchPage = DiscoveryResult & { hiddenSaved?: number };

export const catalogViewHeaders = { Prefer: 'warnings=separate' };

// Restore the full status before persistence, including on older servers that return both lists.
export function mergeCatalogWarnings(view: CatalogView) {
  const warnings = view.catalog?.warnings;
  if (warnings?.length) view.status.warnings = [...new Set([...view.status.warnings, ...warnings])];
}

type ViewResponse = { data: CatalogView; etag: string | null };

export function createCatalogClient(requestScope: RequestScope, favorites: () => readonly string[]) {
  const inFlight = new Map<string, { etag: string | null; force: boolean; task: Promise<ViewResponse> }>();

  function fetchView(request: CatalogRequest, previous: CachedData<CatalogView> | undefined, force: boolean, signal?: AbortSignal) {
    // Independently cancellable reads must never share an in-flight response.
    if (signal) return readView(request, previous, force, signal);
    const key = request.scope.key;
    const pending = inFlight.get(key);
    const etag = previous?.etag ?? null;
    if (pending && (pending.force || !force && pending.etag === etag)) return pending.task;

    const task = readView(request, previous, force).finally(() => {
      if (inFlight.get(key)?.task === task) inFlight.delete(key);
    });
    inFlight.set(key, { etag, force, task });
    return task;
  }

  async function readView(request: CatalogRequest, previous: CachedData<CatalogView> | undefined, force: boolean, signal?: AbortSignal): Promise<ViewResponse> {
    const controller = requestScope.begin();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      let response: Response;
      const headers = !force && previous?.etag ? { ...catalogViewHeaders, 'if-none-match': previous.etag } : catalogViewHeaders;
      try { response = await fetch(request.url, { headers, signal: requestSignal }); }
      catch { throw new Error(controller.signal.aborted ? '加载超时，请稍后再试' : '连不上服务器，请稍后再试'); }
      if (response.status === 304) {
        if (previous?.data.catalog) return { data: previous.data, etag: previous.etag };
        response = await fetch(request.url, { headers: catalogViewHeaders, cache: 'reload', signal: requestSignal });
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
      mergeCatalogWarnings(value);
      return { data: value, etag: response.headers.get('etag') };
    } finally { clearTimeout(timeout); requestScope.release(controller); }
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
    const saved = new Set(favorites());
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

  return { fetchView, seasonDiscovery, searchDiscovery, searchCatalog };
}
