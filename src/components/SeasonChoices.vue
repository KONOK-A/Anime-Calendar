<script setup lang="ts" generic="T extends string | number">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { normalizeSearchTitle } from '../../shared/catalog-search';
import Icon from './Icon.vue';

const props = defineProps<{ label: string; options: { id: T; label: string; count: number; aliases?: string[] }[];
  selected?: T[]; searchable?: boolean }>();
const emit = defineEmits<{ change: [values: T[]] }>();
const expanded = ref(false), term = ref('');
const trigger = ref<HTMLButtonElement>();
const search = ref<HTMLInputElement>();
const list = ref<HTMLElement>();
const picked = computed(() => new Set(props.selected));
const narrow = matchMedia('(max-width:767px)');
const mobile = ref(narrow.matches);
function resize() { mobile.value = narrow.matches; }
narrow.addEventListener('change', resize);
onUnmounted(() => narrow.removeEventListener('change', resize));
const limit = computed(() => props.searchable ? (mobile.value ? 2 : 3) : (mobile.value ? 3 : 6));
const shown = computed(() => {
  const query = normalizeSearchTitle(term.value);
  if (expanded.value) return props.options.filter(item => !query ||
    normalizeSearchTitle(item.label).includes(query) || item.aliases?.some(alias => alias.includes(query)));
  const unselected = props.options.filter(item => !picked.value.has(item.id));
  const show = new Set(unselected.slice(0, Math.max(0, limit.value - picked.value.size)));
  return props.options.filter(item => picked.value.has(item.id) || show.has(item));
});
const retained = computed(() => expanded.value && term.value
  ? props.options.filter(item => picked.value.has(item.id) && !shown.value.includes(item)) : []);
watch(term, () => { if (list.value) list.value.scrollTop = 0; });
async function expand() {
  expanded.value = true;
  await nextTick();
  if (props.searchable && matchMedia('(hover:hover) and (pointer:fine)').matches) search.value?.focus({preventScroll: true});
  if (list.value && list.value.getBoundingClientRect().bottom > innerHeight - (mobile.value ? 140 : 52)) {
    trigger.value?.scrollIntoView({block:'center',behavior:'instant'});
  }
}
function toggle(value: T) {
  const values = new Set(picked.value);
  if (values.has(value)) values.delete(value);
  else values.add(value);
  emit('change', [...values]);
}
function collapse(event?: KeyboardEvent) {
  if (!expanded.value) return;
  event?.stopPropagation();
  expanded.value = false;
  term.value = '';
  void nextTick(() => trigger.value?.focus({ preventScroll: true }));
}
</script>
<template>
  <div v-if="options.length" role="group" :aria-label="label" class="season-choices" :class="{ expanded, studios: searchable }"
    @keydown.esc="collapse">
    <span>{{ label }}</span>
    <button type="button" :aria-pressed="!picked.size" @click="emit('change', [])">全部</button>
    <button v-for="item in (expanded ? retained : shown)" :key="item.id" type="button"
      :title="item.label + ' · ' + item.count + ' 部'" :aria-pressed="picked.has(item.id)" @click="toggle(item.id)">
      <span>{{ item.label }}</span>
    </button>
    <button v-if="options.length > limit" ref="trigger" class="expand-choices" type="button" :aria-expanded="expanded"
      :aria-label="(expanded ? '收起' : '更多') + label" @click="expanded ? collapse() : expand()">
      {{ expanded ? '收起' : '更多' }}<Icon name="chevron" :size="13" />
    </button>
    <small v-if="picked.size > 1" class="rule">{{ searchable ? '任一制作方' : '同时包含' }}</small>
    <div v-if="expanded && searchable" class="studio-field">
      <Icon name="search" :size="15"/>
      <input ref="search" v-model="term" type="search" aria-label="查找本季制作公司" placeholder="搜索公司、原名或简称" />
    </div>
    <small v-if="expanded && searchable" class="studio-count">{{ shown.length }} 家</small>
    <div v-if="expanded" ref="list" class="choice-list">
      <button v-for="item in shown" :key="item.id" type="button" :aria-label="item.label" :aria-pressed="picked.has(item.id)"
        :title="item.label + ' · ' + item.count + ' 部'" @click="toggle(item.id)">
        <span>{{ item.label }}</span><small v-if="searchable">{{ item.count }} 部</small>
      </button>
      <small v-if="!shown.length">没有匹配的制作公司</small>
    </div>
  </div>
</template>
<style scoped>
.season-choices > span { min-width: 52px; }
.season-choices > button > span { max-width: 14em; text-overflow: ellipsis; overflow: hidden; }
.season-choices .expand-choices { gap: 2px; color: var(--accent); }
.expand-choices svg { transform: rotate(90deg); }
.expanded .expand-choices svg { transform: rotate(-90deg); }
.choice-list { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; max-height: 202px; overflow: auto; overscroll-behavior: contain; padding: 5px 0; }
.season-choices .choice-list button { max-width: 100%; flex: none; padding-inline: 10px; white-space: normal; overflow-wrap: anywhere; }
.choice-list small, .rule { color: var(--muted); font-size: 12px; }
.rule { margin-left: 6px; }
.studio-field { position:relative; margin-left: auto; width:min(100%, 260px); }
.studio-field svg { position:absolute; top:50%; left:11px; transform:translateY(-50%); color:var(--muted); pointer-events:none; }
.studio-count { min-width: 44px; font-size:12px; text-align:right; color:var(--muted); font-variant-numeric: tabular-nums; }
.season-choices input {
  display: block; font-size: 13px; min-height: 36px; width: 100%; border-radius: 9px;
  padding: 5px 11px 5px 34px; border: 1px solid var(--line); background: var(--surface); color: var(--ink);
}
.season-choices input:focus { border-color: var(--field-focus); outline: 0; box-shadow: 0 0 0 3px var(--field-halo); }
.studios .choice-list {
  display: grid; grid-template-columns: repeat(auto-fill,minmax(min(222px,100%),1fr));
  align-content: start; margin-top: 6px; gap: 2px 22px; padding: 6px 5px 0 0;
  border-top: 1px solid var(--line); max-height: 215px; scrollbar-width: thin;
}
.studios .choice-list > button {
  min-width: 0; justify-content: space-between; text-align: left; gap: 10px;
  min-height: 40px; padding: 6px 10px; line-height: 1.5;
}
.studios .choice-list button span { min-width: 0; overflow-wrap: anywhere; }
.studios .choice-list small { flex: none; white-space: nowrap; font-variant-numeric: tabular-nums; }
.studios .choice-list > small { grid-column: 1 / -1; padding: 10px; text-align: center; }
.studios .choice-list button[aria-pressed=true] small { color: inherit; }
@media (pointer:coarse) {
  .studios .choice-list > button, .season-choices input { min-height: 44px; }
}
@media (max-width: 767px) {
  .season-choices[role="group"] > button { flex: 0 1 auto; padding-inline: 9px; }
  .studio-field { width: 100%; margin: 4px 0; order: 1; }
  .studio-count { margin-left:auto; }
  .season-choices input { font-size: 16px; min-height: 44px; }
  .studios .choice-list { order:2; grid-template-columns: repeat(2,minmax(0, 1fr)); column-gap:8px; max-height:189px; padding-right: 0; }
  .studios .choice-list > button { min-height: 44px; padding: 6px 7px; gap: 4px; }
  .studios .choice-list small { font-size:11px; }
  .rule { font-size: 11px; }
  .season-choices > button > span { max-width: 9em; }
  .season-choices.studios > button > span { max-width: calc((100vw - 210px) / 2); }
  .season-choices[role="group"] button { min-width: 44px; }
}
</style>
