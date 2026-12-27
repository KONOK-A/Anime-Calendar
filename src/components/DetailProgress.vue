<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useAppState } from '../state';
import { defaultWatchRecord, WATCH_STATUS_LABELS, WATCH_LIMITS } from '../watchlist/model';
import Icon from './Icon.vue';

const props = defineProps<{ id: string }>();
const state = useAppState();
const edit = ref<HTMLButtonElement>();
const busy = ref(false);
void state.ensureWatchLibrary();
const record = computed(() => state.watchlist.value.records.find(row => row.id === props.id) ?? defaultWatchRecord(props.id));
const statusLabel = computed(() => record.value.status === 'completed' ? '已看完' : WATCH_STATUS_LABELS[record.value.status]);
const single = computed(() => state.singleWork(props.id));
const total = computed(() => state.episodeCount(props.id));
const fraction = computed(() => total.value ? Math.min((record.value.watched ?? 0) / total.value, 1) : 0);
const canAdvance = computed(() => !record.value.archived && ['wanted', 'watching'].includes(record.value.status) && record.value.watched !== WATCH_LIMITS.watched);
async function advance(event: MouseEvent) {
  if (busy.value || !canAdvance.value) return;
  const button = event.currentTarget;
  busy.value = true;
  try {
    const changed = await state.incrementWatch(props.id, total.value);
    await nextTick();
    if (changed && !canAdvance.value && (document.activeElement === button || document.activeElement === document.body)) edit.value?.focus({ preventScroll: true });
  } finally { busy.value = false; }
}
</script>

<template>
  <div class="detail-progress" :class="{ single }" role="group" aria-label="我的观看进度">
    <span v-if="state.watchStorageError.value" class="progress-error">进度读取失败</span>
    <span v-else-if="!state.watchReady.value">正在读取进度…</span>
    <template v-else>
      <div class="progress-copy" aria-live="polite" aria-atomic="true">
        <strong :class="{ completed: record.status === 'completed' }">
          {{ statusLabel }}
        </strong>
        <template v-if="!single">
        <span v-if="record.watched !== null">{{ record.status === 'completed' ? '' : '已看 ' }}{{ record.watched }}<template v-if="total"> / {{ total }}</template> 集</span>
        <span v-else-if="total">共 {{ total }} 集</span>
        <span v-else>未记录进度</span>
        <div v-if="total" class="progress-track" aria-hidden="true"><i :style="{ transform: 'scaleX(' + fraction + ')' }" /></div>
        </template>
      </div>
      <button v-if="canAdvance" type="button" class="advance" :aria-disabled="busy || undefined" @click="advance">{{ single ? '标记看完' : '+1 集' }}</button>
    </template>
    <button ref="edit" type="button" class="edit" aria-label="编辑追番记录" title="编辑追番记录"
      @click="state.openWatchEditor(id, undefined, $event)"><Icon name="edit" :size="15" />编辑</button>
  </div>
</template>

<style scoped>
.detail-progress{display:flex;align-items:center;width:300px;max-width:100%;flex-wrap:wrap;gap:4px;font-size:13px;color:var(--muted);margin:10px 0 0}
.progress-copy{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:6px 10px;min-width:144px;flex:1;margin-right:12px;font-variant-numeric:tabular-nums}
.detail-progress.single{width:auto;gap:8px}
.single .progress-copy{display:block;min-width:0;flex:none;margin-right:6px}
.progress-copy strong{color:var(--ink);display:flex;align-items:center;gap:3px;font-weight:650}
.progress-copy .completed{color:var(--accent)}
.progress-track{height:3px;border-radius:3px;overflow:hidden;background:var(--line);grid-column:1/-1}
.progress-track i{display:block;height:100%;border-radius:inherit;background:var(--frame-gradient);transform-origin:left}
@media(prefers-reduced-motion:no-preference){.progress-track i{transition:transform 180ms cubic-bezier(.22,1,.36,1)}}
.detail-progress button{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:34px;border:0;border-radius:9px;padding:0 11px;background:none;color:var(--muted);font-weight:550}
.detail-progress .advance{background:var(--soft);color:var(--accent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 15%,transparent);min-width:64px}
.detail-progress button:active{background:var(--line);color:var(--accent)}
@media(hover:hover) and (pointer:fine){.detail-progress button:hover{background:color-mix(in srgb,var(--accent) 12%,var(--surface));color:var(--accent)}}
@media(pointer:coarse){.detail-progress button:after{content:'';position:absolute;inset:-5px 0}}
@media(max-width:767px){
  .detail-progress{width:100%;font-size:12px;min-height:44px;margin:0}
  .progress-copy{flex:1;min-width:106px;max-width:245px;gap:5px 7px;margin-right:6px}
  .detail-progress button{padding:0 8px}
  .detail-progress .advance{min-width:56px}
}
</style>
