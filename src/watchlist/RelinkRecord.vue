<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useAppState } from '../state';
import { SEARCH_PAGE_SIZE, SEARCH_QUERY_LIMIT, type CatalogSearchItem, type CatalogSearchResult } from '../../shared/catalog-search';
import { seasonLabel } from '../../shared/schedule';
import Icon from '../components/Icon.vue';
import CompactPagination from '../components/CompactPagination.vue';

const props = defineProps<{ id: string }>();
const state = useAppState();
const panel = ref<HTMLDialogElement>();
const query = ref(''), page = ref(1), error = ref(''), saving = ref(false), open = ref(false);
const result = ref<CatalogSearchResult>(), target = ref<CatalogSearchItem>();
const title = computed(() => state.watchCatalog.titles.get(props.id)?.title);
function start() {
  query.value = title.value?.slice(0, SEARCH_QUERY_LIMIT) ?? '';
  target.value = undefined;
  page.value = 1;
  open.value = true;
  panel.value?.showModal();
}
watch(query, () => { page.value = 1; });
watch([open, query, page], ([show, text, number], _, cleanup) => {
  error.value = '';
  result.value = undefined;
  if (!show || !text.trim()) return;
  const abort = new AbortController();
  const timer = setTimeout(async () => {
    try {
      const data = await state.searchCatalog(text.trim(), number, abort.signal);
      if (!abort.signal.aborted) result.value = data;
    } catch { if (!abort.signal.aborted) error.value = '搜索失败，请稍后再试'; }
  }, 180);
  cleanup(() => { clearTimeout(timer); abort.abort(); });
});
async function choose(item: CatalogSearchItem) {
  target.value = item;
  await nextTick();
  panel.value?.querySelector<HTMLButtonElement>('button.confirm')?.focus();
}
async function confirm() {
  if (!target.value || saving.value) return;
  saving.value = true;
  const saved = await state.relinkFavorite(props.id, target.value);
  saving.value = false;
  if (saved) panel.value?.close();
  else error.value = state.notice.value?.text ?? '未保存，请重试';
}
</script>

<template>
  <button type="button" @click="start">重新关联</button>
  <Teleport to="body">
    <dialog ref="panel" class="watch-panel" aria-label="重新关联" @close="open = false" @cancel="saving && $event.preventDefault()">
      <form @submit.prevent>
        <div class="watch-panel-heading">
          <span class="watch-panel-symbol"><Icon name="search" :size="17" /></span><h2>重新关联</h2>
          <button class="watch-panel-close" type="button" aria-label="关闭" :disabled="saving" @click="panel?.close()"><Icon name="close" :size="18" /></button>
        </div>
        <div class="watch-panel-body">
          <template v-if="!target">
            <label>查找「{{ title || id }}」对应的作品<input v-model="query" type="search" :maxlength="SEARCH_QUERY_LIMIT" placeholder="输入片名" /></label>
            <CompactPagination v-if="result && result.total > SEARCH_PAGE_SIZE" :page="page" :pages="Math.ceil(result.total / SEARCH_PAGE_SIZE)" label="备选作品分页" @change="page = $event" />
            <div v-if="result" class="candidates">
              <p v-if="!result.items.length" class="watch-panel-description">没有匹配的作品</p>
              <button v-for="item in result.items" :key="item.id" type="button" @click="choose(item)">
                {{ item.title }} <small>{{ seasonLabel(item.season) }} · {{ item.originalTitle }}</small>
              </button>
            </div>
            <p v-else-if="query.trim() && !error" role="status">正在查找…</p>
          </template>
          <template v-else>
            <p>将「{{ title || id }}」的追番记录和清单归属移至「{{ target.title }}」。</p>
            <p class="watch-panel-description">{{ seasonLabel(target.season) }} · {{ target.originalTitle }}</p>
          </template>
          <p v-if="error" class="watch-panel-error" role="alert">{{ error }}</p>
        </div>
        <div v-if="target" class="watch-panel-actions">
          <button type="button" class="button" :disabled="saving" @click="target = undefined; error = ''">重新选择</button>
          <button type="button" class="button primary confirm" :disabled="saving" @click="confirm">确认关联</button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>
<style scoped>
.candidates button{display:grid;gap:3px;width:100%;text-align:left;padding:11px 4px;color:var(--ink);border-top:1px solid var(--line);background:none;font-size:14px}
.candidates small{color:var(--muted);font-size:12px}
@media(hover:hover) and (pointer:fine){.candidates button:hover{color:var(--accent)}}
</style>
