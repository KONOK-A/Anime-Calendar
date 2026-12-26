<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue';
import { buildSchedule, dateKey, isPendingSchedule, weekWindow } from '../../shared/schedule';
import type { AiringEvent } from '../../shared/types';
import { useAppState } from '../state';
import AnimeCard from '../components/AnimeCard.vue';
import Icon from '../components/Icon.vue';
import FeaturedHero from '../components/FeaturedHero.vue';
import TodayPosters from '../components/TodayPosters.vue';
import { markDisclosureInput, useListMotion } from '../motion';
import '../calendar.css';

const state = useAppState();
const scheduleHelp = ref<HTMLDetailsElement>();
const favoritesFilter = ref<HTMLInputElement>();
function closeHelpOutside(event: PointerEvent) {
  const help = scheduleHelp.value;
  if (help?.open && event.target instanceof Node && !help.contains(event.target)) help.open = false;
}
function closeHelpOnEscape(event: KeyboardEvent) {
  if (event.key === 'Escape' && scheduleHelp.value?.open) scheduleHelp.value.open = false;
}
onMounted(() => { document.addEventListener('pointerdown', closeHelpOutside, true); document.addEventListener('keydown', closeHelpOnEscape); });
onUnmounted(() => { document.removeEventListener('pointerdown', closeHelpOutside, true); document.removeEventListener('keydown', closeHelpOnEscape); });
const onlyFavorites = computed({ get: () => state.browse.weekly.onlyFavorites, set: value => { state.browse.weekly.onlyFavorites = value; } });
function showAllEvents() {
  onlyFavorites.value = false;
  favoritesFilter.value?.focus();
}
const window = computed(() => weekWindow(state.now.value, state.timezone.value));
const weekdays = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
const today = computed(() => dateKey(state.now.value, state.timezone.value));
// Empty means follow today, including after restoring a tab on the next day.
const selectedDay = computed(() => state.browse.weekly.selectedDay || today.value);
function selectDay(key: string) {
  state.browse.weekly.selectedDay = key === today.value ? '' : key;
}
const days = computed(() => Array.from({ length: 7 }, (_, index) => {
  const at = new Date(Date.parse(window.value.start) + index * 86_400_000).toISOString(), key = dateKey(at, state.timezone.value);
  return { key, name: weekdays[index], day: Number(key.slice(8)), short: `${Number(key.slice(5, 7))}月${Number(key.slice(8))}日` };
}));
watch(days, week => {
  if (!week.some(day => day.key === selectedDay.value)) state.browse.weekly.selectedDay = '';
}, { immediate: true });
const calendarElement = ref<HTMLElement>();
const calendarMotion = useListMotion(calendarElement, () => state.weeklyLayout.value);
const saved = computed(() => new Set(state.favorites.value));
const items = computed(() => new Map(state.catalog.value?.items.map(x => [x.id, x])));
const schedule = computed(() => state.catalog.value ? buildSchedule(state.catalog.value, window.value) : []);
const events = computed(() => onlyFavorites.value ? schedule.value.filter(event => saved.value.has(event.animeId)) : schedule.value);
const grouped = computed(() => {
  const byDay = new Map<string, AiringEvent[]>();
  for (const event of events.value) {
    const day = dateKey(event.at, state.timezone.value);
    const entries = byDay.get(day) ?? [];
    entries.push(event);
    byDay.set(day, entries);
  }
  return days.value.map(day => {
    const entries = byDay.get(day.key) ?? [];
    const tracked = entries.filter(event => event.status !== 'cancelled' && saved.value.has(event.animeId)).length;
    return { ...day, entries, tracked };
  });
});
const todayEntries = computed(() => grouped.value.find(day => day.key === today.value)?.entries ?? []);
const todayPosters = computed(() => {
  const current = todayEntries.value.filter(event => event.status !== 'cancelled');
  return [...new Set(current.map(event => event.animeId))].map(id => items.value.get(id)!);
});
const pending = computed(() => {
  const snapshot = state.catalog.value;
  const listed = new Set(schedule.value.map(event => event.animeId));
  return snapshot?.items.filter(item => !listed.has(item.id) && (!onlyFavorites.value || saved.value.has(item.id)) &&
    isPendingSchedule(item, snapshot, state.now.value, state.currentSeason.value)) ?? [];
});

const horizontalMedia = globalThis.matchMedia('(max-width: 767px)');
const horizontalViewport = ref(horizontalMedia.matches);
const horizontalView = () => ({ timezone: state.timezone.value, day: selectedDay.value, layout: state.weeklyLayout.value, favorites: onlyFavorites.value });
type HorizontalView = ReturnType<typeof horizontalView>;
const horizontalKey = (view: HorizontalView) => `${view.timezone}|${view.day}|rows|${view.favorites ? 'favorites' : 'all'}`;
const horizontalElement = () => calendarElement.value?.querySelector<HTMLElement>('.mobile-selected .day-entries');
// Schedule and view watchers can run in either order; save with the rendered view.
let renderedHorizontalView = horizontalView();
let pendingHorizontal: { key: string; left: number } | undefined;
let horizontalTimer: ReturnType<typeof setTimeout> | undefined, horizontalFrame = 0, horizontalVersion = 0;
let restoringHorizontal = false, horizontalDisposed = false;
function flushHorizontal() {
  clearTimeout(horizontalTimer); horizontalTimer = undefined;
  if (!pendingHorizontal) return;
  const { key, left } = pendingHorizontal; pendingHorizontal = undefined;
  const positions = state.browse.weekly.horizontalScroll ??= {};
  if (positions[key] !== left) positions[key] = left;
}
function rememberHorizontal(view: HorizontalView) {
  if (restoringHorizontal || !horizontalViewport.value || view.layout !== 'rows') return;
  const element = horizontalElement();
  if (!element || element.closest<HTMLElement>('.day-column')?.dataset.day !== view.day || element.scrollWidth <= element.clientWidth) return;
  pendingHorizontal = { key: horizontalKey(view), left: element.scrollLeft };
}
function horizontalScrolled(event: Event) {
  if (event.currentTarget !== horizontalElement()) return;
  rememberHorizontal(horizontalView());
  if (pendingHorizontal && !horizontalTimer) horizontalTimer = setTimeout(flushHorizontal, 120);
}
function cancelHorizontalRestore(event: Event) {
  if (!restoringHorizontal || event.currentTarget !== horizontalElement()) return;
  horizontalVersion++; cancelAnimationFrame(horizontalFrame); horizontalFrame = 0;
  renderedHorizontalView = horizontalView(); restoringHorizontal = false;
}
function restoreHorizontal() {
  const version = ++horizontalVersion;
  cancelAnimationFrame(horizontalFrame); restoringHorizontal = true;
  void nextTick(async () => {
    if (horizontalDisposed || version !== horizontalVersion) return;
    await calendarMotion.settled();
    if (horizontalDisposed || version !== horizontalVersion) return;
    horizontalFrame = requestAnimationFrame(() => {
      horizontalFrame = 0;
      if (horizontalDisposed || version !== horizontalVersion) return;
      const view = horizontalView(), element = horizontalElement();
      if (horizontalViewport.value && view.layout === 'rows' && element) {
        const maximum = Math.max(0, element.scrollWidth - element.clientWidth);
        element.scrollLeft = Math.min(state.browse.weekly.horizontalScroll?.[horizontalKey(view)] ?? 0, maximum);
      }
      renderedHorizontalView = view;
      restoringHorizontal = false;
    });
  });
}
function saveVisibleHorizontal() { rememberHorizontal(renderedHorizontalView); flushHorizontal(); }
function horizontalViewportChanged() {
  flushHorizontal(); horizontalViewport.value = horizontalMedia.matches; restoreHorizontal();
}
watch(horizontalView, () => { saveVisibleHorizontal(); restoreHorizontal(); }, { flush: 'pre' });
watch(events, () => { saveVisibleHorizontal(); restoreHorizontal(); }, { flush: 'pre' });
onMounted(() => {
  horizontalMedia.addEventListener('change', horizontalViewportChanged);
  globalThis.addEventListener('pagehide', saveVisibleHorizontal);
  restoreHorizontal();
});
onBeforeUnmount(() => {
  saveVisibleHorizontal(); horizontalDisposed = true; horizontalVersion++;
  cancelAnimationFrame(horizontalFrame);
  horizontalMedia.removeEventListener('change', horizontalViewportChanged);
  globalThis.removeEventListener('pagehide', saveVisibleHorizontal);
});
</script>
<template>
  <section class="weekly-page" aria-label="本周番表">
    <FeaturedHero :events="todayEntries" />
    <div class="view-heading weekly-heading">
      <div class="week-meta">
        <h1>本周番表<span class="heading-dot">.</span></h1>
        <div class="week-summary">
          <span>{{ days[0]?.short }} – {{ days[6]?.short }}</span>
          <span class="weekly-count" aria-live="polite" aria-atomic="true">{{ events.length }} 条排期</span>
        </div>
      </div>
      <div class="weekly-controls">
        <div class="weekly-layout-switch" role="group" aria-label="番表布局">
          <button type="button" aria-label="竖列番表" :aria-pressed="state.weeklyLayout.value === 'columns'" @click="state.setWeeklyLayout('columns')"><Icon name="columns" :size="16" /><span>竖列</span></button>
          <button type="button" aria-label="横排番表" :aria-pressed="state.weeklyLayout.value === 'rows'" @click="state.setWeeklyLayout('rows')"><Icon name="rows" :size="16" /><span>横排</span></button>
        </div>
        <label class="weekly-filter">
          <input ref="favoritesFilter" v-model="onlyFavorites" type="checkbox" />
          <Icon name="bookmark" :size="16" />只看追番
        </label>
        <details ref="scheduleHelp" class="schedule-help">
          <summary @click="markDisclosureInput"><Icon name="info" :size="15" />排期说明</summary>
          <p>按常规网络配信时间整理，跨季续播的作品也包括在内。时间按周推算，到点不一定已上线。<span class="date-hint">日期上的圆点表示当天有追番排期。</span>还没确认网络时间的作品放在下方「排期待定」。</p>
        </details>
      </div>
    </div>
    <div v-if="events.length" class="day-tabs" role="group" aria-label="选择日期">
      <button v-for="day in grouped" :key="day.key" :aria-label="`${day.name} ${day.short}`"
        :aria-description="`${day.entries.length} 条排期，追番 ${day.tracked} 条`"
        :aria-pressed="selectedDay === day.key" :aria-current="today === day.key ? 'date' : undefined"
        :class="{ selected: selectedDay === day.key, today: today === day.key, tracked: day.tracked }" @click="selectDay(day.key)">
        <span>{{ day.name.replace('星期', '周') }}</span><strong>{{ day.day }}</strong>
      </button>
    </div>
    <div v-if="events.length" ref="calendarElement" class="weekly-grid" :data-layout="state.weeklyLayout.value">
      <section v-for="day in grouped" :key="day.key" class="day-column" :class="{ today: day.key === today, 'mobile-selected': day.key === selectedDay }" :data-day="day.key" :aria-label="day.name">
        <header class="day-heading">
          <div class="day-heading-date">
            <time :datetime="day.key"><span class="day-month">{{ Number(day.key.slice(5, 7)) }}月</span><strong>{{ day.key.slice(-2) }}</strong></time>
            <span class="day-weekday">{{ day.name.replace('星期', '周') }}</span>
          </div>
          <div class="day-heading-meta">
            <small v-if="day.key === today">今天</small>
            <span>{{ day.entries.length }} 条</span>
          </div>
        </header>
        <div class="day-entries" @scroll.passive="horizontalScrolled" @pointerdown.passive="cancelHorizontalRestore" @touchstart.passive="cancelHorizontalRestore"><AnimeCard v-for="event in day.entries" :key="`${event.animeId}-${event.at}`" :anime="items.get(event.animeId)!" :event="event" compact lightframe /><div v-if="!day.entries.length" class="day-empty"><span>—</span><p>{{ onlyFavorites ? '这天没有追番排期' : '这天没有排期' }}</p></div></div>
      </section>
    </div>
    <div v-else class="week-empty">
      <span class="week-empty-icon"><Icon name="calendar" :size="18" /></span>
      <p>{{ onlyFavorites ? '本周没有追番排期' : '本周没有排期' }}</p>
      <button v-if="onlyFavorites" class="button" type="button" @click="showAllEvents">查看全部排期</button>
    </div>
    <section v-if="pending.length" class="pending-section"><div class="section-heading"><h2>排期待定 <span>{{ pending.length }}</span></h2></div><div class="pending-links"><a v-for="anime in pending" :key="anime.id" :href="`#/anime/${anime.id}`">{{ anime.title }}<Icon name="chevron" :size="14" /></a></div></section>
    <TodayPosters v-if="todayPosters.length" :items="todayPosters" :date="days.find(day => day.key === today)?.short" />
  </section>
</template>
