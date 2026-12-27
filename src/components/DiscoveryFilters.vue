<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatLabels } from '../../shared/work-format';
import { adaptations, airingLabels, episodeLabels, tagGroups, type DiscoveryTag, type Suggestion } from '../../shared/discovery';
import { hasFilters, restoreCriteria, searchFilters, setChoice, type SearchCriteria } from '../discovery';
import { useAppState } from '../state';
import DiscoveryLookup from './DiscoveryLookup.vue';
import WatchSelect from '../watchlist/WatchSelect.vue';
import Icon from './Icon.vue';

const props = defineProps<{ modelValue: SearchCriteria; query: string; mobile: boolean; total?: number;
  searching?: boolean; unavailable?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: SearchCriteria]; close: [] }>();
const state = useAppState();
const draft = ref(restoreCriteria(props.modelValue));
const current = computed(() => props.mobile ? draft.value : props.modelValue);
const sheet = ref<HTMLDialogElement>();
const advancedStart = ref<HTMLElement>();
const excluding = ref(false);
const advanced = ref(!!(current.value.adaptation || current.value.minScore || current.value.episodes ||
  current.value.selected?.some(item => item.kind === 'staff')));
const matches = ref<number>();
const failed = ref(false), missing = ref(false), yearError = ref(false);
const yearsRequest = new AbortController();
const years = computed(() => [...new Set(state.seasons.value.map(s => s.season.slice(0, 4)).filter(y => /^\d{4}$/.test(y)))].sort().reverse());
const options = (label: string) => [{ value: '', label }, ...years.value.map(y => ({ value: y, label: y + ' 年' }))];
const from = computed(() => options('最早')), to = computed(() => options('最新'));
const scores = [6, 6.5, 7, 7.5, 8, 8.5, 9];
const choice = (tag: DiscoveryTag) => current.value.selected?.find(item => item.kind === 'tag' && item.id === tag);
function tagState(tag: DiscoveryTag) {
  const item = choice(tag);
  return item?.kind === 'tag' ? item.exclude ? 'exclude' : 'include' : undefined;
}
function update(changes: SearchCriteria, reset = false) {
  const value: SearchCriteria = reset ? {} : { ...current.value, ...changes };
  if (value.type === 'movie') { delete value.airing; delete value.episodes; }
  if (reset) excluding.value = false;
  if (props.mobile) draft.value = value;
  else emit('update:modelValue', value);
}
async function toggleAdvanced() {
  advanced.value = !advanced.value;
  if (!advanced.value) return;
  await nextTick();
  const start = advancedStart.value;
  if (!start) return;
  if (props.mobile) {
    const scroller = start.parentElement!;
    scroller.scrollTop += start.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
  } else if (sheet.value && sheet.value.getBoundingClientRect().bottom > innerHeight) {
    sheet.value.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
}

function toggleTag(id: DiscoveryTag) {
  const item: Suggestion = { kind: 'tag', label: id, id, exclude: excluding.value };
  const next = { ...current.value };
  setChoice(next, item, tagState(id) === (excluding.value ? 'exclude' : 'include'));
  update(next);
}
function chooseStaff(item: Suggestion, remove = false) {
  const next = { ...current.value };
  setChoice(next, item, remove);
  update(next);
}
function setYear(key: 'yearFrom' | 'yearTo', value: string) {
  const pair = { yearFrom: current.value.yearFrom, yearTo: current.value.yearTo, [key]: Number(value) || undefined };
  if (pair.yearFrom && pair.yearTo && pair.yearFrom > pair.yearTo) {
    if (key === 'yearFrom') pair.yearTo = pair.yearFrom;
    else pair.yearFrom = pair.yearTo;
  }
  update(pair);
}
function apply() {
  if (props.mobile) emit('update:modelValue', draft.value);
  emit('close');
}
function escape(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  emit('close');
}
watch(draft, (value, _, cleanup) => {
  if (!props.mobile) return;
  matches.value = undefined;
  failed.value = false;
  missing.value = false;
  if (!hasFilters(value) && !props.query) return;
  const controller = new AbortController();
  cleanup(() => controller.abort());
  state.searchDiscovery({ q: props.query, filters: searchFilters(value), timezone: state.timezone.value }, controller.signal, value.hideSaved, true)
    .then(result => {
      if (controller.signal.aborted) return;
      missing.value = !result.available && !!value.selected?.length;
      if (!missing.value) matches.value = result.total;
    })
    .catch(() => { if (!controller.signal.aborted) failed.value = true; });
}, { immediate: true });
onMounted(() => {
  if (props.mobile) sheet.value?.showModal();
  void state.loadSearchYears(yearsRequest.signal).catch(() => { yearError.value = true; });
});
onBeforeUnmount(() => { yearsRequest.abort(); if (props.mobile) sheet.value?.close(); });
</script>

<template>
  <component :is="mobile ? 'dialog' : 'section'" id="discovery-filters" ref="sheet" aria-label="筛选作品"
    class="discovery-panel" @keydown.esc="escape" @cancel.prevent="emit('close')" @click.self="mobile && emit('close')">
    <div class="panel-content">
      <header>
        <strong>{{ mobile ? '筛选作品' : '作品标签' }}</strong>
        <div class="tag-mode" role="group" aria-label="标签筛选方式">
          <button type="button" :aria-pressed="!excluding" @click="excluding = false">包含</button>
          <button type="button" :aria-pressed="excluding" @click="excluding = true">排除</button>
        </div>
        <span v-if="!mobile" class="match-count" aria-live="polite">
          {{ unavailable ? '关联资料暂不可用' : total !== undefined ? `匹配 ${total} 部` : searching ? '正在搜索…' : '' }}
        </span>
        <button v-if="mobile" type="button" aria-label="取消筛选" @click="emit('close')"><Icon name="close" :size="18" /></button>
      </header>
      <div class="filter-body" data-select-viewport>
        <div v-for="(tags, name) in tagGroups" :key="name" class="filter-row" role="group" :aria-label="name">
          <span>{{ name }}</span>
          <div class="choices">
            <button v-for="tag in tags" :key="tag" type="button" :data-state="tagState(tag)"
              :aria-pressed="!!tagState(tag)" :title="tagState(tag)==='exclude' ? '已排除' : undefined"
              @click="toggleTag(tag)">{{ tag }}</button>
          </div>
        </div>
        <div class="filter-divider"></div>
        <div class="filter-row type-choice" role="group" aria-label="作品形式">
          <span>作品形式</span>
          <div class="choices">
            <button type="button" :aria-pressed="!current.type" @click="update({type:undefined})">全部</button>
            <button v-for="(name,key) in formatLabels" :key="key" type="button" :aria-pressed="key === current.type"
              @click="update({type:key === current.type ? undefined : key})">{{ name }}</button>
          </div>
        </div>
        <div class="filter-row year-choice">
          <span>目录年份</span>
          <span v-if="yearError">年份暂不可用</span>
          <div v-else class="years">
            <WatchSelect :model-value="String(current.yearFrom ?? '')" :options="from" label="起始年份" @update:model-value="setYear('yearFrom', $event)" />
            <span>至</span>
            <WatchSelect :model-value="String(current.yearTo ?? '')" :options="to" label="结束年份" @update:model-value="setYear('yearTo', $event)" />
          </div>
        </div>
        <div v-if="current.type !== 'movie'" class="filter-row airing-choice" role="group" aria-label="播出状态">
          <span>播出状态</span>
          <div class="choices">
            <button type="button" :aria-pressed="!current.airing" @click="update({airing:undefined})">全部</button>
            <button v-for="(name,key) in airingLabels" :key="key" type="button" :aria-pressed="key === current.airing"
              @click="update({airing:key === current.airing ? undefined : key})">{{ name }}</button>
          </div>
        </div>
        <template v-if="advanced">
          <div ref="advancedStart" class="filter-row staff-choice">
            <span>主创</span>
            <DiscoveryLookup :choice="current.selected?.find(item => item.kind === 'staff')" @select="chooseStaff" />
          </div>
          <div class="filter-row adaptation-choice" role="group" aria-label="原作类型">
            <span>原作类型</span>
            <div class="choices">
              <button type="button" :aria-pressed="!current.adaptation" @click="update({adaptation:undefined})">全部</button>
              <button v-for="name in adaptations" :key="name" type="button" :aria-pressed="name === current.adaptation"
                @click="update({adaptation:name === current.adaptation ? undefined : name})">{{ name }}</button>
            </div>
          </div>
          <div v-if="current.type !== 'movie'" class="filter-row episode-choice" role="group" aria-label="条目集数">
            <span>条目集数</span>
            <div class="choices">
              <button type="button" :aria-pressed="!current.episodes" @click="update({episodes:undefined})">不限</button>
              <button v-for="(name,key) in episodeLabels" :key="key" type="button" :aria-pressed="key === current.episodes"
                @click="update({episodes:current.episodes === key ? undefined : key})">{{ name }}</button>
            </div>
          </div>
          <div class="filter-row score-choice" role="group" aria-label="最低评分">
            <span>最低评分</span>
            <div class="choices">
              <button type="button" :aria-pressed="!current.minScore" @click="update({minScore:undefined})">不限</button>
              <button v-for="score in scores" :key="score" type="button" :aria-pressed="score === current.minScore"
                @click="update({minScore:current.minScore === score ? undefined : score})">{{ score.toFixed(1) }}</button>
            </div>
          </div>
        </template>
        <div class="filter-tools">
          <button type="button" :aria-expanded="advanced" @click="toggleAdvanced">
            {{ advanced ? '收起条件' : '更多条件' }}<Icon name="chevron" :size="14" />
          </button>
          <label class="checkbox-label hide-saved"><input type="checkbox" :checked="current.hideSaved" @change="update({hideSaved: !current.hideSaved})">隐藏已收藏</label>
          <template v-if="!mobile">
            <button type="button" class="reset" @click="update({},true)">重置</button>
            <button type="button" class="collapse" aria-label="收起筛选" @click="apply">收起</button>
          </template>
        </div>
      </div>
      <p v-if="missing" role="status">关联资料暂不可用，可以移除条件后按片名搜索。</p>
      <footer v-if="mobile">
        <button type="button" class="reset" @click="update({},true)">重置</button>
        <button type="button" class="button primary" :disabled="missing" @click="apply">
          {{ matches !== undefined ? '查看 ' + matches + ' 部' : failed ? '应用并重试' : '应用筛选' }}
        </button>
      </footer>
    </div>
  </component>
</template>

<style scoped>
.discovery-panel {
  --watch-focus: var(--field-focus);
  --watch-focus-halo: var(--field-halo);
  width: 100%;
  margin: 12px 0 0;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 18px;
  background: var(--glass);
  color: var(--ink);
  font-size: 13px;
  box-shadow: 0 12px 32px -24px rgb(24 47 100 / .28);
}
.panel-content { padding: 12px 18px 8px; }
header, footer, .filter-tools, .tag-mode, .choices, .years { display:flex; align-items:center; gap:6px; }
header { justify-content: space-between; margin-bottom: 6px; }
header strong { font-size: 14px; font-weight: 640; }
.match-count { font-size: 13px; color: var(--accent); margin-left: auto; font-variant-numeric: tabular-nums; }
section header { justify-content: start; gap: 16px; }
button:not(.button) {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 5px;
  color: var(--muted);
  min-height: 34px;
  padding: 0 12px;
  background: transparent;
  border-radius: 9px;
  white-space: nowrap;
}
button[aria-pressed="true"] { color: var(--accent); background: var(--soft); font-weight: 620; }
button[data-state="exclude"] {
  color: var(--ink);
  background: color-mix(in srgb, var(--frame-rose) 15%, var(--surface));
  text-decoration: line-through;
  text-decoration-color: var(--frame-rose);
}
.tag-mode { background: var(--soft); padding: 3px; gap: 1px; border-radius: 10px; }
.tag-mode button { min-height: 27px; font-size: 12px; padding-inline: 14px; }
.tag-mode button[aria-pressed="true"] {
  background: var(--surface); border-radius: 8px;
  box-shadow: 0 1px 4px color-mix(in srgb, var(--ink) 10%, transparent);
}
.filter-row { display: grid; grid-template-columns: 76px minmax(0,1fr); align-items: center; padding-block: 3px; }
.filter-row > span { font-weight: 580; }
.choices { flex-wrap: wrap; gap: 3px; }
.filter-divider { margin-block: 10px; border-top: 1px solid var(--line); }
.years { gap: 10px; color: var(--muted); }
.years :deep(.watch-select) { width: 116px; }
.years :deep(.watch-select-trigger) { border-radius: 9px; min-height: 34px; }
.filter-tools { margin-top: 10px; padding-top: 7px; border-top: 1px solid var(--line); }
.filter-tools .reset { margin-left: auto; }
.filter-tools .hide-saved { margin-left: 10px; display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
.hide-saved input { appearance: none; width: 15px; height: 15px; margin: 0; border-radius: 5px; border: 1px solid color-mix(in srgb, var(--muted) 54%, var(--line)); cursor: pointer; }
.hide-saved input:checked { background: var(--accent); border-color: var(--accent); }
.hide-saved input:checked::after { content: ""; display:block; width: 4px; height: 8px; border: solid var(--accent-ink); border-width: 0 2px 2px 0; transform: translate(4px, 1px) rotate(45deg); }
@media (forced-colors:active) { .hide-saved input { appearance: auto; } }
.filter-tools > button:first-child { padding-left: 0; color: var(--accent); }
.filter-tools svg { transform: rotate(90deg); }
.filter-tools [aria-expanded="true"] svg { transform: rotate(-90deg); }
.filter-tools label { color: var(--muted); font-size: 13px; min-height: 34px; }
footer { border-top: 1px solid var(--line); margin-top: 8px; padding-top: 7px; color: var(--muted); }
footer .reset { margin-left: auto; }
.filter-tools button.collapse { color: var(--accent); }
@media (hover:hover) and (pointer:fine) {
  button:not(.button):hover { color: var(--accent); background: var(--soft); }
}
@media (pointer:coarse), (max-width:767px) {
  .discovery-panel button:not(.button), .filter-tools label, .years :deep(.watch-select-trigger) { min-height: 44px; }
}
@media (min-width: 960px) {
  .filter-body { display: grid; grid-template-columns: 46% minmax(0, 1fr); column-gap:20px; }
  .filter-row, .filter-tools { grid-column: 1 / -1; }
  .filter-row { grid-template-columns: 74px minmax(0, 1fr); padding-block: 2px; }
  .filter-divider { grid-column: 1 / -1; margin-block: 5px 8px; }
  .year-choice, .staff-choice, .episode-choice { grid-column: 1; }
  .airing-choice, .adaptation-choice, .score-choice { grid-column: 2; }
  .episode-choice .choices, .score-choice .choices { gap:1px; }
  .filter-body:has(.type-choice):not(:has(.airing-choice)) .score-choice { grid-column: 1 / -1; }
  .episode-choice button, .score-choice button { padding-inline: 8px; }
  .filter-row .years { gap: 8px; }
  .years :deep(.watch-select) { width: 108px; }
}
@media (min-width: 960px) and (max-height: 810px) and (pointer: fine) {
  .panel-content { padding-block: 9px 5px; }
  .choices button { min-height: 31px; }
  .filter-tools { margin-top: 6px; padding-top: 4px; }
}
dialog.discovery-panel {
  position: fixed; inset: auto 0 0; max-width: none; max-height: 94dvh; margin: 0; border-radius: 22px 22px 0 0;
  overflow: hidden; background: var(--surface);
}
dialog::backdrop { background: rgb(11 24 55 / .38); }
:global(html:has(.discovery-panel[open])) { overflow: hidden; }
dialog .panel-content { display: flex; flex-direction: column; height: min(90dvh,800px); padding: 0; }
dialog header, dialog footer { flex: none; margin: 0; padding: 10px 16px; }
dialog header { border-bottom: 1px solid var(--line); padding-right: 9px; }
dialog header strong { font-size: 17px; }
dialog .tag-mode { margin-left: auto; padding: 0; background: transparent; }
dialog .tag-mode button[aria-pressed="true"] { box-shadow: none; background: var(--soft); }
dialog .filter-body { flex: 1; padding: 12px 16px; overflow-y: auto; overscroll-behavior: contain; }
dialog .filter-row { display: block; }
dialog .filter-tools { border: 0; margin-top: 0; justify-content: space-between; }
dialog .filter-body { font-size: 14px; }
dialog .filter-row > span { display: block; margin: 3px 0 5px; }
dialog .choices { gap: 0; }
dialog .filter-row:nth-child(-n+3) .choices { display: grid; grid-template-columns: repeat(5, minmax(0,1fr)); column-gap: 3px; }
dialog .filter-row:nth-child(-n+3) .choices button { padding-inline: 0; }
dialog .type-choice .choices { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); }
dialog .episode-choice .choices { display: grid; grid-template-columns: repeat(2, 1fr); }
dialog .score-choice .choices { display: grid; grid-template-columns: repeat(4, 1fr); }
dialog .choices button { padding-inline: 8px; }
dialog .choices button, dialog header button { min-width: 44px; }
@media (max-width: 360px) {
  dialog .filter-body { font-size: 13px; }
  dialog .airing-choice .choices { display: grid; grid-template-columns: repeat(3, 1fr); }
  dialog .type-choice .choices button { padding-inline: 2px; }
}
@media (max-height: 520px) {
  dialog footer, dialog header { padding-block: 4px; }
}
dialog .years :deep(.watch-select) { flex: 1; min-width: 0; }
dialog footer { gap: 10px; padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
dialog footer .primary { flex: 1; min-height: 44px; }
dialog footer .reset { margin: 0; min-width: 25%; }
</style>
