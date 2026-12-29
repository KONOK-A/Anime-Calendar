import { computed, ref, watch, type Ref } from 'vue';
import { normalizeSearchTitle, SEARCH_PAGE_SIZE } from '../shared/catalog-search';
import { discoveryParams, type DiscoveryQuery, type Suggestion } from '../shared/discovery';
import { hasFilters, searchFilters } from './discovery';
import { useAppState } from './state';

export function useSearchResults(
  term: Ref<string>, more: Ref<number>, kind: Ref<Suggestion['kind'] | undefined>, resetChoices: () => void,
) {
  const state = useAppState();
  const search = state.browse.search;
  search.criteria ??= {};
  const criteria = computed(() => search.criteria!);
  const filters = computed(() => searchFilters(criteria.value));
  const query = computed<DiscoveryQuery>(() => ({
    timezone: state.timezone.value,
    q: normalizeSearchTitle(term.value) ? term.value : '',
    filters: filters.value, sort: criteria.value.sort, more: more.value, kind: kind.value,
  }));
  const hasQuery = computed(() => Boolean(query.value.q || hasFilters(criteria.value)));
  const key = computed(() => discoveryParams(query.value).toString() +
    (criteria.value.hideSaved ? '|' + state.favorites.value.join(',') : ''));

  // A page change can reuse the total for pagination, but never the old rows.
  const lastMatch = computed(() => {
    const last = state.lastCatalogSearch.value;
    return last?.key === key.value ? last : undefined;
  });
  const pages = computed(() => Math.max(1, Math.ceil((lastMatch.value?.result.total ?? 0) / SEARCH_PAGE_SIZE)));
  const result = computed(() => lastMatch.value?.requestedPage === search.page ? lastMatch.value.result : undefined);
  const page = computed(() => result.value?.page ?? search.page);

  const searching = ref(false), error = ref(''), attempts = ref(0);
  function retry() { attempts.value++; }
  const catalogUpdated = () => state.status.value?.sources.catalog.fetchedAt;
  watch([term, key, () => search.page, catalogUpdated, attempts], ([value, queryKey, requestedPage], [previousTerm], cleanup) => {
    error.value = '';
    resetChoices();
    searching.value = hasQuery.value;
    if (!searching.value) return;

    const controller = new AbortController();
    const current = () => !controller.signal.aborted && key.value === queryKey && search.page === requestedPage;
    async function request() {
      try {
        const data = await state.searchDiscovery({ ...query.value, page: requestedPage }, controller.signal, criteria.value.hideSaved);
        if (current()) state.lastCatalogSearch.value = { key: queryKey, requestedPage, result: data };
      } catch {
        if (current()) error.value = '搜索失败，请稍后再试';
      } finally {
        if (current()) searching.value = false;
      }
    }
    // Only debounce typing. Restored searches, paging and filter changes run immediately.
    const typing = value && previousTerm !== undefined && value !== previousTerm;
    const timer = typing ? window.setTimeout(request, 180) : undefined;
    cleanup(() => { window.clearTimeout(timer); controller.abort(); });
    if (timer === undefined) void request();
  }, { immediate: true });

  return { criteria, filters, hasQuery, key, lastMatch, result, pages, page, searching, error, retry };
}
