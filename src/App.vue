<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue';
import { appKey, createAppState } from './state';
import SiteHeader from './components/SiteHeader.vue';
import AmbientBackdrop from './components/AmbientBackdrop.vue';
import Icon from './components/Icon.vue';
import WeeklyView from './views/WeeklyView.vue';
import SeasonView from './views/SeasonView.vue';
import SearchView from './views/SearchView.vue';
import FavoritesView from './views/FavoritesView.vue';
import DetailView from './views/DetailView.vue';
import WatchRecordDialog from './watchlist/WatchRecordDialog.vue';
import './styles.css';
import './collection.css';
import './scene-visual.css';
import './visual-refresh.css';
import './header-controls.css';
import './feedback.css';
import { isListRoute } from './browse';
import { provideCoverRenderer } from './lightframe/renderer';

const state = createAppState(); provide(appKey, state);
let noticeOrigin: HTMLElement | undefined;
const noticeHovered = ref(false), noticeFocused = ref(false), pageHidden = ref(document.hidden);
watch(state.notice, value => { const active = document.activeElement; if (value && active instanceof HTMLElement && !active.closest('.notice')) noticeOrigin = active; });
watch([state.notice, noticeHovered, noticeFocused, pageHidden], ([notice, hovered, focused, hidden], _previous, cleanup) => {
  if (!notice || hovered || focused || hidden) return;
  const timer = window.setTimeout(() => {
    if (state.notice.value === notice) state.notice.value = null;
  }, notice.kind === 'error' ? 8_000 : notice.action ? 5_000 : 3_500);
  cleanup(() => window.clearTimeout(timer));
}, { immediate: true });
function noticeVisibilityChanged() { pageHidden.value = document.hidden; }
document.addEventListener('visibilitychange', noticeVisibilityChanged);
onUnmounted(() => document.removeEventListener('visibilitychange', noticeVisibilityChanged));
function closeNotice() { state.notice.value = null; void nextTick(() => { if (noticeOrigin?.isConnected) noticeOrigin.focus({ preventScroll: true }); }); }
function runNoticeAction() {
  const action = state.notice.value?.action;
  closeNotice();
  action?.run();
}
function retireFeedback(element: Element) {
  noticeHovered.value = false; noticeFocused.value = false;
  element.setAttribute('inert', ''); element.setAttribute('aria-hidden', 'true');
}
const hash = ref(window.location.hash || '#/weekly');
const previousScrollRestoration = history.scrollRestoration;
history.scrollRestoration = 'manual';
let scrollFrame = 0, scrollTimer: ReturnType<typeof setTimeout> | undefined;
let pendingScroll: { route: string; top: number } | undefined;
function rememberPosition() { if (isListRoute(hash.value)) state.browse.scroll[hash.value] = window.scrollY; }
function savePendingScroll() {
  clearTimeout(scrollTimer);
  document.documentElement.removeAttribute('data-scrolling');
  if (pendingScroll && isListRoute(pendingScroll.route)) state.browse.scroll[pendingScroll.route] = pendingScroll.top;
  pendingScroll = undefined;
}
async function restorePosition(focusOrigin?: Element | null) {
  const target = hash.value;
  await nextTick();
  if (target !== hash.value) return;
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    if (target !== hash.value) return;
    const focusSearch = target === '#/search' && !state.browse.scroll[target] && matchMedia('(hover:hover) and (pointer:fine)').matches;
    // A late view response must not steal focus from the user's next interaction.
    if (focusOrigin !== undefined && (document.activeElement === focusOrigin || document.activeElement === document.body)) {
      document.getElementById(focusSearch ? 'catalog-search' : 'content')?.focus({ preventScroll: true });
    }
    window.scrollTo({ top: isListRoute(target) ? state.browse.scroll[target] ?? 0 : 0, behavior: 'instant' });
  });
}
function rememberNavigation(event: MouseEvent) {
  const anchor = (event.target as Element).closest?.('a[href^="#/"]');
  if (anchor && !event.ctrlKey && !event.metaKey && event.button === 0) rememberPosition();
}
function changeHash() {
  savePendingScroll();
  const next = window.location.hash || '#/weekly';
  state.watchEditor.value = null;
  const viewChanged = next.split('/')[1] !== hash.value.split('/')[1];
  if (next.startsWith('#/anime/') && isListRoute(hash.value)) state.browse.detailFrom = hash.value;
  if (next === '#/search' && isListRoute(hash.value) && hash.value !== next) state.browse.searchFrom = hash.value;
  if (next.startsWith('#/season') && isListRoute(next)) state.browse.lastSeason = next;
  const fromRail = document.activeElement?.matches('.season-rail a:focus-visible') && document.activeElement.getAttribute('href') === next;
  hash.value = next;
  // Each quarter remounts the catalog. Keep keyboard navigation on the chosen month.
  if (fromRail) void nextTick(() => {
    if (hash.value === next && document.activeElement === document.body)
      document.querySelector<HTMLElement>('.season-rail [aria-current="page"]')?.focus({ preventScroll: true });
  });
  const focusOrigin = viewChanged ? document.activeElement : undefined;
  void state.loadPage(next).then(() => { if (hash.value === next) void restorePosition(focusOrigin); });
}
function hideLeavingPage(element: Element) { element.setAttribute('hidden', ''); element.setAttribute('inert', ''); element.setAttribute('aria-hidden', 'true'); }
function showEnteringPage(element: Element) { element.removeAttribute('hidden'); element.removeAttribute('inert'); element.removeAttribute('aria-hidden'); }
function skipToContent() { const content = document.getElementById('content'); content?.focus({ preventScroll: true }); content?.scrollIntoView({ block: 'start', behavior: 'instant' }); }
function trackScroll() {
  if (!pendingScroll) document.documentElement.toggleAttribute('data-scrolling', true);
  pendingScroll = { route: hash.value, top: window.scrollY };
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(savePendingScroll, 120);
}
let fieldVisibilityFrame = 0;
const visualViewport = window.visualViewport;
function keepFocusedFieldVisible() {
  cancelAnimationFrame(fieldVisibilityFrame); fieldVisibilityFrame = 0;
  const field = document.activeElement;
  if (document.hidden || !(field instanceof HTMLElement) || !field.matches('input[type="search"],input[type="text"],input:not([type]),textarea')) return;
  fieldVisibilityFrame = requestAnimationFrame(() => {
    fieldVisibilityFrame = 0;
    if (document.hidden || !field.isConnected || document.activeElement !== field) return;
    const box = field.getBoundingClientRect(), viewTop = visualViewport?.offsetTop ?? 0;
    const viewBottom = viewTop + (visualViewport?.height ?? window.innerHeight);
    if (!box.height || box.bottom <= viewTop || box.top >= viewBottom) return;
    const header = document.querySelector('.site-header')?.getBoundingClientRect();
    const navigation = document.querySelector<HTMLElement>('.main-nav');
    const nav = navigation && getComputedStyle(navigation).position === 'fixed' ? navigation.getBoundingClientRect() : undefined;
    const top = Math.max(viewTop, header?.bottom ?? viewTop) + 8;
    const bottom = Math.min(viewBottom, nav && nav.bottom > viewTop && nav.top < viewBottom ? nav.top : viewBottom) - 8;
    if (bottom - top < box.height) return;
    const delta = box.bottom > bottom ? box.bottom - bottom : box.top < top ? box.top - top : 0;
    if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' });
  });
}
window.addEventListener('resize', keepFocusedFieldVisible, { passive: true });
visualViewport?.addEventListener('resize', keepFocusedFieldVisible, { passive: true });
onUnmounted(() => { cancelAnimationFrame(fieldVisibilityFrame); window.removeEventListener('resize', keepFocusedFieldVisible); visualViewport?.removeEventListener('resize', keepFocusedFieldVisible); });
window.addEventListener('scroll', trackScroll, { passive: true }); window.addEventListener('pagehide', rememberPosition);
onUnmounted(() => { savePendingScroll(); cancelAnimationFrame(scrollFrame); history.scrollRestoration = previousScrollRestoration; window.removeEventListener('scroll', trackScroll); window.removeEventListener('pagehide', rememberPosition); });
window.addEventListener('hashchange', changeHash); onUnmounted(() => window.removeEventListener('hashchange', changeHash));
onMounted(async () => { if (hash.value.startsWith('#/season') && isListRoute(hash.value)) state.browse.lastSeason = hash.value; await state.initialize(); void restorePosition(); });
const route = computed(() => hash.value.replace(/^#/, ''));
const page = computed(() => route.value.startsWith('/anime/') ? 'detail' : route.value.startsWith('/season') ? 'season' : route.value === '/search' ? 'search' : route.value === '/favorites' ? 'favorites' : route.value === '/weekly' || route.value === '/' ? 'weekly' : 'not-found');
provideCoverRenderer(page);
const animeId = computed(() => { try { return decodeURIComponent(route.value.slice('/anime/'.length)); } catch { return ''; } });
const selectedSeason = computed(() => { const match = route.value.match(/^\/season\/(\d{4})\/([1-4])$/); return match ? `${match[1]}-${match[2]}` : undefined; });
const sourceErrors = computed(() => state.status.value ? Object.entries(state.status.value.sources).filter(([, source]) => source.error).map(([name, source]) => `${name === 'catalog' ? '番剧目录' : '放送列表'}：${source.error}`) : []);
const expired = computed(() => state.status.value ? Object.values(state.status.value.sources).some(source => source.fetchedAt && Date.parse(state.now.value) - Date.parse(source.fetchedAt) > 24 * 3_600_000) : false);
function fetchedLabel(value: string | null | undefined) { return value ? new Intl.DateTimeFormat('zh-CN', { timeZone: state.timezone.value, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value)) : '未更新'; }
</script>
<template>
  <a href="#content" class="skip-link" @click.prevent="skipToContent">跳到正文</a>
  <div class="app-shell" @click.capture="rememberNavigation">
    <AmbientBackdrop />
    <SiteHeader :page="page" />
    <WatchRecordDialog v-if="state.watchEditor.value" :key="state.watchEditor.value.id" v-bind="state.watchEditor.value" @close="state.watchEditor.value = null" />
    <div class="workspace">
      <main id="content" class="main-content" tabindex="-1">
        <Transition name="feedback" :duration="{ enter: 180, leave: 120 }" @before-leave="retireFeedback" @before-enter="showEnteringPage">
          <div v-if="state.notice.value" class="notice" :class="state.notice.value.kind" :role="state.notice.value.kind === 'error' ? 'alert' : 'status'"
            @pointerenter="noticeHovered = $event.pointerType === 'mouse'" @pointerleave="noticeHovered = false"
            @focusin="noticeFocused = true" @focusout="noticeFocused = false">
            <Icon name="info" :size="19" /><span>{{ state.notice.value.text }}</span>
            <button v-if="state.notice.value.action" type="button" class="notice-action" @click="runNoticeAction">{{ state.notice.value.action.label }}</button>
            <button aria-label="关闭提示" @click="closeNotice"><Icon name="close" :size="16" /></button>
          </div>
        </Transition>
        <div v-if="sourceErrors.length" class="source-error"><strong>部分数据更新失败，先显示上次的结果。</strong><span v-for="message in sourceErrors" :key="message">{{ message }}</span><button class="text-button" :disabled="state.status.value?.refreshing" @click="state.refresh">重试</button></div>
        <p v-if="expired" class="stale-note">数据已超过 24 小时未更新，建议刷新一下。</p>
        <Transition name="page" :duration="{ enter: 200, leave: 0 }" @before-leave="hideLeavingPage" @before-enter="showEnteringPage"><div :key="page" class="page-view">
        <FavoritesView v-if="page === 'favorites'" />
        <SeasonView v-else-if="page === 'season'" :key="selectedSeason ?? state.currentSeason.value" :season="selectedSeason" />
        <SearchView v-else-if="page === 'search'" />
        <DetailView v-else-if="page === 'detail'" :id="animeId" />
        <WeeklyView v-else-if="page === 'weekly' && state.catalog.value" />
        <div v-else-if="page === 'not-found'" class="empty-state"><h1>页面不存在</h1><a class="button" href="#/weekly">返回本周番表</a></div>
        <div v-else class="empty-state initial-state"><Icon :name="state.status.value?.refreshing || state.loading.value ? 'refresh' : 'calendar'" :size="42" :class="{ spinning: state.status.value?.refreshing }" /><h1>{{ state.status.value?.refreshing || state.loading.value ? '正在准备番表' : '暂时没有数据' }}</h1><p>{{ state.status.value?.refreshing ? '第一次打开需要联网加载番剧数据，完成后会自动显示。之后再打开会优先使用本地缓存。' : '请检查网络连接后重试。' }}</p><button class="button primary" :disabled="state.status.value?.refreshing" @click="state.status.value ? state.refresh() : state.initialize()">{{ state.status.value?.refreshing ? '加载中…' : '重试' }}</button></div>
        </div></Transition>
        <footer class="app-footer"><div class="footer-overview"><div class="footer-brand"><Icon name="calendar" :size="18" /><span>番时记</span></div><div class="footer-attribution">数据：<a href="https://bgm.tv" target="_blank" rel="noopener noreferrer">Bangumi</a><span> / </span><a href="https://github.com/bangumi-data/bangumi-data" target="_blank" rel="noopener noreferrer">bangumi-data</a><span> · </span><a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a><span>（有修改）</span></div><details class="data-source"><summary>数据与来源</summary><div class="data-source-body"><dl><div><dt>番剧目录</dt><dd>{{ fetchedLabel(state.status.value?.sources.catalog.fetchedAt) }}</dd></div><div><dt>放送列表</dt><dd>{{ fetchedLabel(state.status.value?.sources.calendar.fetchedAt) }}</dd></div></dl><p>时间按网络配信整理并按周推算，仅供参考，到点不一定已上线。能否观看与地区限制以各平台为准。</p><p>目录经过筛选和人工校对，较早的作品可能收录不全。</p><ul v-if="state.status.value?.warnings.length"><li v-for="warning in state.status.value.warnings" :key="warning">{{ warning }}</li></ul></div></details></div></footer>
      </main>
    </div>
  </div>
</template>
