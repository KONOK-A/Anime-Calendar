<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { formatLabel } from '../../shared/work-format';
import { normalizeSearchTitle, SEARCH_PAGE_SIZE, SEARCH_QUERY_LIMIT } from '../../shared/catalog-search';
import DiscoveryFilters from '../components/DiscoveryFilters.vue';
import WatchSelect from '../watchlist/WatchSelect.vue';
import DiscoveryOptions from '../components/DiscoveryOptions.vue';
import { useFormatNotice, searchFilters, positions, setChoice, filterBadges, hasFilters, type SearchCriteria } from '../discovery';
import { discoveryParams, MAX_CREDIT_SELECTION, staffRoles, type DiscoveryQuery, type Suggestion } from '../../shared/discovery';
import { seasonLabel } from '../../shared/schedule';
import CompactPagination from '../components/CompactPagination.vue';
import Icon from '../components/Icon.vue';
import Poster from '../components/Poster.vue';
import { useAppState } from '../state';

const state = useAppState();
const search = state.browse.search;
const ink = `search-ink-${useId()}`;
const input = ref<HTMLInputElement>();
const back = computed(() => state.browse.searchFrom || state.browse.lastSeason);
const backLabel = computed(() => back.value.startsWith('#/anime/') ? '返回作品详情' : back.value === '#/weekly' ? '返回本周番表' : back.value === '#/favorites' ? '返回我的追番' : '返回季度目录');
const saved = computed(() => new Set(state.favorites.value));
const results = ref<HTMLOListElement>();
const photos = ref(new Set<string>());
const paging = ref<HTMLElement>();
const searching = ref(false), error = ref(''), retry = ref(0);
const query = computed({
  get: () => search.query,
  set: value => { search.query = value; search.page = 1; },
});
const term = computed(() => query.value.trim());
const starters = ['奇幻', '恋爱', '校园', '推理', '日常', '治愈'] as const;
search.criteria ??= {};
const criteria = computed(() => search.criteria!);
const selected = computed(() => criteria.value.selected ?? []);
const staff = computed(() => selected.value.find(item => item.kind === 'staff'));
const actors = computed(() => selected.value.filter(item => item.kind === 'actor'));
const more = ref(0), kind = ref<Suggestion['kind']>();
const namesVisible = ref<boolean>();
function expand(n: number, type?: Suggestion['kind']) {
  more.value = n;
  kind.value = type;
  input.value?.focus({ preventScroll: true });
}
watch(term, () => {
  more.value = 0;
  kind.value = undefined;
  if (!mobile.value) filtersOpen.value = false;
});
const requestQuery = computed<DiscoveryQuery>(() => ({
  timezone: state.timezone.value,
  q: normalizeSearchTitle(term.value) ? term.value : '', filters: searchFilters(criteria.value), sort: criteria.value.sort, more: more.value, kind: kind.value,
}));
function resetCriteria() {
  search.criteria = {};
  allShown.value = false;
  search.page = 1;
}
const hasQuery = computed(() => Boolean(normalizeSearchTitle(term.value) || hasFilters(criteria.value)));
const badges = computed(() => filterBadges(criteria.value));
const allShown = ref(false);
const combination = computed(() => {
  const f = requestQuery.value.filters;
  return [
    (f.actors?.length ?? 0) > 1 && '共同出演',
    (f.studios?.length ?? 0) > 1 && '任一制作方',
    (f.includeTags?.length ?? 0) > 1 && '同时包含所选题材',
  ].filter(Boolean).join(' · ');
});
const filterButton = ref<HTMLButtonElement>();
const phoneLayout = matchMedia('(max-width:767px)');
const filtersOpen = ref(false), mobile = ref(phoneLayout.matches);
const placeholder = computed(() => mobile.value ? '搜番名、声优、公司…' : '搜索番名、声优、制作公司或主创…');
const sortOptions = computed(() => [
  { value: '', label: term.value ? '相关性' : '时间从新到旧' },
  ...(term.value ? [{ value: 'recent', label: '时间从新到旧' }] : []),
  { value: 'rating', label: '评分从高到低', shortLabel: mobile.value ? '评分降序' : undefined },
]);
function toggleFilters() {
  active.value = -1;
  filtersOpen.value = !filtersOpen.value;
}
function closeFilters() {
  filtersOpen.value = false;
  void nextTick(() => filterButton.value?.focus({ preventScroll: true }));
}
const { notice: formatNotice, update: notifyFormat } = useFormatNotice();
function applyFilters(filters: SearchCriteria) {
  notifyFormat(filters.type === 'movie' && !!(criteria.value.airing || criteria.value.episodes));
  search.criteria = filters;
  search.page = 1;
}
function removeBadge(index: number) {
  badges.value[index]?.remove();
  search.page = 1;
  input.value?.focus({ preventScroll: true });
}
function setSort(order: string) {
  criteria.value.sort = order === 'rating' || order === 'recent' ? order : undefined;
  search.page = 1;
}
function toggleMainRole() {
  criteria.value.mainOnly = !criteria.value.mainOnly;
  search.page = 1;
}
const emptyHint = computed(() => {
  if (actors.value.length > 1) return criteria.value.mainOnly
    ? '所选声优需共同出演，且都为主角配音。' : '所选声优需共同出演，试试减少一位声优。';
  if (actors.value.length && criteria.value.mainOnly) return '取消「仅主角」也能查找配角。';
  if ((requestQuery.value.filters.studios?.length ?? 0) > 1) return '任一制作方参与即可，试试放宽其他条件。';
  if ((requestQuery.value.filters.includeTags?.length ?? 0) > 1) return '作品需同时包含所选题材，试试减少一项。';
  return badges.value.length ? '试试减少筛选条件。' : '试试更短的关键词或日文原名。';
});
const key = computed(() => discoveryParams(requestQuery.value).toString() +
  (criteria.value.hideSaved ? '|' + state.favorites.value.join(',') : ''));
const lastMatch = computed(() => {
  const last = state.lastCatalogSearch.value;
  return last?.key === key.value ? last : undefined;
});
const result = computed(() => lastMatch.value?.requestedPage === search.page ? lastMatch.value.result : undefined);
const noWorks = computed(() => result.value?.total === 0 && !more.value && !searching.value && !error.value
  && (!!result.value.titleTotal || !result.value.suggestions.length));
const shown = computed(() => allShown.value || noWorks.value ? badges.value : badges.value.slice(0, mobile.value ? 2 : 4));
const unmatchedTerm = computed(() => !!term.value && result.value?.titleTotal === 0);
const recovery = computed(() => {
  if (unmatchedTerm.value && badges.value.length) return { label: '清空关键词', run: clearSearch };
  if (actors.value.length && criteria.value.mainOnly) return { label: '取消仅主角', run: toggleMainRole };
  // Removing one member of an OR group would only narrow the results.
  if ((requestQuery.value.filters.studios?.length ?? 0) > 1) {
    return { label: '取消制作方限制', run: () => { criteria.value.selected = selected.value.filter(item => item.kind !== 'studio'); } };
  }
  // Hidden favorites have a separate empty state, only when public hits exist.
  const badge = badges.value.findLast(item => item.key !== 'hideSaved');
  return badge ? { label: '移除「' + badge.label + '」', target: badge.label, run: badge.remove } : { label: '重新搜索', run: clearSearch };
});
function resumeSearch() {
  recovery.value.run();
  search.page = 1;
  input.value?.focus({ preventScroll: true });
}
const pages = computed(() => Math.max(1, Math.ceil((lastMatch.value?.result.total ?? 0) / SEARCH_PAGE_SIZE)));
const page = computed(() => result.value?.page ?? search.page);
const missingFacts = computed(() => {
  const { missingScore, missingEpisodes } = result.value ?? {};
  return [missingScore && `${missingScore} 部作品暂无评分`, missingEpisodes && `${missingEpisodes} 部作品暂无集数`]
    .filter(Boolean).join('，');
});
const missingField = computed(() => [result.value?.missingScore && '评分', result.value?.missingEpisodes && '集数'].filter(Boolean).join('和'));
function relaxConditions() {
  if (result.value?.hiddenSaved) delete criteria.value.hideSaved;
  else {
    const data = result.value;
    if (data?.missingScore) delete criteria.value.minScore;
    if (data?.missingEpisodes) delete criteria.value.episodes;
  }
  search.page = 1;
  input.value?.focus({ preventScroll: true });
}

const restoreTop = state.browse.scroll['#/search'];
if (restoreTop && !result.value) {
  // While the first response is pending, the short empty layout can clamp
  // scrollY to a nonzero offset. Restore once, unless the user moved on.
  const initialKey = key.value, initialPage = search.page;
  const user = new AbortController();
  for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) {
    window.addEventListener(type, () => user.abort(), { passive: true, signal: user.signal });
  }
  onUnmounted(() => user.abort());
  const stop = watch([key, () => search.page, result, error], ([currentKey, currentPage, data, failure]) => {
    const same = initialKey === currentKey && initialPage === currentPage;
    if (same && !data && !failure) return;
    stop();
    if (same && data && !user.signal.aborted && location.hash === '#/search') {
      window.scrollTo({ top: restoreTop, behavior: 'instant' });
    }
    user.abort();
  }, { flush: 'post' });
}
const active = ref(-1);
// After narrowing the catalog, a title match takes priority over global names.
// Arrow keys and the disclosure still reach the same candidates.
const preferWorks = computed(() => !!result.value?.titleTotal && hasFilters(criteria.value));
const options = computed(() => {
  const visible = namesVisible.value ?? !preferWorks.value;
  if (filtersOpen.value || (!more.value && !visible)) return [];
  const names = result.value?.suggestions ?? [];
  return mobile.value && result.value?.total && !more.value && !namesVisible.value ? names.slice(0, 1) : names;
});
const moreNames = computed(() => !!result.value?.hasMore || options.value.length < (result.value?.suggestions.length ?? 0));
const canLookUp = computed(() => result.value?.available && page.value === 1 && !filtersOpen.value
  && !more.value && !options.value.length && moreNames.value);
const optionId = (index: number) => ink + '-choices-' + index;
function select(item: Suggestion) {
  if ((item.kind === 'actor' || item.kind === 'studio') && selected.value.filter(x => x.kind === item.kind).length >= MAX_CREDIT_SELECTION &&
      !selected.value.some(x => x.kind === item.kind && x.id === item.id)) {
    state.notify(item.kind === 'actor' ? `一次最多选择 ${MAX_CREDIT_SELECTION} 位声优` : `一次最多选择 ${MAX_CREDIT_SELECTION} 家制作公司`, 'info');
    return;
  }
  setChoice(criteria.value, item);
  clearSearch();
}
function handleKey(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === 'Escape' && more.value) { event.preventDefault(); expand(0); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') namesVisible.value = true;
  if (!options.value.length) return;
  const count = options.value.length;
  if (event.key === 'ArrowDown') active.value = (active.value + 1) % count;
  else if (event.key === 'ArrowUp') active.value = active.value <= 0 ? count - 1 : active.value - 1;
  else if (event.key === 'Enter' && active.value >= 0) select(options.value[active.value]!);
  else if (event.key === 'Escape') { active.value = -1; namesVisible.value = false; }
  else return;
  event.preventDefault();
  if (event.key.startsWith('Arrow')) void nextTick(() => document.getElementById(optionId(active.value))?.scrollIntoView({ block: 'nearest' }));
}

// Avoid fetching offscreen posters or doing image lookups for transient results as people type.
watch([results, result], ([list, data], _, cleanup) => {
  if (!list || !data) { photos.value.clear(); return; }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      photos.value.add((entry.target as HTMLElement).dataset.photo!);
      observer.unobserve(entry.target);
    }
  }, { rootMargin: '80px' });
  const timer = window.setTimeout(() => {
    for (const row of list.querySelectorAll('[data-photo]')) observer.observe(row);
  }, 180);
  cleanup(() => { window.clearTimeout(timer); observer.disconnect(); });
}, { flush: 'post' });

watch([term, key, () => search.page, () => state.status.value?.sources.catalog.fetchedAt, retry], ([value, queryKey, requestedPage], [previousTerm], cleanup) => {
  error.value = '';
  active.value = -1;
  namesVisible.value = undefined;
  searching.value = hasQuery.value;
  if (!searching.value) return;
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && key.value === queryKey && search.page === requestedPage;
  async function request() {
    try {
      const data = await state.searchDiscovery({ ...requestQuery.value, page: requestedPage }, controller.signal, criteria.value.hideSaved);
      if (current()) state.lastCatalogSearch.value = { key: queryKey, requestedPage, result: data };
    } catch {
      if (current()) error.value = '搜索失败，请稍后再试';
    } finally {
      if (current()) searching.value = false;
    }
  }
  const timer = value && previousTerm !== undefined && value !== previousTerm ? window.setTimeout(request, 180) : undefined;
  cleanup(() => { window.clearTimeout(timer); controller.abort(); });
  if (timer === undefined) void request();
}, { immediate: true });

function layoutChanged() {
  if (filtersOpen.value) closeFilters();
  mobile.value = phoneLayout.matches;
}
onUnmounted(() => phoneLayout.removeEventListener('change', layoutChanged));
onMounted(() => {
  phoneLayout.addEventListener('change', layoutChanged);
  if (!query.value && matchMedia('(hover: hover) and (pointer: fine)').matches) input.value?.focus({ preventScroll: true });
});

function clearSearch() {
  query.value = '';
  input.value?.focus({ preventScroll: true });
}
function retrySearch() {
  retry.value++;
  input.value?.focus({ preventScroll: true });
}
function changePage(value: number, fromBottom = false) {
  // Only the first work page includes name suggestions.
  const reposition = fromBottom || !!more.value;
  more.value = 0;
  kind.value = undefined;
  search.page = value;
  if (reposition) void nextTick(() => {
    paging.value?.focus({ preventScroll: true });
    paging.value?.scrollIntoView({ block: 'start', behavior: 'instant' });
  });
}
</script>

<template>
  <section class="catalog-search-page">
    <header class="search-heading">
      <div>
        <a class="back-link" :href="back"><Icon name="back" :size="16" />{{ backLabel }}</a>
        <h1>全站搜索<span class="heading-dot">.</span></h1>
      </div>
      <svg class="search-imprint" aria-hidden="true" viewBox="0 0 156 104" fill="none" stroke-linecap="round">
        <defs>
          <linearGradient :id="ink" x1="43" y1="21" x2="109" y2="83" gradientUnits="userSpaceOnUse">
            <stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".5" /><stop class="frame-stop-rose" offset="1" />
          </linearGradient>
        </defs>
        <g :stroke="`url(#${ink})`">
          <ellipse cx="78" cy="52" rx="65" ry="31" transform="rotate(-22 78 52)" opacity=".38" />
          <circle cx="78" cy="52" r="43" opacity=".26" />
          <path d="M35 52A43 43 0 0 1 63 11.7M121 52A43 43 0 0 1 93 92.3" stroke-width="1.4" />
          <circle cx="73" cy="47" r="19" stroke-width="2" fill="var(--surface)" fill-opacity=".64" />
          <path d="M87 61l14 14" stroke-width="3.5" />
          <path d="M61 47a12 12 0 0 1 12-12" stroke-width="1.6" />
        </g>
        <circle cx="63" cy="11.7" r="2.1" fill="var(--frame-blue)" />
        <circle cx="93" cy="92.3" r="2.1" fill="var(--frame-rose)" />
      </svg>
    </header>
    <div class="catalog-search-field" role="search">
      <Icon name="search" :size="21" />
      <input id="catalog-search" ref="input" v-model="query" type="search" enterkeyhint="search" :maxlength="SEARCH_QUERY_LIMIT"
        aria-label="搜索全站作品" :placeholder="placeholder" @keydown="handleKey"
        :aria-controls="options.length ? ink + '-choices' : undefined"
        :aria-activedescendant="active >= 0 && options.length ? optionId(active) : undefined" aria-autocomplete="list" />
      <button v-if="query" type="button" aria-label="清空搜索" title="清空搜索" @click="clearSearch"><Icon name="close" :size="17" /></button>
      <button ref="filterButton" class="filter-button" aria-label="筛选作品" type="button" aria-controls="discovery-filters" :aria-expanded="filtersOpen"
        @click="toggleFilters" @keydown.esc="closeFilters">
        <svg width="17" height="17" viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" aria-hidden="true">
          <path d="M2 6h3m4 0h9M2 14h9m4 0h3"/><circle cx="7" cy="6" r="2"/><circle cx="13" cy="14" r="2"/>
        </svg>
        <span>筛选</span>
      </button>
    </div>
    <DiscoveryOptions v-if="options.length || more && result && !filtersOpen" :list-id="ink + '-choices'"
      :items="options" :active="active" :kind="kind" :more="more"
      :has-more="moreNames" @choose="select" @expand="expand" />
    <DiscoveryFilters v-if="filtersOpen" :mobile="mobile" :model-value="criteria" :query="term"
      :total="result?.total" :searching="searching" :unavailable="result?.available === false && !!selected.length"
      @update:model-value="applyFilters" @close="closeFilters" />
    <div v-if="!hasQuery && !filtersOpen" class="discovery-starters">
      <span>试试</span>
      <button v-for="tag in starters" :key="tag" type="button" @click="select({kind:'tag',label:tag,id:tag})">{{ tag }}</button>
    </div>
    <div v-if="badges.length && (!filtersOpen || mobile || selected.some(item => item.kind !== 'tag'))" class="discovery-chips">
      <button v-for="(badge,index) in shown" :key="index + badge.label" type="button" :title="badge.label" :aria-label="'移除 ' + badge.label" @click="removeBadge(index)">
        <span>{{ badge.label }}</span><Icon name="close" :size="14" />
      </button>
      <button v-if="shown.length < badges.length" type="button" @click="allShown = true">另 {{ badges.length - shown.length }} 项</button>
      <button v-if="actors.length" class="main-role" type="button" :aria-pressed="!!criteria.mainOnly" @click="toggleMainRole">
        <Icon name="check" :size="14" />仅主角
      </button>
      <button v-if="badges.length > 1" type="button" class="clear-all" aria-label="清空筛选" @click="resetCriteria">清空</button>
    </div>
    <div v-if="staff && positions(staff).length > 1" class="discovery-roles">
      <button type="button" :aria-pressed="!staff.position" @click="staff.position = undefined; search.page = 1">全部职位</button>
      <button v-for="position in positions(staff)" :key="position" type="button" :aria-pressed="staff.position === position" @click="staff.position = position; search.page = 1">{{ staffRoles[position] }}</button>
    </div>
    <div ref="paging" class="catalog-search-meta" tabindex="-1">
      <div class="match-summary">
        <p role="status"><template v-if="result?.total"><span>找到 </span>{{ result.total }} 部<span>作品</span></template><template v-else-if="searching">正在搜索…</template></p>
        <span v-if="formatNotice" class="match-mode" role="status">{{ formatNotice }}</span>
        <span v-else-if="combination && result?.total" class="match-mode">{{ combination }}</span>
        <button v-if="canLookUp" type="button" class="more-names" @click="expand(1)">
          {{ noWorks ? '查看相关名称' : '更多匹配' }}<Icon name="chevron" :size="13"/>
        </button>
      </div>
      <WatchSelect v-if="hasQuery && (lastMatch?.result.total || criteria.sort)" class="search-order" :model-value="!term && criteria.sort === 'recent' ? '' : criteria.sort ?? ''"
        :options="sortOptions" label="结果排序" @update:model-value="setSort" />
      <CompactPagination v-if="pages > 1" :page="page" :pages="pages" label="搜索结果分页" @change="changePage" />
    </div>
    <div v-if="error" class="inline-error catalog-search-error" role="alert">
      <Icon name="info" :size="16" /><span>{{ error }}</span><button class="text-button" type="button" @click="retrySearch">重试</button>
    </div>
    <p v-if="result?.total && missingFacts" class="search-omitted">{{ missingFacts }}，未计入结果。</p>
    <ol v-if="result?.items.length" ref="results" class="catalog-search-results" aria-label="搜索结果" :aria-busy="searching">
      <li v-for="item in result.items" :key="item.id" :data-photo="item.id">
        <a :href="`#/anime/${item.id}`" :title="item.originalTitle && item.originalTitle !== item.title ? `${item.title} / ${item.originalTitle}` : item.title">
          <span class="search-cover" aria-hidden="true">
            <Poster v-if="photos.has(item.id)" :id="item.id" size="thumb" :title="item.title" :theme="state.appearance.theme.value" />
          </span>
          <span class="catalog-search-title">
            <strong>{{ item.title }}</strong>
            <small v-if="item.reason || item.originalTitle !== item.title" :class="{ 'joint-credit': item.reason && actors.length > 1 }">{{ item.reason || item.originalTitle }}</small>
          </span>
          <span class="catalog-search-context">
            <span v-if="item.score != null" class="search-score" :title="item.singleSourceVotes ? item.singleSourceVotes + ' 人评分' : undefined">
              <Icon name="star" :size="13" />{{ item.score.toFixed(1) }}
              <small v-if="item.singleSourceVotes && item.singleSourceVotes < 10">仅 {{ item.singleSourceVotes }} 人</small>
            </span>
            <span v-if="item.episodes" class="hit-fact">{{ item.episodes }} 集</span>
            <span class="hit-fact">{{ seasonLabel(item.season) }}</span><span>{{ formatLabel(item) }}</span>
          </span>
        </a>
        <button type="button" class="search-save" :aria-pressed="saved.has(item.id)" :aria-label="`${saved.has(item.id) ? '取消追番' : '追番'}${item.title}`"
          :title="saved.has(item.id) ? '取消追番' : '加入追番'" @click="state.toggleFavorite(item)">
          <Icon name="bookmark" :size="18" />
        </button>
      </li>
    </ol>
    <p v-else-if="result && !result.available && (selected.length || term)" class="catalog-search-empty" role="status">
      {{ selected.length ? '关联资料暂不可用，请移除条件后按片名搜索。' : '未找到对应片名，关联资料暂不可用。' }}
    </p>
    <div v-else-if="result && !more && !error && !searching && (result.hiddenSaved || missingFacts)" class="catalog-search-empty">
      <div role="status">
        <h2>{{ result.hiddenSaved ? '匹配的作品已全部加入追番' : '暂无符合条件的作品' }}</h2>
        <p v-if="!result.hiddenSaved">{{ missingFacts }}，未计入结果。</p>
      </div>
      <button class="button" type="button" @click="relaxConditions">{{ result.hiddenSaved ? '显示已收藏作品' : '移除' + missingField + '限制' }}</button>
    </div>
    <div v-else-if="result && noWorks" class="catalog-search-empty">
      <div role="status">
        <h2>{{ result.titleTotal ? '没有符合条件的作品' : '没有找到匹配的作品' }}</h2>
        <p v-if="result.titleTotal">片名匹配 {{ result.titleTotal }} 部，试试移除上方的筛选条件。</p>
        <p v-else-if="unmatchedTerm">试试更短的关键词或日文原名。</p>
        <p v-else>{{ emptyHint }}</p>
      </div>
      <button class="button" type="button" :aria-label="recovery.label" :title="recovery.target" @click="resumeSearch">
        <template v-if="recovery.target">移除「<span>{{ recovery.target }}</span>」</template>
        <template v-else>{{ recovery.label }}</template>
      </button>
    </div>
    <div v-if="result && pages > 1" class="search-bottom">
      <CompactPagination :page="page" :pages="pages" label="底部搜索分页" @change="changePage($event, true)" />
    </div>
  </section>
</template>

<style scoped>
.catalog-search-page { max-width: 880px; margin: 0 auto; }
.search-heading {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
  padding: 0 0 15px;
  border-bottom: 1px solid var(--line);
}
.search-heading::after {
  content: '';
  position: absolute;
  bottom: -1px;
  width: min(260px, 65%);
  height: 1px;
  background: linear-gradient(90deg, var(--frame-blue), var(--frame-rose) 38%, transparent);
}
.search-imprint { width: 142px; pointer-events: none; }
.search-heading .back-link { margin: 0; min-height: 36px; }
.search-heading h1 { font: 36px/1.4 WenKai, serif; letter-spacing: 2px; margin-top: 4px; }
.catalog-search-field {
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 52px;
  padding: 0 6px 0 16px;
  border: 1px solid color-mix(in srgb, var(--line) 88%, var(--frame-blue));
  border-radius: 14px;
  color: var(--muted);
  background: var(--glass);
  box-shadow: inset 0 1px 0 var(--surface-glint), 0 5px 14px -11px rgb(23 39 75 / .24);
}
.catalog-search-field:focus-within {
  border-color: var(--field-focus);
  box-shadow: 0 0 0 3px var(--field-halo);
  background: var(--surface);
  color: var(--accent);
}
.catalog-search-field input {
  flex: 1;
  min-width: 0;
  min-height: 48px;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--ink);
  font-size: 16px;
}
.catalog-search-field input::placeholder { color: var(--muted); }
.catalog-search-field input::-webkit-search-cancel-button { display: none; }
.catalog-search-field button, .search-save {
  flex: none;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 0;
  border-radius: 11px;
  background: transparent;
  color: var(--muted);
}
.catalog-search-field .filter-button {
  display: flex; width: auto; gap: 6px; padding: 0 14px; position: relative; font-size: 14px;
}
.filter-button::before {
  content: ""; position: absolute; left: 0; top: 10px; bottom: 10px; width: 1px; background: var(--line);
}
.filter-button[aria-expanded="true"] { background: var(--soft); color: var(--accent); }
.discovery-starters { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 5px; margin-top: 10px; color: var(--muted); font-size: 13px; }
.discovery-starters span { padding: 0 8px 0 3px; opacity: .86; }
.discovery-starters button { min-height: 36px; padding: 0 11px; border-radius: 9px; background: transparent; }
.search-order { margin-inline-start: auto; max-width: 145px; }
.search-order :deep(.watch-select-trigger) { border: 0; background: transparent; color: var(--muted); font-size: 13px; }
.search-order :deep(.watch-select-trigger:hover) { color: var(--accent); }
.search-score svg { fill: currentColor; }
.search-score small { color: var(--muted); font-size: 11px; font-weight: 400; }
.search-score { display: inline-flex; align-items: center; gap: 4px; font-weight: 620; color: var(--rating); }
.catalog-search-context .hit-fact { padding: 0; background: transparent; min-width: 0; color: inherit; font-size: inherit; }
@media (hover:hover) and (pointer:fine) {
  .discovery-starters button:hover { color: var(--accent); background: var(--soft); }
}
@media (max-width:767px) {
  .catalog-search-field .filter-button { padding-inline: 12px; min-width:44px; justify-content:center; }
  .filter-button span { display: none; }
  .discovery-starters { gap: 0; }
  .discovery-starters button { min-width: 44px; min-height: 44px; padding-inline: 8px; }
  .discovery-starters span { padding-right: 6px; }
  .catalog-search-meta { flex-wrap: wrap; gap: 4px; }
  .catalog-search-meta > .match-summary { margin-right: auto; }
  .catalog-search-meta .search-order { margin-inline-start: 0; }
  .catalog-search-meta:has(.compact-pagination) { justify-content: flex-end; }
  .search-order :deep(.watch-select-trigger) { padding-inline: 4px; gap: 3px; font-size: 12px; }
}
.discovery-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.discovery-chips button {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 32px;
  padding: 2px 9px 2px 12px;
  max-width: 100%;
  background: var(--soft);
  color: var(--accent);
  border: 1px solid color-mix(in srgb, var(--accent) 16%, transparent);
  font-size: 13px;
  border-radius: 9px;
}
.discovery-chips span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.discovery-chips svg { flex: none; }
.discovery-chips .main-role { gap: 5px; padding-inline: 8px; background: transparent; border-color: transparent; }
.main-role:not([aria-pressed="true"]) { color: var(--muted); }
.main-role svg { border: 1px solid var(--line); border-radius: 4px; background: var(--surface); stroke: transparent; }
.main-role[aria-pressed="true"] svg { background: var(--accent); stroke: var(--accent-ink); border-color: var(--accent); }
.discovery-roles { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 8px; }
.discovery-roles button, .discovery-chips button.clear-all {
  display: inline-flex; align-items: center; gap: 4px;
  border: 0; border-radius: 8px; padding: 0 10px; min-height: 32px;
  background: transparent; color: var(--muted); font-size: 13px;
}
.discovery-roles button[aria-pressed="true"], .discovery-roles button:active { color: var(--accent); background: var(--soft); }
.discovery-chips .clear-all { margin-inline-start: auto; }
@media (hover:hover) and (pointer:fine) {
  .discovery-roles button:hover, .discovery-chips button.clear-all:hover { color: var(--accent); background: var(--soft); }
  .discovery-chips button:hover { border-color: var(--accent); }
}
@media (pointer:coarse) { .discovery-chips button, .discovery-chips button.clear-all, .discovery-roles button { min-height: 44px; } }
.catalog-search-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 44px;
  margin: 9px 0;
  color: var(--muted);
  font-size: 13px;
  border-radius: 8px;
  scroll-margin-top: 76px;
}
.catalog-search-meta:focus { outline: none; }
.catalog-search-meta:focus-visible { outline: 2px solid var(--field-focus); outline-offset: 2px; }
.catalog-search-meta:not(:has(nav, p:not(:empty))) { min-height: 0; margin: 0; }
.match-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; min-width: 0; }
.match-mode { color: var(--muted); font-size:12px; padding-left:12px; border-left:1px solid var(--line); }
.more-names { display:inline-flex; align-items:center; gap:2px; padding:0; min-height:36px; font-size:12px; background:none; color:var(--accent); }
@media (hover:hover) and (pointer:fine) {
  .more-names:hover { text-decoration:underline; text-underline-offset:3px; }
}
@media (pointer:coarse) { .more-names { min-height:44px; } }
.catalog-search-meta p { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.catalog-search-results, .catalog-search-empty {
  margin: 0;
  padding: 0 16px;
  border: 1px solid var(--line);
  border-radius: 18px;
  background: linear-gradient(150deg, var(--surface) 52%, color-mix(in srgb, var(--surface) 96%, var(--frame-blue)));
  box-shadow: 0 2px 4px -3px rgb(21 32 61 / .14), 1px 10px 22px -16px rgb(23 39 75 / .2), inset 0 1px 0 var(--surface-glint);
}
.catalog-search-results { list-style: none; }
.catalog-search-results li {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px;
  align-items: center;
}
.catalog-search-results li + li { border-top: 1px solid color-mix(in srgb, var(--line) 72%, transparent); }
.catalog-search-results a {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) auto;
  align-items: center;
  gap: 15px;
  min-height: 80px;
  padding: 10px 16px 10px 2px;
  color: var(--ink);
}
.catalog-search-results a::after {
  content: '';
  position: absolute;
  inset: 0 -16px;
  border-radius: 10px;
}
.catalog-search-results li:first-child a::after { border-start-start-radius: 17px; border-start-end-radius: 17px; }
.catalog-search-results li:last-child a::after { border-end-start-radius: 17px; border-end-end-radius: 17px; }
.search-cover {
  display: block;
  width: 100%;
  aspect-ratio: 5 / 7;
  background: var(--soft);
  border-radius: 6px;
  box-shadow: 0 1px 3px rgb(11 21 50 / .12), 1px 6px 12px -6px rgb(11 21 50 / .28);
}
.search-cover .poster { width: 100%; height: 100%; min-width: 0; border-radius: inherit; }
.search-save { position: relative; }
.search-save::before {
  content: '';
  position: absolute;
  inset: 6px;
  border-radius: 9px;
  background: var(--soft);
}
.search-save svg { position: relative; }
.search-save[aria-pressed="true"]::before { background: var(--accent); box-shadow: 0 3px 8px color-mix(in srgb, var(--accent) 20%, transparent); }
.search-save[aria-pressed="true"] svg { color: var(--accent-ink); fill: currentColor; }
.search-save:active { transform: scale(.95); }
.catalog-search-field button:focus-visible, .search-save:focus-visible { outline-offset: -4px; }
.catalog-search-results a:focus-visible { outline: none; }
.catalog-search-results a:focus-visible::after { outline: 2px solid var(--field-focus); outline-offset: -3px; }
.catalog-search-title { display: grid; gap: 4px; min-width: 0; overflow-wrap: anywhere; line-height: 1.45; }
.catalog-search-title strong, .catalog-search-title small {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.catalog-search-title small.joint-credit { display: block; overflow: visible; text-wrap: pretty; }
.catalog-search-title strong { font-size: 16px; font-weight: 620; text-wrap: pretty; }
.catalog-search-title small, .catalog-search-context { color: var(--muted); font-size: 12px; }
.catalog-search-context { display: flex; align-items: center; gap: 9px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.catalog-search-context span:last-child {
  min-width: 36px;
  padding: 2px 5px;
  text-align: center;
  border-radius: 5px;
  color: var(--accent);
  background: var(--soft);
  font-size: 11px;
  font-weight: 600;
}
.catalog-search-empty { margin-top: 14px; padding: 35px 16px; text-align: center; color: var(--muted); }
.catalog-search-empty h2 { margin-bottom: 6px; color: var(--ink); font-size: 17px; font-weight: 620; }
.catalog-search-empty p { font-size: 13px; line-height: 1.7; }
.catalog-search-empty button { margin-top: 17px; max-width: 100%; gap: 0; }
.catalog-search-empty button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-omitted { color: var(--muted); font-size: 12px; line-height: 1.6; margin: -3px 0 11px; }
.catalog-search-page .catalog-search-error { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 9px; padding: 6px 15px; margin: 14px 0; }
.catalog-search-error span { flex: 1 1 140px; }
.catalog-search-error button { min-width: 44px; min-height: 44px; }
.search-bottom { display: flex; justify-content: center; margin-top: 16px; }
@media (hover:hover) and (pointer:fine) {
  .catalog-search-results a:hover::after { background: color-mix(in srgb, var(--accent) 4%, transparent); }
  .catalog-search-results a:hover strong, .catalog-search-field button:hover, .search-save:hover { color: var(--accent); }
}
.catalog-search-results a:active strong, .catalog-search-field button:active { color: var(--accent); }
@media (pointer:coarse) { .search-heading .back-link { min-height: 44px; } }
@media (max-width: 767px) {
  .search-heading { margin-bottom: 14px; padding-bottom: 11px; }
  .search-heading h1 { font-size: 29px; margin: 0; }
  .search-imprint { width: min(30%, 110px); }
  .catalog-search-field { min-height: 48px; padding-inline: 12px 3px; gap: 8px; }
  .catalog-search-field input { min-height: 46px; }
  .catalog-search-meta { margin: 5px 0; font-size: 12px; gap: 4px; }
  .match-summary { gap: 3px 8px; }
  .match-mode { padding-left: 8px; }
  .catalog-search-meta:has(nav) .more-names svg { display:none; }
  .discovery-chips { gap:5px; }
  .discovery-chips button { min-height:44px; padding-inline:8px; gap:4px; font-size:12px; }
  .discovery-chips button.clear-all { min-width:44px; min-height:44px; padding-inline:3px; font-size:12px; }
  .discovery-chips button.main-role { padding-inline:4px; gap:4px; }
  .catalog-search-title small.joint-credit { font-size:12px; text-wrap:balance; }
  .catalog-search-results { padding: 0 10px; border-radius: 15px; }
  .catalog-search-results a { grid-template-columns: 44px minmax(0,1fr); gap: 5px 10px; padding: 11px 6px 11px 2px; }
  .catalog-search-results a::after { inset-inline: -10px; }
  .catalog-search-context { grid-column: 2; grid-row: 2; flex-wrap: wrap; align-self: start; gap: 7px; font-size: 11px; }
  .catalog-search-context span:last-child { min-width: 0; padding: 0 5px; }
  .catalog-search-title { align-self: end; gap: 2px; }
  .catalog-search-title strong { font-size: 15px; -webkit-line-clamp: 3; }
  .catalog-search-title small { font-size: 11px; -webkit-line-clamp: 1; }
  .search-cover { grid-row: 1 / span 2; }
}
@media (max-width: 360px) {
  .discovery-starters button:last-child { display:none; }
}
@media (max-width: 379px) {
  .catalog-search-meta:has(nav) .match-summary p span { display:none; }
  .catalog-search-meta:has(nav) .match-summary { gap:5px; }
  .catalog-search-meta:has(nav) .match-summary .match-mode { padding:0; border:0; }
  .catalog-search-meta .search-order :deep(.watch-select-trigger) { padding-inline:1px; gap:2px; }
}
</style>
