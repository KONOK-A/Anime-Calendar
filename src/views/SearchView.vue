<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from 'vue';
import { normalizeSearchTitle, SEARCH_PAGE_SIZE, SEARCH_QUERY_LIMIT } from '../../shared/catalog-search';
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
const backLabel = computed(() => back.value === '#/weekly' ? '返回本周番表' : back.value === '#/favorites' ? '返回我的追番' : '返回季度目录');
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
const lastMatch = computed(() => {
  const last = state.lastCatalogSearch.value;
  return last?.query === term.value ? last : undefined;
});
const result = computed(() => lastMatch.value?.requestedPage === search.page ? lastMatch.value.result : undefined);
const pages = computed(() => Math.max(1, Math.ceil((lastMatch.value?.result.total ?? 0) / SEARCH_PAGE_SIZE)));
const page = computed(() => result.value?.page ?? search.page);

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

watch([term, () => search.page, () => state.status.value?.sources.catalog.fetchedAt, retry], ([value, requestedPage], [previousTerm], cleanup) => {
  error.value = '';
  searching.value = Boolean(normalizeSearchTitle(value));
  if (!searching.value) return;
  const controller = new AbortController();
  const current = () => !controller.signal.aborted && term.value === value && search.page === requestedPage;
  async function request() {
    try {
      const data = await state.searchCatalog(value, requestedPage, controller.signal);
      if (current()) state.lastCatalogSearch.value = { query: value, requestedPage, result: data };
    } catch {
      if (current()) error.value = '搜索失败，请稍后再试';
    } finally {
      if (current()) searching.value = false;
    }
  }
  const timer = previousTerm !== undefined && value !== previousTerm ? window.setTimeout(request, 180) : undefined;
  cleanup(() => { window.clearTimeout(timer); controller.abort(); });
  if (timer === undefined) void request();
}, { immediate: true });

onMounted(() => {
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
function changePage(value: number) {
  paging.value?.focus({ preventScroll: true });
  paging.value?.scrollIntoView({ block: 'start', behavior: 'instant' });
  search.page = value;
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
        aria-label="搜索全站作品" placeholder="搜索中文名、日文原名或别名" />
      <button v-if="query" type="button" aria-label="清空搜索" title="清空搜索" @click="clearSearch"><Icon name="close" :size="17" /></button>
    </div>
    <div ref="paging" class="catalog-search-meta" tabindex="-1">
      <p role="status">{{ result?.total ? `找到 ${result.total} 部作品` : searching ? '正在搜索…' : '' }}</p>
      <CompactPagination v-if="pages > 1" :page="page" :pages="pages" label="搜索结果分页" @change="search.page = $event" />
    </div>
    <div v-if="error" class="inline-error catalog-search-error" role="alert">
      <Icon name="info" :size="16" /><span>{{ error }}</span><button class="text-button" type="button" @click="retrySearch">重试</button>
    </div>
    <ol v-if="result?.items.length" ref="results" class="catalog-search-results" aria-label="搜索结果" :aria-busy="searching">
      <li v-for="item in result.items" :key="item.id" :data-photo="item.id">
        <a :href="`#/anime/${item.id}`" :title="item.originalTitle && item.originalTitle !== item.title ? `${item.title} / ${item.originalTitle}` : item.title">
          <span class="search-cover" aria-hidden="true">
            <Poster v-if="photos.has(item.id)" :id="item.id" size="thumb" :title="item.title" :theme="state.appearance.theme.value" />
          </span>
          <span class="catalog-search-title"><strong>{{ item.title }}</strong><small v-if="item.originalTitle !== item.title">{{ item.originalTitle }}</small></span>
          <span class="catalog-search-context"><span>{{ seasonLabel(item.season) }}</span><span>{{ item.type.toUpperCase() }}</span></span>
        </a>
        <button type="button" class="search-save" :aria-pressed="saved.has(item.id)" :aria-label="`${saved.has(item.id) ? '取消追番' : '追番'}${item.title}`"
          :title="saved.has(item.id) ? '取消追番' : '加入追番'" @click="state.toggleFavorite(item.id)">
          <Icon name="bookmark" :size="18" />
        </button>
      </li>
    </ol>
    <div v-else-if="result && !error && !searching" class="catalog-search-empty">
      <div role="status">
        <h2>没有找到匹配的作品</h2>
        <p>试试更短的关键词或日文原名。</p>
      </div>
      <button class="button" type="button" @click="clearSearch">重新搜索</button>
    </div>
    <div v-if="result && pages > 1" class="search-bottom">
      <CompactPagination :page="page" :pages="pages" label="底部搜索分页" @change="changePage" />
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
.catalog-search-title strong { font-size: 16px; font-weight: 620; text-wrap: pretty; }
.catalog-search-title small, .catalog-search-context { color: var(--muted); font-size: 12px; }
.catalog-search-context { display: flex; align-items: center; gap: 9px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.catalog-search-context span + span {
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
.catalog-search-empty button { margin-top: 17px; }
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
  .catalog-search-meta { margin: 5px 0; font-size: 12px; }
  .catalog-search-results { padding: 0 10px; border-radius: 15px; }
  .catalog-search-results a { grid-template-columns: 44px minmax(0,1fr); gap: 5px 10px; padding: 11px 6px 11px 2px; }
  .catalog-search-results a::after { inset-inline: -10px; }
  .catalog-search-context { grid-column: 2; grid-row: 2; align-self: start; gap: 7px; font-size: 11px; }
  .catalog-search-context span + span { min-width: 0; padding: 0 5px; }
  .catalog-search-title { align-self: end; gap: 2px; }
  .catalog-search-title strong { font-size: 15px; -webkit-line-clamp: 3; }
  .catalog-search-title small { font-size: 11px; -webkit-line-clamp: 1; }
  .search-cover { grid-row: 1 / span 2; }
}
</style>
