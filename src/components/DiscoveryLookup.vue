<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { isStaffPosition, staffRoles, type DiscoveryResult, type StaffPosition, type Suggestion } from '../../shared/discovery';
import { useAppState } from '../state';
import DiscoveryOptions from './DiscoveryOptions.vue';
import WatchSelect from '../watchlist/WatchSelect.vue';
import Icon from './Icon.vue';

const props = defineProps<{ choice?: Suggestion }>();
const emit = defineEmits<{ select: [item: Suggestion, remove?: boolean] }>();
const state = useAppState(), id = useId();
const role = ref<StaffPosition>(), name = ref(''), more = ref(0), active = ref(-1);
const result = ref<DiscoveryResult>(), failed = ref(false);
const input = ref<HTMLInputElement>();
const picker = ref<InstanceType<typeof WatchSelect>>();
const choices = [{ value: '', label: '选择职位' }, ...Object.entries(staffRoles).map(([value,label]) => ({value, label}))];
const options = computed(() => result.value?.suggestions ?? []);
function keepChoicesVisible() {
  const field = input.value, panel = field?.closest<HTMLElement>('dialog [data-select-viewport]');
  if (!field || !panel || !options.value.length) return;
  const viewport = panel.getBoundingClientRect(), box = field.getBoundingClientRect();
  if (box.top < viewport.top || box.bottom + 135 > viewport.bottom) {
    panel.scrollTop += box.top - viewport.top - 10;
  }
}
watch(input, (field, _, cleanup) => {
  const panel = field?.closest('dialog [data-select-viewport]');
  if (!panel) return;
  const observer = new ResizeObserver(keepChoicesVisible);
  observer.observe(panel);
  cleanup(() => observer.disconnect());
});
watch(options, keepChoicesVisible, { flush: 'post' });
function selectRole(value: string) {
  const key = Number(value);
  role.value = isStaffPosition(key) ? key : undefined;
  more.value = 0;
  name.value = '';
}
function changeRole(value: string) {
  selectRole(value);
  if (!role.value && props.choice) emit('select', props.choice, true);
}
watch(name, () => { more.value = 0; });
watch([role, name, more], ([position, q, n], previous, cleanup) => {
  result.value = undefined;
  failed.value = false;
  active.value = -1;
  if (!position) return;
  const controller = new AbortController();
  const timer = window.setTimeout(async () => {
    try {
      const data = await state.searchDiscovery({ q, more: n, kind: 'staff', lookupRole: position, filters: {} }, controller.signal);
      if (!controller.signal.aborted) result.value = data;
    } catch { if (!controller.signal.aborted) failed.value = true; }
  }, q && previous[1] !== q ? 180 : 0);
  cleanup(() => { window.clearTimeout(timer); controller.abort(); });
});
function choose(item: Suggestion) {
  selectRole('');
  emit('select', item);
  void nextTick(() => picker.value?.focus());
}
function handleKey(event: KeyboardEvent) {
  if (event.isComposing || !options.value.length) return;
  if (event.key === 'ArrowDown') active.value = (active.value + 1) % options.value.length;
  else if (event.key === 'ArrowUp') active.value = active.value <= 0 ? options.value.length - 1 : active.value - 1;
  else if (event.key === 'Enter' && active.value >= 0) choose(options.value[active.value]!);
  else return;
  event.preventDefault();
  void nextTick(() => document.getElementById(id + '-' + active.value)?.scrollIntoView({block:'nearest'}));
}
function cancel(event: KeyboardEvent) {
  if (!role.value || event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  selectRole('');
  void nextTick(() => picker.value?.focus());
}
</script>
<template>
  <div @keydown.esc="cancel">
    <div class="lookup">
      <WatchSelect ref="picker" :model-value="String(role ?? choice?.position ?? '')" :options="choices" label="主创职位"
        @update:model-value="changeRole" @reselect="changeRole" />
      <input v-if="role" ref="input" v-model.trim="name" type="search" aria-label="按姓名查找主创" placeholder="按姓名查找" maxlength="120"
        @focus="keepChoicesVisible" autocomplete="off" enterkeyhint="search"
        :aria-controls="result ? id : undefined" :aria-activedescendant="active >= 0 ? id + '-' + active : undefined" @keydown="handleKey" />
      <button v-if="choice" type="button" :aria-label="'移除主创 ' + choice.label" @click="emit('select', choice, true)">
        {{ role && choice.position ? staffRoles[choice.position] + ' · ' : '' }}{{ choice.label }} <Icon name="close" :size="14"/>
      </button>
    </div>
    <p v-if="failed || result && !result.available" role="status">主创资料暂不可用</p>
    <p v-else-if="result && !options.length" role="status">没有匹配的主创</p>
    <DiscoveryOptions v-else-if="result" :list-id="id" :items="options" :active="active" :more="more" :has-more="result.hasMore"
      fixed-kind @choose="choose" @expand="more = $event; input?.focus({ preventScroll: true })" />
  </div>
</template>
<style scoped>
.lookup { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.lookup :deep(.watch-select-trigger) { min-height: 36px; border-radius: 9px; }
.lookup :deep(.watch-select) { width: 133px; }
input, button { background: var(--surface); border: 1px solid var(--line); min-width: 0; min-height: 36px; border-radius: 9px; padding: 5px 10px; }
input { flex: 1; max-width: 260px; }
input:focus { border-color: var(--field-focus); outline: none; box-shadow: 0 0 0 3px var(--field-halo); }
button { display: inline-flex; align-items: center; gap: 6px; color: var(--accent); overflow-wrap: anywhere; }
button svg { flex:none; }
p { color: var(--muted); padding-block: 8px; }
@media (max-width:767px), (pointer:coarse) {
  input,button,.lookup :deep(.watch-select-trigger) { min-height: 44px; }
  input { font-size: 16px; }
}
</style>
