import { formatLabels, type WorkFormat } from '../shared/work-format';
import { reactive, watch } from 'vue';
import type { SeasonSort } from './season-sort';
import { WATCH_STATUSES, type WatchStatus } from './watchlist/model';
import { isDiscoveryTag, type DiscoveryTag } from '../shared/discovery';
import { restoreCriteria, type SearchCriteria } from './discovery';
import { SEARCH_QUERY_LIMIT } from '../shared/catalog-search';

export const WATCHLIST_PAGE_SIZE = 12;

export interface SeasonBrowse { query: string; type: '' | WorkFormat; page: number; sort?: SeasonSort;
  airing?: '' | 'upcoming' | 'airing' | 'paused' | 'ended' | 'unknown';
  adaptation?: '' | import('../shared/adaptation').Adaptation;
  hideSaved?: boolean;
  tags?: DiscoveryTag[];
  studios?: number[];
}
export interface WatchBrowse {
  section: 'plan' | 'all' | 'inbox' | 'lists' | 'archive';
  listId: string;
  query: string;
  status: '' | WatchStatus;
  season: string;
  sort: 'recent' | 'added' | 'date' | 'title';
  page: number;
}
interface BrowseState {
  version: 1;
  weekly: { selectedDay: string; onlyFavorites: boolean; horizontalScroll?: Record<string, number> };
  seasons: Record<string, SeasonBrowse>;
  search: { query: string; page: number; criteria?: SearchCriteria };
  watchlist: WatchBrowse;
  scroll: Record<string, number>;
  searchFrom?: string;
  detailFrom: string;
  lastSeason: string;
}
const key = 'anime-calendar:browse:v1';
export const isListRoute = (value: string) => /^#\/(weekly|favorites|search|season(?:\/\d{4}\/[1-4])?)$/.test(value);
export function useBrowseState(notify: (text: string) => void) {
  const state = reactive<BrowseState>({ version: 1, weekly: { selectedDay: '', onlyFavorites: false }, seasons: {}, search: { query: '', page: 1 }, watchlist: { section: 'plan', listId: '', query: '', status: '', season: '', sort: 'recent', page: 1 }, scroll: {}, detailFrom: '#/weekly', lastSeason: '#/season' });
  let saveErrorShown = false;
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
    if (saved?.version === 1) {
      if (typeof saved.weekly?.selectedDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(saved.weekly.selectedDay)) state.weekly.selectedDay = saved.weekly.selectedDay;
      state.weekly.onlyFavorites = saved.weekly?.onlyFavorites === true;
      if (typeof saved.search?.query === 'string') state.search.query = saved.search.query.slice(0, SEARCH_QUERY_LIMIT);
      if (Number.isSafeInteger(saved.search?.page) && saved.search.page > 0 && saved.search.page <= 99_999) state.search.page = saved.search.page;
      state.search.criteria = restoreCriteria(saved.search?.criteria);
      const watchlist = saved.watchlist as Partial<WatchBrowse> | undefined;
      if (watchlist && typeof watchlist === 'object') {
        if (watchlist.section && ['plan', 'all', 'inbox', 'lists', 'archive'].includes(watchlist.section)) state.watchlist.section = watchlist.section;
        if (typeof watchlist.listId === 'string' && /^[\w-]{1,80}$/.test(watchlist.listId)) state.watchlist.listId = watchlist.listId;
        if (typeof watchlist.query === 'string') state.watchlist.query = watchlist.query.slice(0, 500);
        if (watchlist.status && WATCH_STATUSES.includes(watchlist.status)) state.watchlist.status = watchlist.status;
        if (typeof watchlist.season === 'string' && /^(?:\d{4}-[1-4]|unknown)$/.test(watchlist.season)) state.watchlist.season = watchlist.season;
        if (watchlist.sort && ['recent', 'added', 'date', 'title'].includes(watchlist.sort)) state.watchlist.sort = watchlist.sort;
        if (typeof watchlist.page === 'number' && Number.isSafeInteger(watchlist.page) && watchlist.page > 0) state.watchlist.page = Math.min(Math.ceil(30_000 / WATCHLIST_PAGE_SIZE), watchlist.page);
      }
      for (const [view, position] of Object.entries(saved.weekly?.horizontalScroll ?? {})) {
        if (/^(Asia\/Shanghai|Asia\/Tokyo)\|\d{4}-\d{2}-\d{2}\|rows\|(all|favorites)$/.test(view) && typeof position === 'number' && Number.isFinite(position) && position >= 0) (state.weekly.horizontalScroll ??= {})[view] = position;
      }
      if (typeof saved.searchFrom === 'string' && (isListRoute(saved.searchFrom) || /^#\/anime\/(bgm:\d+|bd:[\w-]+)$/.test(saved.searchFrom)) && saved.searchFrom !== '#/search') state.searchFrom = saved.searchFrom;
      if (typeof saved.detailFrom === 'string' && isListRoute(saved.detailFrom)) state.detailFrom = saved.detailFrom;
      if (typeof saved.lastSeason === 'string' && saved.lastSeason.startsWith('#/season') && isListRoute(saved.lastSeason)) state.lastSeason = saved.lastSeason;
      for (const [route, position] of Object.entries(saved.scroll ?? {})) if (isListRoute(route) && typeof position === 'number' && Number.isFinite(position) && position >= 0) state.scroll[route] = position;
      for (const [season, entry] of Object.entries(saved.seasons ?? {})) {
        if (!/^\d{4}-[1-4]$/.test(season) || !entry || typeof entry !== 'object') continue;
        const value = entry as Partial<SeasonBrowse>;
        state.seasons[season] = { query: typeof value.query === 'string' ? value.query.slice(0, 500) : '', type: value.type && Object.hasOwn(formatLabels, value.type) ? value.type : '', page: Number.isSafeInteger(value.page) && value.page! > 0 ? value.page! : 1, sort: value.sort === 'rating' ? 'rating' : 'premiere',
          airing: value.type !== 'movie' && value.airing && ['upcoming','airing','paused','ended','unknown'].includes(value.airing) ? value.airing : '',
          adaptation: value.adaptation && ['漫改','小说改','原创','游戏改'].includes(value.adaptation) ? value.adaptation : '',
          hideSaved: value.hideSaved === true,
          tags: Array.isArray(value.tags) ? value.tags.filter(isDiscoveryTag) : [],
          studios: Array.isArray(value.studios) ? value.studios.filter(Number.isSafeInteger) : [],
        };
      }
    }
  } catch { notify('未能恢复上次的浏览位置'); }
  watch(state, () => {
    try { window.sessionStorage.setItem(key, JSON.stringify(state)); }
    catch { if (!saveErrorShown) { saveErrorShown = true; notify('浏览位置和筛选保存失败，刷新后会重置'); } }
  }, { deep: true, flush: 'post' });
  return state;
}
