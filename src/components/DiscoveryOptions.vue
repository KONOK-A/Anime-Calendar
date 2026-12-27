<script setup lang="ts">
import { kindLabels, type Suggestion } from '../../shared/discovery';
import { roleSummary } from '../discovery';
import Icon from './Icon.vue';

defineProps<{ listId: string; items: Suggestion[]; active: number; fixedKind?: boolean; more?: number; hasMore?: boolean; kind?: Suggestion['kind'] }>();
const emit = defineEmits<{ choose: [item: Suggestion]; expand: [page: number, kind?: Suggestion['kind']] }>();
</script>
<template>
  <div class="discovery-options">
    <div v-if="more && !fixedKind" class="choice-types" role="group" aria-label="匹配类型">
      <button type="button" :aria-pressed="!kind" @click="emit('expand', 1)">全部</button>
      <button v-for="(name, type) in kindLabels" :key="type" type="button" :aria-pressed="type === kind"
        @click="emit('expand', 1, type)">{{ name }}</button>
    </div>
    <div :id="listId" role="listbox" aria-label="相关匹配">
      <button v-for="(option, i) in items" :id="listId + '-' + i" :key="option.kind + option.id" type="button" role="option"
        :aria-selected="active === i" :title="[option.label, option.hint].filter(Boolean).join(' · ')" @click="emit('choose', option)">
        <span class="option-type">{{ kindLabels[option.kind] }}</span>
        <span class="option-name"><strong>{{ option.label }}</strong>
          <small v-if="option.hint || option.positions?.length">{{ [option.hint, roleSummary(option)].filter(Boolean).join(' · ') }}</small>
        </span>
        <Icon name="chevron" :size="16" />
      </button>
    </div>
    <p v-if="!items.length && more">没有匹配的{{ kind ? kindLabels[kind] : '名称' }}</p>
    <div v-if="more || hasMore" class="choice-footer">
      <button v-if="!more" type="button" @click="emit('expand', 1)">更多匹配 <Icon name="chevron" :size="14" /></button>
      <template v-else>
        <button type="button" @click="emit('expand', 0)">收起</button>
        <button v-if="more > 1" type="button" @click="emit('expand', more - 1, kind)">上一组</button>
        <button v-if="hasMore" type="button" @click="emit('expand', more + 1, kind)">下一组</button>
      </template>
    </div>
  </div>
</template>
<style scoped>
.discovery-options {
  margin-top: 10px;
  background: var(--glass);
  border: 1px solid var(--line);
  border-radius: 15px;
  padding: 4px;
  font-size: 13px;
  color: var(--muted);
}
button {
  border: 0;
  background: transparent;
  color: inherit;
  min-height: 34px;
  border-radius: 9px;
  padding: 4px 10px;
}
[role="option"] {
  display: grid;
  grid-template-columns: 62px minmax(0,1fr) auto;
  align-items: center;
  width: 100%;
  min-height: 50px;
  gap: 8px;
  text-align: left;
  padding: 8px 13px;
  border-radius: 11px;
}
.option-type { font-size: 12px; color: var(--accent); }
.option-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; overflow-wrap: anywhere; }
.option-name strong, .option-name small {
  min-width: 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.option-name strong { color: var(--ink); font-size: 15px; font-weight: 620; }
.option-name small { font-size: 12px; -webkit-line-clamp: 1; }
button[aria-selected="true"], button[aria-pressed="true"], button:active { background: var(--soft); color: var(--accent); }
.choice-footer, .choice-types { display: flex; flex-wrap: wrap; gap: 3px; align-items: center; }
.choice-footer { border-top: 1px solid var(--line); justify-content: flex-end; }
.choice-footer button { display: flex; align-items: center; gap: 4px; }
.choice-types { border-bottom: 1px solid var(--line); padding: 4px 6px 8px; }
p { padding: 12px; }
@media (hover:hover) and (pointer:fine) {
  button:hover { background: var(--soft); color: var(--accent); }
}
@media (pointer:coarse) { button { min-height: 44px; } }
</style>
