<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { Anime } from '../../shared/types';
import AnimeCard from './AnimeCard.vue';
import Icon from './Icon.vue';

const props = defineProps<{ items: Anime[]; date?: string }>();
const shelf = ref<HTMLElement>();
const back = ref<HTMLButtonElement>();
const forward = ref<HTMLButtonElement>();
const canBack = ref(false), canForward = ref(false);

function updateEdges() {
  const el = shelf.value;
  if (!el) return;
  canBack.value = el.scrollLeft > 1;
  canForward.value = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
}

watch(shelf, (el, _, cleanup) => {
  if (!el) return;
  const resize = new ResizeObserver(updateEdges);
  resize.observe(el);
  cleanup(() => resize.disconnect());
}, { flush: 'post' });
watch(() => props.items.length, updateEdges, { flush: 'post' });

async function step(direction: -1 | 1) {
  const el = shelf.value;
  if (!el || el.children.length < 2) return;
  // Swiping or reaching a short final group can put the first card between
  // page boundaries. Step to the adjacent boundary so going back is symmetric.
  const stride = el.children[1]!.getBoundingClientRect().x - el.children[0]!.getBoundingClientRect().x;
  if (stride <= 0) return;
  const perView = Math.max(1, Math.round(el.clientWidth / stride));
  const first = Math.round(el.scrollLeft / stride);
  const position = first / perView;
  const group = direction === 1 ? Math.floor(position) + 1 : Math.ceil(position) - 1;
  el.scrollTo({ left: group * perView * stride, behavior: 'instant' });
  updateEdges();
  await nextTick();
  if (direction === 1 && !canForward.value) back.value?.focus({ preventScroll: true });
  if (direction === -1 && !canBack.value) forward.value?.focus({ preventScroll: true });
}
</script>

<template>
  <section class="today-posters" aria-label="今日片单">
    <div class="section-heading">
      <h2>今日片单</h2>
      <span>{{ items.length }} 部 · {{ date }}</span>
      <div v-if="canBack || canForward" class="poster-steps" role="group" aria-label="浏览今日片单">
        <button ref="back" aria-label="上一组作品" title="上一组作品" :disabled="!canBack" @click="step(-1)"><Icon name="back" :size="15" /></button>
        <button ref="forward" aria-label="下一组作品" title="下一组作品" :disabled="!canForward" @click="step(1)"><Icon name="chevron" :size="15" /></button>
      </div>
    </div>
    <div ref="shelf" class="poster-grid" @scroll.passive="updateEdges">
      <AnimeCard v-for="anime in items" :key="anime.id" :anime="anime" showcase />
    </div>
  </section>
</template>

<style scoped>
.today-posters { margin-top: 36px; padding-top: 21px; border-top: 1px solid var(--line); }
.today-posters > .section-heading { display: flex; flex-direction: row; align-items: center; justify-content: flex-start; gap: 16px; min-height: 44px; margin: 0 0 10px; }
.today-posters h2 { font: 25px/1.45 WenKai, serif; letter-spacing: 1px; }
.today-posters > .section-heading > span { font-size: 13px; color: var(--muted); }
.poster-steps { margin-inline-start: auto; display: flex; position: relative; }
.poster-steps::before {
  position: absolute;
  content: '';
  inset: 4px 0;
  border: 1px solid var(--line);
  background: var(--glass);
  border-radius: 22px;
}
.poster-steps button {
  position: relative;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  border: none;
  background: transparent;
  color: var(--ink);
}
.poster-steps button:disabled { opacity: .36; }
.poster-steps button:focus-visible { outline-offset: -6px; }
@media (hover: hover) and (pointer: fine) {
  .poster-steps button:enabled:hover { color: var(--accent); }
}
.poster-steps button:enabled:active { color: var(--accent); transform: scale(.93); }
.today-posters > .poster-grid {
  --poster-inset: 6px;
  --poster-title-size: 14px;
  --poster-copy-padding: 11px 12px 12px;
  --slots: 6;
  --gap: 16px;
  display: grid;
  grid-template-columns: none;
  grid-auto-flow: column;
  grid-auto-columns: calc((100% + var(--gap)) / var(--slots) - var(--gap));
  align-items: stretch;
  gap: var(--gap);
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  scroll-snap-type: x proximity;
  scroll-padding-inline: 2px;
  padding: 6px 2px 18px;
  scrollbar-width: thin;
  scrollbar-color: var(--line) transparent;
}
.today-posters :deep(.anime-card) { scroll-snap-align: start; }
.today-posters :deep(.original-title), .today-posters :deep(.card-tags) { display: none; }
@media(max-width: 1299px) { .today-posters > .poster-grid { --slots: 5; } }
@media(max-width: 1069px) { .today-posters > .poster-grid { --slots: 4; } }
@media(max-width: 839px) { .today-posters > .poster-grid { --slots: 3; } }
@media(max-width: 767px) {
  .today-posters { margin-top: 26px; padding-top: 14px; }
  .today-posters h2 { font-size: 22px; }
  .today-posters > .section-heading { gap: 9px; margin-bottom: 5px; }
  .today-posters > .section-heading > span { font-size: 11px; }
  .today-posters > .poster-grid { --gap: 12px; --poster-copy-padding: 10px 9px 12px; }
}
@media(max-width: 559px) { .today-posters > .poster-grid { --slots: 2; } }
</style>
