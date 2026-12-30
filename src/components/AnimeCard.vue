<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { AiringEvent, Anime, AnimeRating } from '../../shared/types';
import { formatLabel, isRelease } from '../../shared/work-format';
import { dateKey, formatClock, premiereDate } from '../../shared/schedule';
import type { RatingSummary } from '../../shared/scores';
import { resolveAdaptation } from '../../shared/adaptation';
import { useAppState } from '../state';
import { resolveRatingSummary } from '../rating-display';
import Poster from './Poster.vue';
import Icon from './Icon.vue';
import RatingBadge from './RatingBadge.vue';
import { animateSaved, usePointerLight } from '../motion';
const props = defineProps<{ anime: Anime; ratingOverride?: AnimeRating | null; summaryOverride?: RatingSummary | null; event?: AiringEvent; compact?: boolean; showNextAiring?: boolean; nextEvent?: AiringEvent; lightframe?: boolean; showcase?: boolean }>();
const state = useAppState(), element = ref<HTMLElement>(), glow = ref<HTMLElement>(), posterFrame = ref<HTMLElement>();
const saveButton = ref<HTMLElement>();
const framed = computed(() => !!(props.lightframe || props.showcase || !props.compact));
const tiltTarget = computed(() => !props.compact && !props.showNextAiring ? posterFrame.value : undefined);
const pointer = usePointerLight(element, () => framed.value, { light: glow, tilt: tiltTarget });
let feedback: Animation | undefined;
watch(() => state.appearance.reducedMotion.value, reduced => { if (reduced) feedback?.cancel(); });
async function toggleSaved() {
  const previous = saved.value;
  await state.toggleFavorite(props.anime.id);
  if (previous !== saved.value && framed.value) { feedback?.cancel(); feedback = animateSaved(saveButton.value, state.appearance.reducedMotion.value); }
}
async function copyTitle() {
  try {
    await navigator.clipboard.writeText(props.anime.title);
    state.notify('已复制片名');
  } catch {
    state.notify('复制失败，可到详情页手动复制', 'error');
  }
}
const detail = computed(() => state.details.get(props.anime.id));
const rating = computed(() => props.ratingOverride === undefined ? detail.value?.rating : props.ratingOverride);
const ratingSummary = computed(() => {
  if (props.summaryOverride === undefined && props.ratingOverride === undefined) {
    const badge = state.seasonBadges.get(props.anime.id);
    if (badge) return badge;
  }
  return resolveRatingSummary(props.summaryOverride, props.ratingOverride === undefined ? state.ratingSummaries.get(props.anime.id) : undefined, rating.value, props.anime.sourceUrl, detail.value?.detailFetchedAt);
});
const adaptation = computed(() => resolveAdaptation(props.anime.adaptation, detail.value));
const saved = computed(() => state.favorites.value.includes(props.anime.id));
const eventNote = computed(() => {
  if (!props.event) return '';
  return props.event.note || (props.event.status === 'cancelled' ? '本次休播' : '');
});
const nextLabel = computed(() => {
  if (!props.nextEvent) return '14 天内没有排期';
  const key = dateKey(props.nextEvent.at, state.timezone.value), today = dateKey(state.now.value, state.timezone.value);
  const day = key === today ? '今天' : `${Number(key.slice(5, 7))}月${Number(key.slice(8))}日`;
  return `${day} ${formatClock(props.nextEvent.at, state.timezone.value)}`;
});
const nextWeekday = computed(() => props.nextEvent ? new Intl.DateTimeFormat('zh-CN', { timeZone: state.timezone.value, weekday: 'long' }).format(new Date(props.nextEvent.at)).replace('星期', '周') : '');
const beginDate = computed(() => premiereDate(props.anime, state.timezone.value, state.catalog.value?.overrides.events) || '日期待定');
const visible = ref(false), posterRevealed = ref(false);
const needsDetail = computed(() => !props.anime.bangumiId || props.anime.adaptation === undefined);
watch([visible, () => props.anime.id, () => props.summaryOverride !== undefined, needsDetail], ([shown, id, ranked, withDetail], _, cleanup) => {
  if (!shown) return;
  posterRevealed.value = true;
  if (!ranked) cleanup(state.observeCard(id, withDetail));
  else if (withDetail) void state.loadDetail(id, false, false);
});
let observer: IntersectionObserver | undefined;
onMounted(() => {
  observer = new IntersectionObserver(entries => { visible.value = entries.at(-1)?.isIntersecting === true; }, { rootMargin: '180px' });
  if (element.value) observer.observe(element.value);
});
onUnmounted(() => { observer?.disconnect(); feedback?.cancel(); });
</script>
<template>
  <article ref="element" class="anime-card" :data-anime-id="anime.id" :class="{ compact, cancelled: event?.status === 'cancelled', 'lightframe-schedule': lightframe, 'lightframe-poster': !compact && !showNextAiring, 'lightframe-collection': showNextAiring }" @pointermove="pointer.move" @pointerleave="pointer.reset">
    <span v-if="framed" ref="glow" class="card-edge-glow" aria-hidden="true" />
    <div v-if="event" class="event-time"><time :datetime="event.at">{{ formatClock(event.at, state.timezone.value) }}</time><RatingBadge v-if="compact && (ratingSummary?.score != null || ratingSummary?.insufficient)" class="card-rating compact-rating" :summary="ratingSummary" /><span v-if="event.status === 'cancelled' || event.basis !== 'estimated'" class="basis" :class="{ official: event.basis === 'official', hiatus: event.status === 'cancelled' }">{{ event.status === 'cancelled' ? '休播' : event.basis === 'official' ? '官方公告' : '单次放送' }}</span></div>
    <a :href="`#/anime/${anime.id}`" :aria-label="`查看${anime.title}${showcase ? '海报' : ''}详情`" :title="anime.originalTitle === anime.title ? anime.title : `${anime.title} / ${anime.originalTitle}`" class="anime-link" />
    <button ref="saveButton" class="save-card" :class="{ saved }" :aria-label="`${saved ? '取消追番' : '追番'}${anime.title}`" :aria-pressed="saved" @click="toggleSaved"><Icon name="bookmark" :size="17" /></button>
    <div class="anime-card-body">
      <div ref="posterFrame" class="poster-frame">
        <Poster v-if="posterRevealed" :id="anime.id" :active="visible" :revision="detail?.detailFetchedAt" :size="compact ? 'thumb' : 'card'" :image="detail?.image" :title="anime.title" :theme="state.appearance.theme.value" />
        <span v-else class="poster" aria-hidden="true" />
        <RatingBadge v-if="!compact && (ratingSummary?.score != null || ratingSummary?.insufficient)" class="card-rating" :summary="ratingSummary" />
      </div>
      <div class="card-copy">
        <div class="card-title-row">
          <h3 :title="anime.title">{{ anime.title }}</h3>
          <button v-if="!showNextAiring" class="copy-title-button" type="button" :aria-label="`复制${anime.title}片名`" title="复制片名" @click="copyTitle"><Icon name="copy" :size="14" /></button>
        </div>
        <p v-if="!compact && anime.originalTitle !== anime.title" class="original-title" :title="anime.originalTitle">{{ anime.originalTitle }}</p>
        <div class="card-tags"><span class="card-type">{{ formatLabel(anime) }}</span><span v-if="adaptation" class="card-adaptation">{{ adaptation }}</span><span v-if="event && !isRelease(anime) && anime.season !== state.currentSeason.value" class="continuing">续播</span><span v-if="!event && !showNextAiring" class="card-begin">{{ beginDate.replaceAll('-', '.') }}</span></div>
      </div>
      <div v-if="showNextAiring" class="next-airing" :class="{ pending: !nextEvent }"><span><Icon name="clock" :size="13" />下次放送</span><p v-if="nextEvent"><span class="next-date">{{ nextLabel.split(' ')[0] }}</span>{{ ' ' }}<time :datetime="nextEvent.at">{{ formatClock(nextEvent.at, state.timezone.value) }}</time></p><p v-else>{{ nextLabel }}</p><small v-if="nextEvent" class="next-weekday">{{ nextWeekday }}<span v-if="nextEvent.basis !== 'estimated'"> · {{ nextEvent.basis === 'official' ? '官方公告' : '单次放送' }}</span></small></div>
    </div>
    <div v-if="eventNote" class="event-footnote">{{ eventNote }}</div>
  </article>
</template>

<style scoped>
.anime-card{isolation:isolate}
.anime-card>.anime-link{position:absolute;inset:0;z-index:1;border-radius:inherit}
.anime-card>.anime-link:focus-visible{outline-offset:-3px}
.anime-card>.save-card{z-index:3}
.card-title-row{display:flex;align-items:flex-start;min-width:0;gap:3px}
.card-title-row h3{min-width:0;overflow-wrap:anywhere}
.copy-title-button{position:relative;z-index:2;display:grid;place-items:center;flex:0 0 24px;width:24px;height:24px;margin-top:-1px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted)}
.copy-title-button:active,.copy-title-button:focus-visible{background:var(--soft);color:var(--accent)}
.copy-title-button:focus-visible{outline:2px solid var(--accent);outline-offset:0}
@media(hover:hover) and (pointer:fine){
  .copy-title-button{opacity:.26;transition:opacity .16s,background-color .16s,color .16s}
  .anime-card:hover .copy-title-button,.anime-card:focus-within .copy-title-button,.copy-title-button:hover,.copy-title-button:focus-visible{opacity:1}
  .copy-title-button:hover{background:var(--soft);color:var(--accent)}
}
@media(pointer:coarse){
  .copy-title-button{flex-basis:30px;width:30px;height:26px}
  .copy-title-button:after{content:'';position:absolute;inset:-9px -11px -9px -3px;border-radius:inherit}
}
.card-edge-glow{display:none;contain:strict;position:absolute;inset:0;pointer-events:none;border:1px solid transparent;border-radius:inherit;overflow:hidden;z-index:3;opacity:0;transition:opacity .18s,display .18s allow-discrete;mask:linear-gradient(#fff 0 0) padding-box,linear-gradient(#fff 0 0);mask-composite:exclude}
.card-edge-glow:before{content:'';position:absolute;left:0;top:0;width:220px;height:220px;background:radial-gradient(circle,var(--frame-blue),var(--frame-violet) 25%,var(--frame-rose) 42%,transparent 65%);transform:translate(calc(var(--pointer-x,0px) - 110px),calc(var(--pointer-y,0px) - 110px))}
[data-pointer='active']>.card-edge-glow{display:block;opacity:1}
@starting-style{[data-pointer='active']>.card-edge-glow{opacity:0}}
.anime-card .card-tags{align-items:center;min-width:0;gap:4px 6px;line-height:16px}
.anime-card .card-tags>:is(.card-type,.card-adaptation,.continuing){display:inline-flex;align-items:center;flex:0 0 auto;height:20px;padding:2px 5px;border-radius:4px;background:var(--soft);color:var(--muted);font-size:inherit;font-weight:500;line-height:16px;white-space:nowrap}
.anime-card .card-tags>.card-begin{display:inline-flex;align-items:center;height:20px;padding:2px 0;color:var(--muted);font-size:inherit;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap}
.anime-card.lightframe-poster{padding:var(--poster-inset,8px) var(--poster-inset,8px) 0;border-radius:20px;border:1px solid var(--line);background:linear-gradient(150deg,var(--surface),color-mix(in srgb,var(--surface) 92%,var(--accent)));box-shadow:0 10px 24px -15px color-mix(in srgb,var(--accent) 30%,transparent),inset 0 1px 0 var(--surface-glint);overflow:hidden;transition:transform .18s cubic-bezier(.22,1,.36,1),border-color .18s,box-shadow .18s}
.lightframe-poster .anime-card-body{display:flex;flex-direction:column;height:100%}
.lightframe-poster .poster-frame{border-radius:12px;overflow:hidden;position:relative;aspect-ratio:5/7;transform:perspective(900px) rotateX(var(--tilt-x,0deg)) rotateY(var(--tilt-y,0deg));transition:transform .22s cubic-bezier(.22,1,.36,1)}
.lightframe-poster[data-pointer='active'] .poster-frame{transition:none}
.lightframe-poster .poster{width:100%;height:100%;object-fit:cover;border-radius:0;transition:transform .36s cubic-bezier(.22,1,.36,1),opacity .2s}
.lightframe-poster .poster-frame:after{content:'';position:absolute;inset:0;border-radius:inherit;background:linear-gradient(125deg,rgba(255,255,255,.14),transparent 35%,transparent 74%,rgba(255,255,255,.08));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ink) 9%,transparent);pointer-events:none}
.lightframe-poster .card-copy{padding:var(--poster-copy-padding,16px 9px 14px);display:flex;flex-direction:column;flex:1;position:relative}
.lightframe-poster .card-copy h3{font-size:var(--poster-title-size,16px);line-height:1.55;font-weight:650;min-height:3.1em;margin:0}
.lightframe-poster .original-title{font-size:12px;margin:7px 0 14px;line-height:1.6}
.lightframe-poster .card-tags{padding:10px 0 0;margin-top:auto;background:none;border-top:1px solid color-mix(in srgb,var(--line) 55%,transparent);border-radius:0;gap:4px 6px;font-size:12px;align-items:center}
@media(min-width:768px){.lightframe-poster .card-tags>.card-begin{margin-left:auto;font-size:11px;letter-spacing:.02em}}
.lightframe-poster .save-card{right:calc(var(--poster-inset,8px) + 8px);top:calc(var(--poster-inset,8px) + 8px);width:36px;height:36px;border-radius:10px;background:color-mix(in srgb,var(--surface) 80%,transparent);backdrop-filter:blur(10px) saturate(1.35);border:1px solid color-mix(in srgb,var(--overlay-line) 90%,var(--line));color:var(--ink);box-shadow:0 4px 12px rgba(16,28,56,.13),inset 0 1px 0 var(--surface-glint)}
.lightframe-poster .save-card.saved{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);backdrop-filter:none;box-shadow:0 4px 12px color-mix(in srgb,var(--accent) 32%,transparent)}
.lightframe-poster .card-rating{left:8px;top:8px;background:color-mix(in srgb,var(--surface) 80%,transparent);backdrop-filter:blur(10px) saturate(1.35);padding:5px 7px;border:1px solid color-mix(in srgb,var(--overlay-line) 90%,var(--line));font-size:12px;border-radius:8px;box-shadow:0 4px 12px rgba(16,28,56,.11),inset 0 1px 0 var(--surface-glint)}
.anime-card.lightframe-schedule {
  --save-size: 28px;
  position: relative;
  min-width: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  padding: var(--schedule-padding,12px);
  border: 1px solid color-mix(in srgb,var(--line) 92%,var(--surface));
  border-radius: 14px;
  background: linear-gradient(150deg,var(--surface) 55%,color-mix(in srgb,var(--surface) 96%,var(--frame-blue)));
  box-shadow: 0 2px 4px -3px rgb(21 32 61 / .11), 1px 8px 18px -15px rgb(23 39 75 / .22), inset 0 1px 0 var(--surface-glint);
  transition: transform .16s cubic-bezier(.22,1,.36,1), border-color .16s, box-shadow .16s;
}
.lightframe-schedule .event-time {
  display: grid;
  grid-template-columns: 3px minmax(0,1fr) auto;
  grid-template-rows: var(--save-size);
  align-items: center;
  column-gap: 5px;
  padding-right: calc(var(--save-size) + 7px);
  margin-bottom: var(--schedule-time-gap,10px);
}
.lightframe-schedule .event-time time {
  grid-column: 2;
  grid-row: 1;
  min-width: 0;
  margin: 0;
  font-size: var(--schedule-clock-size,20px);
  line-height: 1.2;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  letter-spacing: -.035em;
  color: var(--accent);
  white-space: nowrap;
}
.lightframe-schedule .event-time::before {
  content: '';
  grid-area: 1 / 1;
  width: 3px;
  height: 14px;
  border-radius: 2px;
  background: linear-gradient(var(--frame-blue), var(--frame-violet) 52%, var(--frame-rose));
}
.lightframe-schedule .event-time .compact-rating {
  grid-area: 1 / 3;
  justify-self: end;
  gap: 3px;
  font-size: 12px;
  line-height: 1.35;
  color: var(--rating);
}
.lightframe-schedule .anime-card-body { display: flex; flex: 1; gap: 9px; align-items: stretch; }
.lightframe-schedule .poster-frame {
  align-self: start;
  position: relative;
  flex: 0 0 var(--schedule-poster-size, 48px);
  width: var(--schedule-poster-size, 48px);
  border-radius: 7px;
  overflow: hidden;
  background: var(--soft);
  box-shadow: 0 1px 3px rgb(11 21 50 / .12), 1px 6px 12px -6px rgb(11 21 50 / .28);
}
.lightframe-schedule .poster-frame::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  box-shadow: inset 0 0 0 1px rgb(24 38 68 / .07), inset 1px 2px 1px -1px rgb(255 255 255 / .36);
}
.lightframe-schedule .poster { width: 100%; min-width: 0; aspect-ratio: 5 / 7; border-radius: 0; }
.lightframe-schedule .card-copy { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.lightframe-schedule .card-copy h3 { font-size: 13px; font-weight: 600; line-height: 1.52; margin: 0; -webkit-line-clamp: 3; text-wrap: pretty; }
.lightframe-schedule .card-tags { margin-top: auto; padding-top: 5px; gap: 4px 6px; font-size: 11px; }
.lightframe-schedule .card-tags > .card-type { color: var(--accent); font-weight: 600; }
.lightframe-schedule .card-tags > .card-adaptation { padding-inline: 0; background: none; }
.lightframe-schedule .card-tags > .continuing { padding-inline: 0; color: var(--muted); background: none; }
@media (hover: hover) and (pointer: fine) {
  .lightframe-schedule .copy-title-button { opacity: .6; }
  .lightframe-schedule .save-card:not(.saved):hover { color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, var(--surface)); }
}
.lightframe-schedule .basis {
  grid-column: 2 / -1;
  grid-row: 2;
  margin-top: 3px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted);
}
.lightframe-schedule .basis.official { color: var(--accent); }
.lightframe-schedule .basis.hiatus { color: var(--error); }
.lightframe-schedule .save-card {
  position: absolute;
  inset: var(--schedule-padding,12px) var(--schedule-padding,12px) auto auto;
  display: grid;
  place-items: center;
  width: var(--save-size);
  height: var(--save-size);
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: var(--soft);
  color: var(--muted);
}
.lightframe-schedule .save-card svg { width: 16px; height: 16px; }
.lightframe-schedule .save-card.saved { background: var(--accent); color: var(--accent-ink); box-shadow: 0 3px 8px color-mix(in srgb,var(--accent) 20%,transparent); }
.lightframe-schedule .save-card.saved svg { fill: currentColor; }
.lightframe-schedule .event-footnote { font-size: 11px; line-height: 1.65; margin-top: 8px; padding: 0; color: var(--muted); overflow-wrap: anywhere; }
.lightframe-schedule:has(:focus-visible) { border-color: var(--accent); }
@media (min-width: 1200px) and (max-width: 1320px) {
  .anime-card.lightframe-schedule { --save-size: 26px; }
  .lightframe-schedule .event-time { column-gap: 4px; padding-right: calc(var(--save-size) + 5px); }
  .lightframe-schedule .event-time .compact-rating { font-size: 11px; gap: 2px; }
  .lightframe-schedule .anime-card-body { gap: 7px; }
  .lightframe-schedule .card-tags { font-size: 10px; gap: 3px; }
}
.anime-card.lightframe-collection{position:relative;min-width:0;overflow:hidden;border:1px solid var(--line);border-radius:19px;background:linear-gradient(140deg,var(--surface),color-mix(in srgb,var(--surface) 94%,var(--accent)));box-shadow:0 12px 28px -20px color-mix(in srgb,var(--accent) 32%,transparent),inset 0 1px 0 var(--surface-glint);transition:transform .18s,border-color .18s,box-shadow .18s}
.lightframe-collection .anime-card-body{display:grid;grid-template-columns:96px minmax(0,1fr);gap:0 18px;align-items:center;padding:16px}
.lightframe-collection .poster-frame{grid-column:1;grid-row:1 / span 2;position:relative;aspect-ratio:5/7;padding:4px;border:1px solid var(--line);border-radius:11px;background:var(--surface);box-shadow:0 5px 10px rgba(22,47,91,.09);overflow:hidden;align-self:center}
.lightframe-collection .poster{width:100%;height:100%;border-radius:6px;object-fit:cover}
.lightframe-collection .card-copy{min-width:0;padding:0 38px 0 0}.lightframe-collection .card-copy h3{font-size:17px;line-height:1.5;font-weight:650;margin:0;-webkit-line-clamp:2}
.lightframe-collection .original-title{font-size:12px;line-height:1.6;margin-top:7px}.lightframe-collection .card-tags{font-size:11px;margin-top:7px}
.lightframe-collection .card-rating{position:absolute;left:7px;top:7px;display:flex;align-items:center;gap:3px;padding:3px 5px;border-radius:6px;font-size:11px;font-weight:650;color:var(--rating);background:var(--glass)}
.lightframe-collection .save-card{position:absolute;right:15px;top:15px;display:grid;place-items:center;width:32px;height:32px;border:1px solid var(--accent);border-radius:10px;background:var(--accent);color:var(--accent-ink)}.lightframe-collection .save-card.saved svg{fill:currentColor}
.lightframe-collection .next-airing{grid-column:2;min-width:0;margin:12px 0 0;padding:10px 0 0;border-top:1px solid var(--line)}
.lightframe-collection .next-airing>span{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--muted)}
.lightframe-collection .next-airing p{display:flex;align-items:baseline;flex-wrap:wrap;gap:0 10px;margin:3px 0 0;line-height:1.5;font-size:13px;color:var(--ink);font-variant-numeric:tabular-nums}
.lightframe-collection .next-airing time{font-size:23px;font-weight:650;letter-spacing:-.6px;color:var(--accent)}
.lightframe-collection .next-weekday{display:block;font-size:11px;color:var(--muted);margin-top:3px}.lightframe-collection .next-airing.pending p{font-size:13px;color:var(--muted)}
.collection-grid[data-size='featured'] .lightframe-collection .anime-card-body{grid-template-columns:148px minmax(0,1fr) minmax(210px,.38fr);gap:24px;padding:18px}
.collection-grid[data-size='featured'] .lightframe-collection .card-copy{padding:0}
.collection-grid[data-size='featured'] .lightframe-collection .poster-frame{grid-row:1}
.lightframe-collection .anime-link{scroll-margin-block:12px}
.collection-grid[data-size='featured'] .lightframe-collection .card-copy h3{font-size:24px;line-height:1.45}
.collection-grid[data-size='featured'] .lightframe-collection .original-title{font-size:13px;margin-top:12px}
.collection-grid[data-size='featured'] .lightframe-collection .next-airing{grid-column:3;grid-row:1;margin:0;padding:18px 20px 18px 28px;border-top:0;border-left:1px solid var(--line)}
.collection-grid[data-size='featured'] .lightframe-collection .next-airing p{display:block;margin-top:9px}.collection-grid[data-size='featured'] .next-date{display:block;font-size:14px}.collection-grid[data-size='featured'] .lightframe-collection .next-airing time{display:block;font-size:36px;line-height:1.4}
.collection-grid[data-size='featured'] .lightframe-collection .save-card{top:18px;right:18px;width:36px;height:36px}
.lightframe-collection:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--soft)}
@media(hover:hover) and (pointer:fine){.anime-card.lightframe-collection:hover{transform:translateY(-3px);border-color:var(--accent);box-shadow:0 0 16px color-mix(in srgb,var(--accent) 13%,transparent),0 12px 24px -18px var(--accent)}}
@media(max-width:1099px){.collection-grid[data-size='featured'] .lightframe-collection .poster-frame{grid-row:1 / span 2}.collection-grid[data-size='featured'] .lightframe-collection .anime-card-body{grid-template-columns:124px minmax(0,1fr);gap:0 18px;padding:16px}.collection-grid[data-size='featured'] .lightframe-collection .card-copy{padding-right:38px}.collection-grid[data-size='featured'] .lightframe-collection .card-copy h3{font-size:20px}.collection-grid[data-size='featured'] .lightframe-collection .next-airing{grid-column:2;grid-row:2;border-left:0;border-top:1px solid var(--line);padding:10px 0 0;margin-top:12px}.collection-grid[data-size='featured'] .lightframe-collection .next-airing p{display:flex;margin-top:3px}.collection-grid[data-size='featured'] .lightframe-collection .next-airing time{font-size:26px}.collection-grid[data-size='featured'] .next-date{display:inline;font-size:13px}}
.anime-card.lightframe-poster:active{transform:scale(.985)}
@media(hover:hover) and (pointer:fine){
  .lightframe-schedule:has(>.anime-link:hover) h3{color:var(--accent)}
  .lightframe-schedule:has(>.anime-link:hover) .poster{filter:brightness(1.04)}
  .anime-card.lightframe-poster:hover{transform:translateY(-4px);border-color:color-mix(in srgb,var(--accent) 54%,var(--line));box-shadow:0 3px 6px -4px rgb(17 31 70 / 14%),2px 17px 26px -15px rgb(18 31 68 / 31%),inset 0 1px 0 var(--surface-glint)}
  .lightframe-poster:hover .poster{transform:scale(1.025)}
  .lightframe-poster:hover h3{color:var(--accent)}
  .lightframe-schedule:hover{border-color:color-mix(in srgb,var(--accent) 54%,var(--line));transform:translateY(-2px)}
}
@media(max-width:767px),(pointer:coarse){
  .lightframe-poster .save-card:after,.lightframe-collection .save-card:after{content:'';position:absolute;inset:-8px;border-radius:inherit}
  .lightframe-schedule .save-card:after{content:'';position:absolute;inset:-9px;border-radius:inherit}
}
@media(max-width:767px){
  .anime-card.lightframe-poster{--poster-inset:6px;padding:6px 6px 0;border-radius:15px}.lightframe-poster .poster-frame{border-radius:9px}.lightframe-poster .card-copy{padding:12px 5px}.lightframe-poster .card-copy h3{font-size:14px}.lightframe-poster .original-title{font-size:11px;margin:6px 0 10px}.lightframe-poster .card-tags{font-size:11px;gap:6px}.lightframe-poster .save-card{width:32px;height:32px}.lightframe-poster .card-rating{font-size:11px;padding:3px 5px}
  .anime-card.lightframe-schedule { --schedule-poster-size: 50px; --schedule-clock-size: 20px; --save-size: 30px; }
  .lightframe-schedule .card-copy h3 { font-size: 15px; }
  .lightframe-schedule .card-tags { gap: 5px 7px; }
}
@media(max-width:767px){
  .anime-card.lightframe-collection{border-radius:15px}
  .lightframe-collection .anime-card-body,.collection-grid[data-size='featured'] .lightframe-collection .anime-card-body{grid-template-columns:88px minmax(0,1fr);gap:0 13px;padding:12px}
  .lightframe-collection .card-copy,.collection-grid[data-size='featured'] .lightframe-collection .card-copy{padding-right:31px}
  .lightframe-collection .card-copy h3,.collection-grid[data-size='featured'] .lightframe-collection .card-copy h3{font-size:16px;line-height:1.5}
  .lightframe-collection .original-title,.collection-grid[data-size='featured'] .lightframe-collection .original-title{font-size:11px;margin-top:5px}
  .lightframe-collection .card-tags{margin-top:5px;font-size:10px}
  .lightframe-collection .next-airing,.collection-grid[data-size='featured'] .lightframe-collection .next-airing{margin-top:9px;padding-top:8px}
  .lightframe-collection .next-airing time,.collection-grid[data-size='featured'] .lightframe-collection .next-airing time{font-size:21px}
  .lightframe-collection .next-airing p{font-size:12px;gap:0 7px}
  .lightframe-collection .next-weekday{font-size:10px;margin-top:2px}
  .lightframe-collection .save-card,.collection-grid[data-size='featured'] .lightframe-collection .save-card{top:11px;right:10px;width:28px;height:28px;border-radius:8px}.lightframe-collection .save-card svg{width:15px;height:15px}
}
@media(prefers-reduced-motion:reduce){.lightframe-collection{transition:none!important;transform:none!important}
.lightframe-poster,.lightframe-schedule,.lightframe-poster *,.card-edge-glow{transition:none!important;animation:none!important}.lightframe-poster .poster-frame,.lightframe-poster:hover .poster,.anime-card.lightframe-poster:hover,.anime-card.lightframe-poster:active{transform:none!important}.card-edge-glow{display:none}}
</style>
