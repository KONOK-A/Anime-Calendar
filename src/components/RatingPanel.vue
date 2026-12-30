<script setup lang="ts">
import { computed } from 'vue';
import type { RatingSummary } from '../../shared/scores';
import { ratingSourceRows } from '../rating-display';
import { markDisclosureInput } from '../motion';
import Icon from './Icon.vue';
import '../ratings.css';

const props = defineProps<{ summary?: RatingSummary | null; loading?: boolean; error?: string | null }>();
defineEmits<{ retry: [] }>();
const rows = computed(() => ratingSourceRows(props.summary, !!props.loading || !!props.summary?.revalidating && !props.error));
const failed = computed(() => !!props.error || !!props.summary?.sources.some(source => source.status === 'unavailable' || source.status === 'ready' && source.error));
const notes = computed(() => rows.value.filter(row => row.note));
const errorMessage = computed(() => {
  if (props.summary?.insufficient) return '部分来源暂不可用，已有评分样本不足。';
  if (!props.summary?.count) return '评分加载失败，请重试。';
  if (rows.value.some(row => row.expired)) return '已按当前可用的评分计算。';
  if (props.summary.count === 1) return '综合评分暂不可用，先显示单站评分。';
  return '评分更新失败，先显示之前的结果。';
});
</script>
<template>
  <section class="rating-panel" aria-label="作品评分" :aria-busy="!!loading">
    <div class="rating-panel-heading"><h2>评分来源</h2><span v-if="loading" class="rating-panel-status" role="status">{{ summary ? '更新中' : '加载中' }}</span><button class="text-button rating-refresh" :aria-label="failed ? '重试加载评分' : '刷新评分'" :disabled="loading" @click="$emit('retry')"><Icon name="refresh" :size="12" />{{ failed ? '重试' : '刷新评分' }}</button></div>
    <div class="rating-sources">
      <div v-for="row in rows" :key="row.provider" class="rating-source" :data-provider="row.provider" :class="{ 'is-missing': row.score === null }">
        <a v-if="row.url" class="rating-provider" :href="row.url" target="_blank" rel="noopener noreferrer" :title="row.note || `${row.name} 原始评分`">{{ row.name }}<Icon name="external" :size="11" /></a><span v-else class="rating-provider" :title="row.note">{{ row.name }}</span>
        <strong class="rating-source-score"><template v-if="row.scoreLabel.includes(' / ')">{{ row.scoreLabel.split(' / ')[0] }}<span class="rating-source-scale"> / {{ row.scoreLabel.split(' / ')[1] }}</span></template><template v-else>{{ row.scoreLabel }}</template></strong><span class="rating-source-votes">{{ row.votesLabel }}</span>
      </div>
    </div>
    <p v-if="error" class="rating-load-error" :class="{ 'has-scores': summary?.count }" role="status" :title="error">
      <Icon name="info" :size="13" />{{ errorMessage }}
    </p>
    <details class="rating-explanation">
      <summary @click="markDisclosureInput">评分说明<Icon name="chevron" :size="12" /></summary>
      <div class="detail-disclosure-copy">
        <p>番时记综合评分 V1.0 将各站分数换算为 10 分制。评分人数越少，影响越小。人数充足时，各站权重接近相同。</p>
        <p>至少一个站点有 10 人评分才显示分数。人数未知的来源只展示原始分，单站评分注明来源。</p>
        <p>综合分按首播季度校正各站打分尺度。各站评分越接近，校正幅度越小。评分人数按站点分开显示，不做合计。</p>
        <p v-if="rows.some(row => row.provider === 'anilist' && (row.status === 'ready' || row.status === 'unrated'))">AniList 优先采用加权平均分，未公布时采用该站的普通平均分。两者都没有时，仅显示已知的评分人数。</p>
        <p>MyAnimeList 的评分可能略有延迟。</p>
        <p v-if="summary?.fetchedAt">更新于 {{ new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' }).format(new Date(summary.fetchedAt)) }}（北京时间）。</p>
        <p v-for="row in notes" :key="row.provider">{{ row.name }}：{{ row.note }}</p>
        <p v-if="error">{{ error }}</p>
      </div>
    </details>
  </section>
</template>
