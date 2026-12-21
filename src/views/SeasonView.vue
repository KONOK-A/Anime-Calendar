<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, useId, watch } from 'vue';
import { getAiringStatus, seasonLabel } from '../../shared/schedule';
import { createCatalogMatcher, normalizeSearchTitle, SEARCH_QUERY_LIMIT } from '../../shared/catalog-search';
import { adaptationFromTags } from '../../shared/adaptation';
import { useAppState } from '../state';
import type { CatalogColumns } from '../presentation';
import AnimeCard from '../components/AnimeCard.vue';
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
const rangeGradient = `season-range-${useId()}`;
const columnOptions: { count: CatalogColumns; label: string; columns: number; rows: number }[] = [
  { count: 4, label: '舒展布局', columns: 2, rows: 2 },
  { count: 5, label: '标准布局', columns: 3, rows: 2 },
  { count: 6, label: '紧凑布局', columns: 3, rows: 3 },
];
const season = computed(() => props.season ?? state.currentSeason.value);
const year = computed(() => season.value.split('-')[0]), quarter = computed(() => season.value.split('-')[1]);
const monthRange = computed(() => [String((Number(quarter.value) - 1) * 3 + 1).padStart(2, '0'), String(Number(quarter.value) * 3).padStart(2, '0')]);
const years = computed(() => [...new Set([year.value!, String(new Date(state.now.value).getUTCFullYear()), String(new Date(state.now.value).getUTCFullYear() + 1), ...state.seasons.value.map(x => x.season.split('-')[0]!).filter(x => /^\d{4}$/.test(x))])].sort((a, b) => Number(b) - Number(a)));
watch(season, value => { state.browse.seasons[value] ??= { query: '', type: '', page: 1 }; }, { immediate: true });
const view = computed(() => state.browse.seasons[season.value]!);
const query = computed({ get: () => view.value.query, set: value => { view.value.query = value; } });
const type = computed({ get: () => view.value.type, set: value => { view.value.type = value; } });
const page = computed({ get: () => view.value.page, set: value => { view.value.page = value; } });
const sort = computed<SeasonSort>({ get: () => view.value.sort ?? 'premiere', set: value => { view.value.sort = value; } });
const seasonItems = computed(() => (state.catalog.value?.items ?? []).filter(item => item.season === season.value));
const seasonIds = computed(() => seasonItems.value.map(item => item.id).sort().join(','));
const seasonRatingIdentity = computed(() => seasonItems.value.map(ratingItemIdentity).sort().join(','));
const ratingOwner = {}, ratings = state.seasonRatings;
const usableRatings = computed(() => ratings.snapshot.value?.scope.season === season.value && ratings.snapshot.value.ids.slice().sort().join(',') === seasonIds.value && ratings.snapshot.value.entries.length === ratings.snapshot.value.total && (ratings.snapshot.value.status !== 'loading' || ratings.snapshot.value.processed === ratings.snapshot.value.total));
const displayedSort = computed<SeasonSort>(() => sort.value === 'rating' && usableRatings.value ? 'rating' : 'premiere');
const summaries = computed(() => {
  const items = new Map(seasonItems.value.map(item => [item.id, item]));
  return new Map(usableRatings.value ? ratings.snapshot.value!.entries.map(entry => [entry.id, entry.summary ?? resolveRatingSummary(undefined, undefined, entry.rating, items.get(entry.id)?.sourceUrl ?? '', entry.fetchedAt)]) : []);
});
const scores = computed(() => new Map(usableRatings.value ? ratings.snapshot.value!.entries.map(entry => [entry.id, entry.summary ?? entry.rating]) : []));
function loadRatings() { return ratings.load(season.value, seasonItems.value.map(item => item.id), ratingOwner, seasonItems.value); }
function retryRatings() {
  void loadRatings();
  sortPicker.value?.focus();
}
watch([sort, season, seasonRatingIdentity, () => state.loading.value], () => {
  if (sort.value === 'rating' && !state.loading.value && seasonItems.value.length) void loadRatings(); else ratings.cancel(ratingOwner);
}, { immediate: true });
onUnmounted(() => ratings.cancel(ratingOwner));
const searchTerm = computed(() => normalizeSearchTitle(query.value) ? query.value.trim() : '');
const extraCount = computed(() => [view.value.airing, view.value.adaptation, view.value.hideSaved].filter(Boolean).length);
const hasFilters = computed(() => Boolean(searchTerm.value || type.value || extraCount.value));
const names = computed(() => new Map(seasonItems.value.map(item =>
  [item.id, [item.title, item.originalTitle, ...item.aliases].map(normalizeSearchTitle)])));
const adaptationById = computed(() => new Map(seasonItems.value.map(item => {
  const detail = state.details.get(item.id);
  const label = detail?.adaptation === undefined ? adaptationFromTags(detail?.tags ?? []) ?? item.adaptation : detail.adaptation;
  return [item.id, label];
})));
const unclassified = computed(() => seasonItems.value.filter(item => !adaptationById.value.get(item.id)).length);
const saved = computed(() => new Set(state.favorites.value));
const matching = computed(() => {
  const { airing, adaptation, hideSaved } = view.value;
  const snapshot = state.catalog.value;
  const match = createCatalogMatcher(searchTerm.value);
  const filtered = seasonItems.value.filter(item =>
    (!type.value || item.type === type.value)
    && (!hideSaved || !saved.value.has(item.id))
    && (!airing || snapshot && getAiringStatus(item, snapshot, state.now.value) === airing)
    && (!adaptation || adaptationById.value.get(item.id) === adaptation)
    && (!searchTerm.value || match(names.value.get(item.id)!) >= 0));
  return sortSeasonAnime(filtered, displayedSort.value, scores.value, state.timezone.value);
});
const ratingStatus = computed(() => {
  if (sort.value !== 'rating' || !matching.value.length) return '';
  if (!ratings.loading.value) return ratings.error.value ?? '';
  const { processed, total } = ratings.progress.value;
  return `${usableRatings.value ? '正在更新评分' : '正在加载评分'} ${processed}/${total}`;
});
const pages = computed(() => Math.max(1, Math.ceil(matching.value.length / 24))), visible = computed(() => matching.value.slice((page.value - 1) * 24, page.value * 24));
watch([query, type, season, sort, () => view.value.airing, () => view.value.adaptation, () => view.value.hideSaved], (value, previous) => {
  if (value[2] === previous[2]) page.value = 1;
});
watch([season, pages, page, () => state.loading.value], () => {
  if (state.loading.value || !state.catalog.value) return;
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
}
function collapseFilters() {
  filtersOpen.value = false;
  filterButton.value?.focus({ preventScroll: true });
}
function carrySearch(event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !searchTerm.value) return;
  state.browse.search = { query: query.value.trim().slice(0, SEARCH_QUERY_LIMIT), page: 1 };
  state.browse.scroll['#/search'] = 0;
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
    <div class="view-heading catalog-heading"><div><h1>季度目录<span class="heading-dot">.</span></h1></div>
      <div class="season-imprint" aria-hidden="true"><span>{{ year }}</span>
        <svg class="season-range" viewBox="0 0 244 84" width="244" height="84" fill="none">
          <defs><linearGradient :id="rangeGradient" x1="0" y1="0" x2="244" y2="0" gradientUnits="userSpaceOnUse"><stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".52" /><stop class="frame-stop-rose" offset="1" /></linearGradient></defs>
          <g :stroke="`url(#${rangeGradient})`"><text x="1" y="72" textLength="82" lengthAdjust="spacingAndGlyphs">{{ monthRange[0] }}</text><path class="season-range-divider" d="M97 46h48v4H97Z" /><text x="159" y="72" textLength="82" lengthAdjust="spacingAndGlyphs">{{ monthRange[1] }}</text></g>
        </svg>
      </div>
      <div class="season-rail" aria-hidden="true"><span v-for="index in 4" :key="index" :class="{ active: Number(quarter) === index }"><i /><small>{{ (index - 1) * 3 + 1 }}月</small></span></div><span class="season-count">{{ seasonItems.length }} <small>部作品</small></span>
    </div>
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
          <a class="catalog-search-link" href="#/search" @click="carrySearch">全站搜索<Icon name="chevron" :size="13" /></a>
        </div>
        <select v-model="type" class="catalog-picker type-picker" aria-label="作品类型"><option value="">全部类型</option><option value="tv">TV 动画</option><option value="web">Web 动画</option></select>
        <select ref="sortPicker" v-model="sort" class="catalog-picker sort-picker" aria-label="作品排序"><option value="premiere">首播顺序</option><option value="rating">评分从高到低</option></select>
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
          :aria-expanded="filtersOpen" :class="{ applied: extraCount }" @click="filtersOpen = !filtersOpen" @keydown.esc="collapseFilters">
          <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" aria-hidden="true">
            <path d="M2 6h3m4 0h9M2 14h9m4 0h3"/><circle cx="7" cy="6" r="2"/><circle cx="13" cy="14" r="2"/>
          </svg>
          <span>筛选</span><strong v-if="extraCount">{{ extraCount }}</strong>
        </button>
        <div class="catalog-result-tools">
          <p class="catalog-result-meta">
            <span aria-live="polite">{{ hasFilters && !state.loading.value && state.catalog.value ? `找到 ${matching.length} 部作品` : '' }}</span>
            <span>{{ displayedSort === 'rating' ? '评分从高到低' : sort === 'rating' && matching.length ? (ratings.loading.value ? '评分加载中，暂按首播顺序' : '暂按首播顺序') : '首播顺序' }}</span>
          </p>
          <div class="rating-status">
            <span aria-live="polite">{{ ratingStatus }}</span>
            <button v-if="ratingStatus && !ratings.loading.value" type="button" class="button" @click="retryRatings">重试</button>
          </div>
          <CompactPagination v-if="pages > 1" class="catalog-quick-pagination" :page="page" :pages="pages" label="顶部作品分页" @change="page = $event" />
        </div>
      </div>
      <div v-show="filtersOpen" id="season-filters" class="season-filter-panel" @keydown.esc="collapseFilters">
        <div role="group" aria-label="播出状态">
          <span>播出状态</span>
          <button v-for="(label, key) in airingChoices" :key="key" type="button" :aria-pressed="(view.airing ?? '') === key" @click="view.airing = key">{{ label }}</button>
        </div>
        <div role="group" aria-label="原作类型">
          <span>原作类型</span>
          <button v-for="label in adaptations" :key="label" type="button" :aria-pressed="(view.adaptation ?? '') === label" @click="view.adaptation = label">{{ label || '全部' }}</button>
        </div>
        <div class="season-filter-actions">
          <label class="checkbox-label"><input type="checkbox" v-model="view.hideSaved" />隐藏已收藏</label>
          <small v-if="unclassified">还有 {{ unclassified }} 部未识别原作类型</small>
          <button type="button" :disabled="!extraCount" @click="clearExtraFilters">重置</button>
          <button type="button" @click="collapseFilters">收起</button>
        </div>
      </div>
    <div v-if="visible.length" class="poster-grid" :data-density="state.catalogColumns.value" :style="{ '--catalog-columns': state.catalogColumns.value }"><AnimeCard v-for="anime in visible" :key="anime.id" :anime="anime" :summary-override="displayedSort === 'rating' ? summaries.get(anime.id) ?? null : undefined" /></div>
    <div v-else-if="state.loading.value" class="empty-state" role="status"><Icon name="refresh" :size="28" class="spinning" /><h2>加载中…</h2></div>
    <div v-else-if="state.viewError.value && !state.catalog.value" class="empty-state"><h2>作品加载失败</h2><button class="button" @click="state.retryView">重试</button></div>
    <div v-else-if="hasFilters && seasonItems.length" class="empty-state catalog-no-matches"><Icon name="search" :size="20" /><h2>没有匹配的作品</h2><button class="button" @click="clearFilters">清除筛选</button></div>
    <div v-else class="empty-state"><Icon name="search" :size="36" /><h2>这个季度还没有作品</h2><button class="button" :disabled="state.status.value?.refreshing" @click="state.refresh">刷新数据</button></div>
    </div>
    <nav v-if="pages > 1" class="pagination" aria-label="作品分页"><button class="button" :disabled="page <= 1" @click="changePage(page - 1)"><Icon name="back" :size="15" />上一页</button><span>{{ page }} / {{ pages }}</span><button class="button" :disabled="page >= pages" @click="changePage(page + 1)">下一页<Icon name="chevron" :size="15" /></button></nav>
  </section>
</template>
