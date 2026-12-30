<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { formatLabel } from '../../shared/work-format';
import { dateKey, formatClock, seasonLabel } from '../../shared/schedule';
import type { AiringEvent } from '../../shared/types';
import { featuredEvents, initialFeatured } from '../presentation';
import { useAppState } from '../state';
import { resolveRatingSummary } from '../rating-display';
import { animateSaved, useMotionScope } from '../motion';
import { useCoverLight } from '../lightframe/useCoverLight';
import SceneBackdrop from './SceneBackdrop.vue';
import Poster from './Poster.vue';
import { posterSource } from '../poster-source';
import Icon from './Icon.vue';
import RatingBadge from './RatingBadge.vue';

const props = defineProps<{ events: AiringEvent[] }>();
const state = useAppState(), selected = ref(''), element = ref<HTMLElement>(), saveButton = ref<HTMLElement>();
const inView = ref(false);
const active = useMotionScope(element, { inView });
const { enabled, lit, running, onImageEvent } = useCoverLight(element, selected, active);
const direction = ref(1);
const todayKey = computed(() => `${state.timezone.value}:${dateKey(state.now.value, state.timezone.value)}`);
const candidates = computed(() => featuredEvents(props.events, state.favorites.value, state.now.value, state.timezone.value));
const candidateKeys = computed(() => candidates.value.map(x => `${x.animeId}:${x.at}`).join('|'));
watch([todayKey, candidateKeys], (value, previous) => {
  if (value[0] !== previous?.[0] || !candidates.value.some(x => x.animeId === selected.value)) {
    selected.value = initialFeatured(candidates.value, state.now.value, state.favorites.value)?.animeId ?? '';
  }
}, { immediate: true });
const event = computed(() => candidates.value.find(x => x.animeId === selected.value));
const anime = computed(() => state.catalog.value?.items.find(x => x.id === selected.value));
const detail = computed(() => state.details.get(selected.value));
const ratingSummary = computed(() => resolveRatingSummary(undefined, state.ratingSummaries.get(selected.value), detail.value?.rating, anime.value?.sourceUrl ?? '', detail.value?.detailFetchedAt));
const index = computed(() => candidates.value.findIndex(x => x.animeId === selected.value));
const saved = computed(() => state.favorites.value.includes(selected.value));
const imageFailed = ref(false);
const washSource = computed(() => anime.value && detail.value?.image ? posterSource(anime.value.id, 'card', detail.value.image, detail.value.detailFetchedAt) : null);
watch(washSource, () => { imageFailed.value = false; });
watch(selected, () => { imageFailed.value = false; });
watch([selected, inView], ([id, visible], _, cleanup) => {
  if (id && visible) cleanup(state.observeCard(id));
});
function washImageFailed(event: Event) {
  const image = event.currentTarget;
  if (image instanceof HTMLImageElement && image.dataset.animeId === selected.value && image.getAttribute('src') === washSource.value) imageFailed.value = true;
}
function change(value: number) { direction.value = value; const item = candidates.value[(index.value + value + candidates.value.length) % candidates.value.length]; if (item) selected.value = item.animeId; }
function leave(element: Element) { element.setAttribute('inert', ''); element.setAttribute('aria-hidden', 'true'); }
function enter(element: Element) { element.removeAttribute('inert'); element.removeAttribute('aria-hidden'); }
function leaveTitle(element: Element) { leave(element); element.setAttribute('hidden', ''); }
function enterTitle(element: Element) { enter(element); element.removeAttribute('hidden'); }
let feedback: Animation | undefined;
async function toggleSaved() {
  const id = selected.value, previous = saved.value;
  await state.toggleFavorite(id);
  if (id === selected.value && previous !== saved.value) { feedback?.cancel(); feedback = animateSaved(saveButton.value, state.appearance.reducedMotion.value); }
}
watch(() => state.appearance.reducedMotion.value, reduced => { if (reduced) feedback?.cancel(); });
onUnmounted(() => feedback?.cancel());
const date = computed(() => new Intl.DateTimeFormat('zh-CN', { timeZone: state.timezone.value, year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(new Date(state.now.value)));
const transitionDuration = computed(() => state.appearance.reducedMotion.value ? 0 : { enter: 420, leave: 180 });
const titleDuration = computed(() => state.appearance.reducedMotion.value ? 0 : { enter: 240, leave: 0 });
</script>
<template>
  <section ref="element" :data-lit="lit" class="featured-hero frame-hero" :class="{ 'is-empty': !anime }" :data-motion="running ? 'running' : 'paused'" :data-direction="direction" aria-label="今日作品" @load.capture="onImageEvent" @error.capture="onImageEvent">
    <div class="frame-wash-window" aria-hidden="true"><Transition name="frame-wash" :duration="transitionDuration" @before-leave="leave" @before-enter="enter"><div v-if="anime" :key="anime.id" class="frame-wash"><img v-if="washSource && !imageFailed" :src="washSource" :data-anime-id="anime.id" alt="" @error="washImageFailed" /></div></Transition></div>
    <div v-if="enabled && anime" ref="layer" class="cover-light" aria-hidden="true">
      <Transition name="exposure">
        <div :key="anime.id" class="cover-exposure" :class="{ ready: lit }">
          <canvas ref="shade" />
          <canvas ref="sun" class="cover-sun" />
        </div>
      </Transition>
    </div>
    <div class="frame-copy">
      <p class="frame-eyebrow"><span class="frame-airing-mark" /><span>今日放送</span><i />{{ date }}</p>
      <div class="frame-title-stage">
        <Transition name="frame-copy" appear :duration="titleDuration" @before-leave="leaveTitle" @before-enter="enterTitle">
          <div v-if="anime" :key="anime.id" class="hero-work hero-work-rated"><div class="hero-title-rating"><h2><a class="frame-title-link" :href="`#/anime/${anime.id}`" :title="anime.title">{{ anime.title }}</a></h2><div class="hero-rating-slot"><RatingBadge v-if="ratingSummary?.score != null || ratingSummary?.insufficient" :summary="ratingSummary" variant="hero" /></div></div><p v-if="anime.originalTitle !== anime.title" class="frame-original">{{ anime.originalTitle }}</p><p class="frame-meta"><span>{{ formatLabel(anime) }}</span><i aria-hidden="true" /><span>{{ seasonLabel(anime.season) }}</span></p></div>
          <div v-else class="hero-work frame-empty"><h2>{{ state.browse.weekly.onlyFavorites ? '今天没有追番排期' : '今天没有排期' }}</h2></div>
        </Transition>
      </div>
      <div v-if="anime && event" class="frame-airing"><time :datetime="event.at">{{ formatClock(event.at, state.timezone.value) }}</time><span>{{ anime.networkAiring ? '网络配信' : '日本放送时间' }}</span><span v-if="event.basis !== 'estimated'" class="frame-basis">{{ event.basis === 'official' ? '官方公告' : '单次放送' }}</span></div>
      <div class="frame-actions">
        <button v-if="!anime && state.browse.weekly.onlyFavorites" class="button primary" @click="state.browse.weekly.onlyFavorites = false">查看全部番剧<Icon name="chevron" :size="15" /></button>
        <a v-else class="button primary" :href="anime ? `#/anime/${anime.id}` : '#/season'" :aria-label="anime ? '打开今日作品详情' : '浏览季度新番'">{{ anime ? '查看作品' : '浏览季度新番' }}<Icon name="chevron" :size="15" /></a>
        <button v-if="anime" ref="saveButton" class="hero-save" :class="{ saved }" :aria-label="saved ? `取消追番 ${anime.title}` : `追番 ${anime.title}`" :aria-pressed="saved" @click="toggleSaved"><Icon name="bookmark" :size="17" /><span>{{ saved ? '已追番' : '加入追番' }}</span></button>
      </div>
    </div>
    <div class="frame-visual-stage">
      <SceneBackdrop animate />
      <div class="frame-poster-stage"><Transition name="frame-poster" appear :duration="transitionDuration" @before-leave="leave" @before-enter="enter"><a v-if="anime" :key="anime.id" class="hero-poster" :href="`#/anime/${anime.id}`" :aria-label="`打开${anime.title}作品页`"><div class="frame-poster-image"><Poster :data-anime-id="anime.id" :id="anime.id" :revision="detail?.detailFetchedAt" size="hero" :image="detail?.image" :title="anime.title" :theme="state.appearance.theme.value" priority /><span class="frame-image-sheen" aria-hidden="true"><canvas v-if="enabled" ref="coating" /></span></div><span class="frame-poster-caption"><span>{{ formatLabel(anime) }}</span><span v-if="saved">已追番</span></span></a></Transition></div>
      <div v-if="candidates.length > 1" class="hero-pagination" role="group" :aria-label="`切换今日作品：第${index + 1}部，共${candidates.length}部`"><button aria-label="上一部今日作品" @click="change(-1)"><Icon name="back" :size="16" /></button><span class="hero-slide-track" aria-hidden="true" :style="{ '--hero-slide': (index + 1) / candidates.length }" /><button aria-label="下一部今日作品" @click="change(1)"><Icon name="chevron" :size="16" /></button></div>
    </div>
    <span class="frame-edge-light" aria-hidden="true" />
  </section>
</template>
