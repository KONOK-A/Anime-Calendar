import { computed, onUnmounted, shallowRef, watch, type Ref } from 'vue';
import { createWorkMatcher, indexWorkTitles, normalizeSearchTitle } from '../../shared/catalog-search';
import { WATCHLIST_PAGE_SIZE, type WatchBrowse } from '../browse';
import { defaultWatchRecord, type WatchRecord, type WatchTitle } from './model';

interface WatchResultsSource {
  scope: Ref<readonly string[]>;
  savedIds: Ref<ReadonlyMap<string, number>>;
  records: Ref<ReadonlyMap<string, WatchRecord>>;
  titles: ReadonlyMap<string, WatchTitle>;
}

export function useWatchResults(browse: WatchBrowse, { scope, savedIds, records, titles }: WatchResultsSource) {
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  const quarterOptions = computed(() => {
    const seasons = new Set<string>();
    for (const id of scope.value) {
      const season = titles.get(id)?.season;
      if (season) seasons.add(season);
    }
    return [...seasons].sort().reverse();
  });
  const hasFilters = computed(() => !!(browse.query.trim() || browse.status || browse.season));
  const searchIndex = computed(() => new Map(scope.value.map(id => {
    const item = titles.get(id);
    const names = item ? [item.title, item.originalTitle, ...item.aliases, id] : [id];
    return [id, indexWorkTitles(names)];
  })));

  // Only filtering and sorting see the old record during consecutive increments.
  // The card still displays live progress, even when its status changes.
  const held = shallowRef(new Map<string, WatchRecord>());
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  function releasePositions() {
    clearTimeout(releaseTimer);
    if (held.value.size) held.value = new Map();
  }
  function holdPosition(id: string) {
    if (!held.value.has(id)) held.value = new Map(held.value).set(id, records.value.get(id) ?? defaultWatchRecord(id));
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(releasePositions, 3500);
  }
  watch(() => [browse.section, browse.listId, browse.sort, browse.page, browse.status, browse.query, browse.season], releasePositions);
  onUnmounted(() => clearTimeout(releaseTimer));

  const orderingRecords = computed(() => {
    if (!held.value.size) return records.value;
    const result = new Map(records.value);
    for (const [id, entry] of held.value) result.set(id, entry);
    return result;
  });
  const recordTimes = computed(() => {
    const times = new Map<string, number>();
    for (const [id, entry] of orderingRecords.value) if (entry.updatedAt) times.set(id, Date.parse(entry.updatedAt));
    return times;
  });
  function planDate(id: string) {
    const entry = orderingRecords.value.get(id);
    return entry && entry.status !== 'completed' && entry.status !== 'dropped' ? entry.plannedDate : null;
  }

  function compare(a: string, b: string) {
    const ranks = savedIds.value;
    if (browse.section === 'archive' && ranks.has(a) !== ranks.has(b)) return ranks.has(a) ? -1 : 1;
    if (browse.sort === 'title') {
      const left = titles.get(a), right = titles.get(b);
      return Number(!left) - Number(!right) || collator.compare(left?.title ?? a, right?.title ?? b) || a.localeCompare(b);
    }
    if (browse.sort === 'date') {
      const byDate = (planDate(a) ?? 'z').localeCompare(planDate(b) ?? 'z');
      if (byDate) return byDate;
    }
    if (browse.sort === 'recent') {
      const timeA = recordTimes.value.get(a) ?? -Infinity;
      const timeB = recordTimes.value.get(b) ?? -Infinity;
      if (timeA !== timeB) return timeB - timeA;
    }
    return (ranks.get(b) ?? -1) - (ranks.get(a) ?? -1) || a.localeCompare(b);
  }

  const match = computed(() => {
    const matches = normalizeSearchTitle(browse.query) ? createWorkMatcher(browse.query) : null;
    return scope.value.filter(id =>
      (!matches || matches(searchIndex.value.get(id)!, titles.get(id)) >= 0)
      && (!browse.status || (orderingRecords.value.get(id)?.status ?? 'wanted') === browse.status)
      && (!browse.season || titles.get(id)?.season === browse.season)
    ).sort(compare);
  });
  const sortHint = computed(() => {
    const ids = match.value;
    if (!ids.length) return '';
    if (browse.sort === 'recent' && !ids.some(id => recordTimes.value.has(id))) return '还没有记录，按加入时间排列';
    if (browse.sort === 'date' && !ids.some(planDate)) return '还没有计划日期，按加入时间排列';
    return '';
  });
  const pages = computed(() => Math.max(1, Math.ceil(match.value.length / WATCHLIST_PAGE_SIZE)));
  const pageIds = computed(() => match.value.slice((browse.page - 1) * WATCHLIST_PAGE_SIZE, browse.page * WATCHLIST_PAGE_SIZE));
  return { quarterOptions, hasFilters, match, sortHint, pages, pageIds, holdPosition, releasePositions };
}
