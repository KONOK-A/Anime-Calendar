<script setup lang="ts">
import { computed } from 'vue';
import type { CardRating, RatingSummary } from '../../shared/scores';
import { ratingCaption } from '../rating-display';
import Icon from './Icon.vue';
import '../ratings.css';

const props = withDefaults(defineProps<{ summary?: RatingSummary | CardRating | null; variant?: 'card' | 'hero' | 'detail'; loading?: boolean }>(), { variant: 'card' });
const available = computed(() => props.summary?.score !== null && props.summary?.score !== undefined);
const caption = computed(() => ratingCaption(props.summary));
const label = computed(() => props.summary?.insufficient ? caption.value : available.value ? `${caption.value} ${props.summary!.score!.toFixed(1)} / 10` : props.loading ? '综合评分加载中' : '暂无综合评分');
</script>
<template>
  <span class="rating-badge" :class="[`rating-badge-${variant}`, { 'is-unrated': !available }]" :aria-label="label" :title="label">
    <span v-if="summary?.insufficient" class="rating-sample">样本不足</span>
    <template v-else>
      <Icon name="star" :size="variant === 'card' ? 11 : variant === 'hero' ? 13 : 15" />
      <strong class="rating-badge-score">{{ available ? summary!.score!.toFixed(1) : '—' }}</strong>
      <span v-if="variant === 'detail'" class="rating-badge-label">{{ caption }}</span>
    </template>
  </span>
</template>
