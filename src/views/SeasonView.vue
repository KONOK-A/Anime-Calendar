<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { getAiringStatus, seasonLabel } from '../../shared/schedule';
import { formatLabels, supportsAiringFilter, workFormat } from '../../shared/work-format';
import { createWorkMatcher, normalizeSearchTitle, SEARCH_QUERY_LIMIT } from '../../shared/catalog-search';
import { resolveAdaptation } from '../../shared/adaptation';
import { useAppState } from '../state';
import type { CatalogColumns } from '../presentation';
import { matchesTags, MAX_CREDIT_SELECTION, type SeasonDiscovery, type Suggestion } from '../../shared/discovery';
import { useFormatNotice, type SearchCriteria } from '../discovery';
import SeasonChoices from '../components/SeasonChoices.vue';
import AnimeCard from '../components/AnimeCard.vue';
import SeasonImprint from '../components/SeasonImprint.vue';
import CompactPagination from '../components/CompactPagination.vue';
import Icon from '../components/Icon.vue';
import { sortSeasonAnime } from '../season-sort';
import type { SeasonSort } from '../season-sort';
import { resolveRatingSummary } from '../rating-display';
import { ratingItemIdentity } from '../season-ratings';
const props = defineProps<{ season?: string }>(), state = useAppState();
const resultsHeading = ref<HTMLElement>();
const searchInput = ref<HTMLInputElement>();
const sortPicker = ref<HTMLSelectElement>();
const filtersOpen = ref(false);
const filterButton = ref<HTMLButtonElement>();
const airingChoices = { '': '全部', upcoming: '未开播', airing: '连载中', paused: '暂停', ended: '已完结', unknown: '待定' } as const;
const adaptations = ['', '原创', '漫改', '小说改', '游戏改'] as const;
const columnOptions: { count: CatalogColumns; label: string; columns: number; rows: number }[] = [
  { count: 4, label: '舒展布局', columns: 2, rows: 2 },
  { count: 5, label: '标准布局', columns: 3, rows: 2 },
  { count: 6, label: '紧凑布局', columns: 3, rows: 3 },
];
const season = computed(() => props.season ?? state.currentSeason.value);
const year = computed(() => season.value.split('-')[0]!), quarter = computed(() => Number(season.value.split('-')[1]));
const years = computed(() => [...new Set([year.value, String(new Date(state.now.value).getUTCFullYear()), String(new Date(state.now.value).getUTCFullYear() + 1), ...state.seasons.value.map(x => x.season.split('-')[0]!).filter(x => /^\d{4}$/.test(x))])].sort((a, b) => Number(b) - Number(a)));
watch(season, value => { state.browse.seasons[value] ??= { query: '', type: '', page: 1 }; }, { immediate: true });
const view = computed(() => state.browse.seasons[season.value]!);
const query = computed({ get: () => view.value.query, set: value => { view.value.query = value; } });
const { notice: formatNotice, update: notifyFormat } = useFormatNotice();
const type = computed({ get: () => view.value.type, set: value => {
  const cleared = value === 'movie' && !!view.value.airing;
  if (cleared) view.value.airing = '';
  notifyFormat(cleared);
  view.value.type = value;
} });
const page = computed({ get: () => view.value.page, set: value => { view.value.page = value; } });
const sort = computed<SeasonSort>({ get: () => view.value.sort ?? 'premiere', set: value => { view.value.sort = value; } });
const seasonItems = computed(() => (state.catalog.value?.items ?? []).filter(item => item.season === season.value));
// Sort the public matches before pagination. Never send a private favorites exclusion list.
const rankingIds = computed(() => candidates.value.map(item => item.id).sort());
const needsRanking = computed(() => sort.value === 'rating' && filtered.value.length > 1);
const seasonRatingIdentity = computed(() => needsRanking.value ? candidates.value.map(ratingItemIdentity).sort().join(',') : '');
const ratingOwner = {}, ratings = state.seasonRatings;
const usableRatings = computed(() => ratings.snapshot.value?.scope.season === season.value && ratings.snapshot.value.ids.slice().sort().join(',') === rankingIds.value.join(','));
const displayedSort = computed<SeasonSort>(() => sort.value === 'rating' && usableRatings.value ? 'rating' : 'premiere');
const summaries = computed(() => {
  const items = new Map(seasonItems.value.map(item => [item.id, item]));
  return new Map(usableRatings.value ? ratings.snapshot.value!.entries.map(entry => [entry.id, entry.summary ?? resolveRatingSummary(undefined, undefined, entry.rating, items.get(entry.id)?.sourceUrl ?? '', entry.fetchedAt)]) : []);
});
const scores = computed(() => new Map(usableRatings.value ? ratings.snapshot.value!.entries.map(entry => [entry.id, entry.summary ?? entry.rating]) : []));
function loadRatings() { return ratings.load(season.value, rankingIds.value, ratingOwner, seasonItems.value); }
function retryRatings() {
  void loadRatings();
  sortPicker.value?.focus();
}
onUnmounted(() => ratings.cancel(ratingOwner));
const searchTerm = computed(() => normalizeSearchTitle(query.value) ? query.value.trim() : '');
const discovery = ref<SeasonDiscovery>();
const needsDiscovery = computed(() => !!(filtersOpen.value || view.value.tags?.length || view.value.studios?.length));
const extraError = ref(false), retryDiscovery = ref(0);
const extras = computed(() => discovery.value?.season === season.value ? discovery.value : undefined);
watch([season, needsDiscovery, retryDiscovery, () => state.status.value?.sources.catalog.fetchedAt],
  async ([value, needed], previous, cleanup) => {
    if (previous[0] !== value || previous[3] !== state.status.value?.sources.catalog.fetchedAt) discovery.value = undefined;
    extraError.value = false;
    if (!needed || extras.value?.available) return;
    const controller = new AbortController();
    cleanup(() => controller.abort());
    try {
      const data = await state.seasonDiscovery(value, controller.signal);
      if (controller.signal.aborted) return;
      if (data.available) discovery.value = data;
      else extraError.value = true;
    } catch { if (!controller.signal.aborted) extraError.value = true; }
  }, { immediate: true });
function frequent<T extends string | number>(values: T[], label: (value: T) => string) {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a,b) => b[1] - a[1] || label(a[0]).localeCompare(label(b[0]), 'zh-CN'))
    .map(([id, count]) => ({ id, count, label: label(id) }));
}
const tagChoices = computed(() => frequent(Object.values(extras.value?.works ?? {}).flatMap(work => work.tags), tag => tag));
const studios = computed(() => new Map(extras.value?.studios.map(item => [item.id, item])));
const studioChoices = computed(() => frequent(Object.values(extras.value?.works ?? {}).flatMap(work => work.studios),
  id => studios.value.get(id)?.label ?? '').map(item => ({ ...item, aliases: studios.value.get(item.id)?.aliases })));
const extraApplied = computed(() => !!(view.value.tags?.length || view.value.studios?.length));
const waitingForChoices = computed(() => extraApplied.value && !extras.value && !extraError.value);
// An active filter can resolve after the first (still short) page was painted.
const initialRoute = location.hash;
const restoreY = state.browse.scroll[initialRoute] ?? 0;
if (restoreY && extraApplied.value) {
  const user = new AbortController();
  for (const event of ['wheel', 'touchstart', 'keydown']) {
    window.addEventListener(event, () => user.abort(), { passive: true, signal: user.signal });
  }
  onUnmounted(() => user.abort());
  const restored = watch([extras, extraError, () => state.loading.value], ([data, failed, loading]) => {
    if (loading || !data && !failed) return;
    restored();
    if (!user.signal.aborted && location.hash === initialRoute) window.scrollTo({ top: restoreY, behavior: 'instant' });
    user.abort();
  }, { flush: 'post' });
}
function matchesExtra(id: string) {
  if (!extraApplied.value) return true;
  if (!extras.value) return extraError.value;
  const row = extras.value.works[id];
  return !!row && matchesTags(row.tags, view.value.tags ?? [], []) &&
    (!view.value.studios?.length || view.value.studios.some(key => row.studios.includes(key)));
}
const activeFilters = computed(() => [
  view.value.airing && airingChoices[view.value.airing],
  view.value.adaptation,
  ...(view.value.tags ?? []),
  ...(view.value.studios ?? []).map(id => studios.value.get(id)?.label ?? '动画制作'),
  view.value.hideSaved && '隐藏已收藏',
].filter(Boolean));
const hasFilters = computed(() => Boolean(searchTerm.value || type.value || activeFilters.value.length));
const names = computed(() => new Map(seasonItems.value.map(item =>
  [item.id, [item.title, item.originalTitle, ...item.aliases].map(normalizeSearchTitle)])));
const adaptationById = computed(() => new Map(seasonItems.value.map(item => {
  const detail = state.details.get(item.id);
  const label = resolveAdaptation(item.adaptation, detail);
  return [item.id, label];
})));
const unclassified = computed(() => seasonItems.value.filter(item => !adaptationById.value.get(item.id)).length);
const saved = computed(() => new Set(state.favorites.value));
const candidates = computed(() => {
  const { airing, adaptation } = view.value;
  const snapshot = state.catalog.value;
  const match = createWorkMatcher(searchTerm.value);
  return seasonItems.value.filter(item =>
    matchesExtra(item.id) && (!type.value || workFormat(item) === type.value)
    && (!airing || snapshot && supportsAiringFilter(item) && getAiringStatus(item, snapshot, state.now.value) === airing)
    && (!adaptation || adaptationById.value.get(item.id) === adaptation)
    && (!searchTerm.value || match(names.value.get(item.id)!, item) >= 0));
});
const filtered = computed(() => view.value.hideSaved ? candidates.value.filter(item => !saved.value.has(item.id)) : candidates.value);
const matching = computed(() => sortSeasonAnime(filtered.value, displayedSort.value, scores.value, state.timezone.value, state.catalog.value?.overrides.events));
watch([season, seasonRatingIdentity, () => state.loading.value], (_, __, cleanup) => {
  if (!needsRanking.value || state.loading.value) { ratings.cancel(ratingOwner); return; }
  // Don't start an upstream ranking for every intermediate search keystroke.
  if (searchTerm.value) {
    ratings.cancel(ratingOwner);
    const timer = window.setTimeout(loadRatings, 180);
    cleanup(() => window.clearTimeout(timer));
  } else void loadRatings();
}, { immediate: true });
const ratingStatus = computed(() => {
  if (!needsRanking.value) return '';
  if (!ratings.loading.value) return ratings.error.value ?? '';
  if (usableRatings.value) return '';
  const { processed, total } = ratings.progress.value;
  return `正在加载评分 ${processed}/${total}`;
});
const pages = computed(() => Math.max(1, Math.ceil(matching.value.length / 24))), visible = computed(() => matching.value.slice((page.value - 1) * 24, page.value * 24));
watch([query, type, season, sort, () => view.value.airing, () => view.value.adaptation, () => view.value.hideSaved, () => view.value.tags, () => view.value.studios], (value, previous) => {
  if (value[2] === previous[2]) page.value = 1;
});
watch([season, pages, page, waitingForChoices, () => state.loading.value], () => {
  if (state.loading.value || !state.catalog.value || waitingForChoices.value) return;
  const valid = Math.max(1, Math.min(pages.value, page.value));
  if (page.value !== valid) page.value = valid;
}, { immediate: true });
function changeYear(event: Event) { window.location.hash = `#/season/${(event.target as HTMLSelectElement).value}/${quarter.value}`; }
function changeQuarter(event: Event) { window.location.hash = `#/season/${year.value}/${(event.target as HTMLSelectElement).value}`; }
function clearQuery() {
  query.value = '';
  searchInput.value?.focus({ preventScroll: true });
}
function clearFilters() {
  query.value = '';
  type.value = '';
  clearExtraFilters();
  searchInput.value?.focus();
}
function clearExtraFilters() {
  view.value.airing = '';
  view.value.adaptation = '';
  view.value.hideSaved = false;
  view.value.tags = [];
  view.value.studios = [];
}
function collapseFilters() {
  filtersOpen.value = false;
  filterButton.value?.focus({ preventScroll: true });
}
// The hash also works when the browser opens the native link in a new tab.
const searchLink = computed(() => {
  const { tags = [], studios: companies = [], airing, adaptation, hideSaved } = view.value;
  if (companies.length > MAX_CREDIT_SELECTION) return;
  const params = new URLSearchParams({ season: season.value });
  if (searchTerm.value) params.set('q', searchTerm.value.slice(0, SEARCH_QUERY_LIMIT));
  const selected: Suggestion[] = [
    ...tags.map(id => ({ kind: 'tag' as const, id, label: id })),
    ...companies.map(id => ({ kind: 'studio' as const, id, label: studios.value.get(id)?.label ?? '动画制作 #' + id })),
  ];
  const criteria: SearchCriteria = {
    selected: selected.length ? selected : undefined, type: type.value || undefined,
    airing: airing || undefined, adaptation: adaptation || undefined, hideSaved: hideSaved || undefined,
    sort: sort.value === 'rating' ? 'rating' : undefined,
  };
  if (Object.values(criteria).some(Boolean)) params.set('filters', JSON.stringify(criteria));
  return '#/search?' + params;
});
function explainSelectionLimit() {
  if (!searchLink.value) state.notify(`全站搜索最多选择 ${MAX_CREDIT_SELECTION} 家制作公司，请先减少选择。`, 'info');
}
async function changePage(value: number) {
  page.value = Math.max(1, Math.min(pages.value, value));
  await nextTick();
  resultsHeading.value?.focus({ preventScroll: true });
  resultsHeading.value?.scrollIntoView({ block: 'start', behavior: 'instant' });
}
</script>
<template>
  <section class="catalog-page">
    <header class="view-heading catalog-heading" :data-quarter="quarter">
      <div class="season-title">
        <h1>季度目录<span class="heading-dot">.</span></h1>
        <span class="season-count"><strong>{{ seasonItems.length }}</strong> 部作品</span>
      </div>
      <nav class="season-rail" aria-label="同年季度">
        <a v-for="index in 4" :key="index" :href="`#/season/${year}/${index}`"
          :aria-label="`${seasonLabel(`${year}-${index}`)}，${(index - 1) * 3 + 1}月`" :aria-current="quarter === index ? 'page' : undefined">
          <i aria-hidden="true" />{{ (index - 1) * 3 + 1 }}月
        </a>
      </nav>
      <SeasonImprint :year="year" :quarter="quarter" />
    </header>
    <div class="season-toolbar">
      <div class="season-switch">
        <select class="catalog-picker year-picker" aria-label="年份" :value="year" @change="changeYear"><option v-for="value in years" :key="value" :value="value">{{ value }} 年</option></select>
        <select class="catalog-picker quarter-picker" aria-label="季度" :value="quarter" @change="changeQuarter"><option value="1">冬季 · 1—3月</option><option value="2">春季 · 4—6月</option><option value="3">夏季 · 7—9月</option><option value="4">秋季 · 10—12月</option></select>
      </div>
      <div class="catalog-filters">
        <div class="search-field">
          <Icon name="search" :size="18" />
          <input ref="searchInput" v-model="query" type="search" enterkeyhint="search" :maxlength="SEARCH_QUERY_LIMIT" aria-label="搜索作品" placeholder="搜索本季作品" />
          <button v-if="query" class="search-clear" type="button" aria-label="清空搜索" title="清空搜索" @click="clearQuery"><Icon name="close" :size="15" /></button>
          <a class="catalog-search-link" :href="searchLink" role="link" @click="explainSelectionLimit"
            :tabindex="searchLink ? undefined : 0" @keydown.enter="explainSelectionLimit">全站搜索<Icon name="chevron" :size="13" /></a>
        </div>
        <select v-model="type" class="catalog-picker type-picker" aria-label="作品类型"><option value="">全部类型</option><option v-for="(name, key) in formatLabels" :key="key" :value="key">{{ key === 'tv' ? 'TV 动画' : key === 'web' ? 'Web 动画' : name }}</option></select>
        <select ref="sortPicker" v-model="sort" class="catalog-picker sort-picker" aria-label="作品排序"><option value="premiere">时间顺序</option><option value="rating">评分从高到低</option></select>
        <div class="catalog-density" role="group" aria-label="每行作品数量" :style="{ '--density-index': state.catalogColumns.value - 4 }"><span class="density-marker" aria-hidden="true" />
          <button v-for="option in columnOptions" :key="option.count" type="button" :aria-label="`每行显示${option.count}部`" :title="option.label" :aria-pressed="state.catalogColumns.value === option.count" @click="state.setCatalogColumns(option.count)">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><g v-for="row in option.rows" :key="row"><rect v-for="column in option.columns" :key="column" :x="3 + (column - 1) * (21 / option.columns)" :y="3 + (row - 1) * (21 / option.rows)" :width="21 / option.columns - 3" :height="21 / option.rows - 3" rx="1" /></g></svg>
          </button>
        </div>
      </div>
    </div>
    <div class="catalog-results">
      <div class="section-heading" :class="{ 'has-pager': pages > 1 }">
        <h2 id="season-results" ref="resultsHeading" tabindex="-1">{{ seasonLabel(season) }}</h2>
        <button ref="filterButton" type="button" class="catalog-filter-toggle" aria-label="更多筛选" aria-controls="season-filters"
          :aria-expanded="filtersOpen" :class="{ applied: activeFilters.length }" @click="filtersOpen = !filtersOpen" @keydown.esc="collapseFilters">
          <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" aria-hidden="true">
            <path d="M2 6h3m4 0h9M2 14h9m4 0h3"/><circle cx="7" cy="6" r="2"/><circle cx="13" cy="14" r="2"/>
          </svg>
          <span>筛选</span><strong v-if="activeFilters.length">{{ activeFilters.length }}</strong>
        </button>
        <div class="catalog-result-tools">
          <p class="catalog-result-meta">
            <span aria-live="polite">{{ hasFilters && !waitingForChoices && !state.loading.value && state.catalog.value ? `找到 ${matching.length} 部作品` : '' }}</span>
            <span v-if="formatNotice" role="status">{{ formatNotice }}</span>
            <span v-else-if="activeFilters.length && !filtersOpen">{{ activeFilters.join(' · ') }}</span>
            <span v-if="needsRanking">{{ displayedSort === 'rating' ? '评分从高到低' : ratings.loading.value ? '评分加载中，暂按时间顺序' : '暂按时间顺序' }}</span>
          </p>
          <div class="rating-status">
            <span aria-live="polite">{{ ratingStatus }}</span>
            <button v-if="ratingStatus && !ratings.loading.value" type="button" class="button" @click="retryRatings">重试</button>
          </div>
          <CompactPagination v-if="pages > 1" class="catalog-quick-pagination" :page="page" :pages="pages" label="顶部作品分页" @change="page = $event" />
        </div>
      </div>
      <div v-if="extraError && needsDiscovery" class="inline-error" role="status">
        <span>题材与制作资料暂不可用，当前仅按其他条件显示。</span>
        <button type="button" class="text-button" @click="retryDiscovery++">重试</button>
      </div>
      <div v-show="filtersOpen" id="season-filters" class="season-filter-panel" @keydown.esc="collapseFilters">
        <div v-if="type !== 'movie'" role="group" aria-label="播出状态">
          <span>播出状态</span>
          <button v-for="(label, key) in airingChoices" :key="key" type="button" :aria-pressed="(view.airing ?? '') === key" @click="view.airing = key">{{ label }}</button>
        </div>
        <div role="group" aria-label="原作类型">
          <span>原作类型</span>
          <button v-for="label in adaptations" :key="label" type="button" :aria-pressed="(view.adaptation ?? '') === label" @click="view.adaptation = label">{{ label || '全部' }}</button>
        </div>
        <template v-if="filtersOpen && extras">
          <SeasonChoices :key="season + '-tags'" label="题材" :options="tagChoices" :selected="view.tags" @change="view.tags = $event" />
          <SeasonChoices :key="season + '-studios'" label="动画制作" :options="studioChoices" :selected="view.studios" searchable @change="view.studios = $event" />
        </template>
        <div class="season-filter-actions">
          <label class="checkbox-label"><input type="checkbox" v-model="view.hideSaved" />隐藏已收藏</label>
          <small v-if="unclassified">还有 {{ unclassified }} 部未识别原作类型</small>
          <button type="button" :disabled="!activeFilters.length" @click="clearExtraFilters">重置</button>
          <button type="button" @click="collapseFilters">收起</button>
        </div>
      </div>
    <div v-if="visible.length" class="poster-grid" :data-density="state.catalogColumns.value" :style="{ '--catalog-columns': state.catalogColumns.value }"><AnimeCard v-for="anime in visible" :key="anime.id" :anime="anime" :summary-override="displayedSort === 'rating' ? summaries.get(anime.id) : undefined" /></div>
    <div v-else-if="state.loading.value" class="empty-state" role="status"><Icon name="refresh" :size="28" class="spinning" /><h2>加载中…</h2></div>
    <div v-else-if="state.viewError.value && !state.catalog.value" class="empty-state"><h2>作品加载失败</h2><button class="button" @click="state.retryView">重试</button></div>
    <div v-else-if="waitingForChoices" class="empty-state" role="status">正在读取本季筛选资料…</div>
    <div v-else-if="view.hideSaved && candidates.length && !matching.length" class="empty-state catalog-no-matches">
      <Icon name="bookmark" :size="20" /><h2>匹配的作品已全部加入追番</h2>
      <button class="button" @click="view.hideSaved = false">显示已收藏作品</button>
    </div>
    <div v-else-if="hasFilters && seasonItems.length" class="empty-state catalog-no-matches"><Icon name="search" :size="20" /><h2>没有匹配的作品</h2><button class="button" @click="clearFilters">清除筛选</button></div>
    <div v-else class="empty-state"><Icon name="search" :size="36" /><h2>这个季度还没有作品</h2><button class="button" :disabled="state.status.value?.refreshing" @click="state.refresh">刷新数据</button></div>
    </div>
    <nav v-if="pages > 1" class="pagination" aria-label="作品分页"><button class="button" :disabled="page <= 1" @click="changePage(page - 1)"><Icon name="back" :size="15" />上一页</button><span>{{ page }} / {{ pages }}</span><button class="button" :disabled="page >= pages" @click="changePage(page + 1)">下一页<Icon name="chevron" :size="15" /></button></nav>
  </section>
</template>
