<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { normalizeSearchTitle, SEARCH_PAGE_SIZE, SEARCH_QUERY_LIMIT } from '../../shared/catalog-search';
import { seasonLabel } from '../../shared/schedule';
import CompactPagination from '../components/CompactPagination.vue';
import Icon from '../components/Icon.vue';
import { useAppState } from '../state';

const state = useAppState();
const search = state.browse.search;
const input = ref<HTMLInputElement>();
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
</script>

<template>
  <section class="catalog-search-page">
    <a class="back-link" :href="state.browse.lastSeason"><Icon name="back" :size="16" />返回季度目录</a>
    <h1>全站搜索<span class="heading-dot">.</span></h1>
    <div class="catalog-search-field" role="search">
      <Icon name="search" :size="21" />
      <input ref="input" v-model="query" type="search" enterkeyhint="search" :maxlength="SEARCH_QUERY_LIMIT"
        aria-label="搜索全站作品" placeholder="搜索中文名、日文原名或别名" />
      <button v-if="query" type="button" aria-label="清空搜索" title="清空搜索" @click="clearSearch"><Icon name="close" :size="17" /></button>
    </div>
    <div class="catalog-search-meta">
      <p role="status">{{ result ? `找到 ${result.total} 部作品` : searching ? '正在搜索…' : '' }}</p>
      <CompactPagination v-if="pages > 1" :page="page" :pages="pages" label="搜索结果分页" @change="search.page = $event" />
    </div>
    <div v-if="error" class="inline-error catalog-search-error" role="alert">
      <span>{{ error }}</span><button class="button" type="button" @click="retrySearch">重试</button>
    </div>
    <ol v-if="result?.items.length" class="catalog-search-results" aria-label="搜索结果" :aria-busy="searching">
      <li v-for="item in result.items" :key="item.id">
        <a :href="`#/anime/${item.id}`">
          <span class="catalog-search-title"><strong>{{ item.title }}</strong><small v-if="item.originalTitle !== item.title">{{ item.originalTitle }}</small></span>
          <span class="catalog-search-context"><span>{{ seasonLabel(item.season) }}</span><span>{{ item.type.toUpperCase() }}</span></span>
          <Icon name="chevron" :size="16" />
        </a>
      </li>
    </ol>
    <div v-else-if="result && !error" class="catalog-search-empty">
      <h2>没有找到匹配的作品</h2>
      <p>换个短一点的关键词，或者用日文原名试试。</p>
    </div>
  </section>
</template>

<style scoped>
.catalog-search-page{max-width:780px;margin:clamp(24px,4vw,56px) auto 0}
.catalog-search-page .back-link{margin:0 0 10px;min-height:36px}
.catalog-search-page h1{margin:0 0 18px;font:clamp(29px,4vw,39px)/1.35 WenKai,serif;letter-spacing:2px}
.catalog-search-field{display:flex;align-items:center;gap:12px;min-height:56px;padding:0 9px 0 16px;border:1px solid var(--line);border-radius:13px;background:var(--surface);color:var(--muted);box-shadow:0 9px 22px -18px var(--accent)}
.catalog-search-field:focus-within{border-color:color-mix(in srgb,var(--accent) 55%,var(--line));box-shadow:0 0 0 3px var(--soft)}
.catalog-search-field>svg{flex-shrink:0;color:var(--accent)}
.catalog-search-field input{flex:1;min-width:0;min-height:54px;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font-size:16px}
.catalog-search-field input::placeholder{color:var(--muted)}
.catalog-search-field input::-webkit-search-cancel-button{display:none}
.catalog-search-field button{flex:none;display:grid;place-items:center;width:44px;height:44px;padding:0;border:0;border-radius:8px;background:none;color:var(--muted)}
.catalog-search-field button:focus-visible{outline:2px solid var(--accent);outline-offset:-3px}
.catalog-search-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:14px 0 5px;color:var(--muted);font-size:13px}
.catalog-search-meta:not(:has(nav,p:not(:empty))){margin:0}
.catalog-search-meta p{overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.catalog-search-results,.catalog-search-empty{margin:0;padding:0;border:1px solid var(--line);border-radius:16px;background:color-mix(in srgb,var(--surface) 93%,var(--bg));overflow:hidden}
.catalog-search-results{list-style:none}
.catalog-search-results li+li{border-top:1px solid var(--line)}
.catalog-search-results a{display:grid;grid-template-columns:minmax(0,1fr) auto 16px;align-items:center;gap:14px;min-height:64px;padding:11px 16px;color:var(--ink)}
.catalog-search-results a:focus-visible{outline:2px solid var(--accent);outline-offset:-3px;border-radius:9px}
.catalog-search-title{display:grid;gap:3px;overflow-wrap:anywhere;line-height:1.45}
.catalog-search-title strong{font-size:15px;font-weight:620}
.catalog-search-title small,.catalog-search-context{color:var(--muted);font-size:12px}
.catalog-search-context{display:flex;align-items:center;gap:8px;white-space:nowrap}
.catalog-search-results a>svg{color:var(--muted)}
.catalog-search-empty{padding:28px 18px;text-align:center;color:var(--muted)}
.catalog-search-empty h2{margin:0 0 6px;color:var(--ink);font-size:16px;font-weight:600}
.catalog-search-empty p{font-size:13px;line-height:1.6}
.catalog-search-error{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0}
@media(hover:hover) and (pointer:fine){
  .catalog-search-results a:hover,.catalog-search-field button:hover{background:var(--soft)}
  .catalog-search-results a:hover strong,.catalog-search-field button:hover{color:var(--accent)}
}
.catalog-search-results a:active,.catalog-search-field button:active{background:var(--soft)}
@media(max-width:600px){
  .catalog-search-page{margin-top:15px}
  .catalog-search-results a{gap:8px 10px;grid-template-columns:minmax(0,1fr) 16px;padding:11px 13px}
  .catalog-search-context{grid-column:1;grid-row:2;font-size:11px}
  .catalog-search-results a>svg{grid-column:2;grid-row:1 / span 2}
}
</style>
