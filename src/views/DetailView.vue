<script setup lang="ts">
import { computed, onUnmounted, ref, toRef, watch } from 'vue';
import { useAppState } from '../state';
import { buildSchedule, dateKey, formatClock, getAiringStatus, networkPremiere, premiereDate, releaseAiring, seasonLabel } from '../../shared/schedule';
import { formatLabel, isRelease, releaseLabel, watchMode } from '../../shared/work-format';
import { adaptationFromTags } from '../../shared/adaptation';
import { splitSynopsis } from '../../shared/synopsis';
import type { AiringRule } from '../../shared/types';
import DetailProgress from '../components/DetailProgress.vue';
import Poster from '../components/Poster.vue';
import { posterSource } from '../poster-source';
import Icon from '../components/Icon.vue';
import SceneBackdrop from '../components/SceneBackdrop.vue';
import { animateSaved, markDisclosureInput, useMotionScope } from '../motion';
import { useCoverLight } from '../lightframe/useCoverLight';
import { resolveRatingSummary } from '../rating-display';
import RatingBadge from '../components/RatingBadge.vue';
import RatingPanel from '../components/RatingPanel.vue';
import '../detail-credits.css';
import CastList from '../components/CastList.vue';
import { discoveryTag, type Suggestion } from '../../shared/discovery';
const props = defineProps<{ id: string }>(), state = useAppState();
const hero = ref<HTMLElement>();
const { enabled, layer, shade, sun, coating, lit, running, onImageEvent } =
  useCoverLight(hero, toRef(props, 'id'), useMotionScope(hero), 'detail');
const anime = computed(() => state.catalog.value?.items.find(x => x.id === props.id));
const detail = computed(() => state.details.get(props.id));
const episodeCount = computed(() => state.episodeCount(props.id));
const release = computed(() => anime.value && isRelease(anime.value));
const single = computed(() => anime.value && watchMode(anime.value, episodeCount.value) === 'single');
const launch = computed(() => anime.value && releaseAiring(anime.value, state.catalog.value?.overrides.events));
const detailError = computed(() => state.detailErrors.get(props.id) || detail.value?.detailError);
const ratingSummary = computed(() => resolveRatingSummary(undefined, state.ratingSummaries.get(props.id), detail.value?.rating, anime.value?.sourceUrl ?? '', detail.value?.detailFetchedAt));
const synopsis = computed(() => splitSynopsis(detail.value?.summary ?? ''));
const credits = computed(() => state.credits.get(props.id));
const tags = computed(() => {
  const labels = detail.value?.tags ?? [];
  const seen = new Set([anime.value?.title, anime.value?.originalTitle]);
  // Prefer the linked display name when the same person appears in both languages.
  if (release.value) for (const row of credits.value?.staff ?? []) {
    row.links?.forEach((link, index) => {
      const name = row.names[index];
      if (link && name && name !== link.label && labels.includes(link.label)) seen.add(name);
    });
  }
  return labels.filter(label => {
    if (!release.value) return true;
    if (/^(?:剧场版|劇場版|动画电影|电影|TV|WEB|特别篇|特別篇|SP|OVA|OAD|\d{4}(?:年\d{1,2}月)?)$/i.test(label)) return false;
    const key = discoveryTag(label) ?? adaptationFromTags([label]) ?? label;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(label => {
    const id = discoveryTag(label);
    return { label, id: id && credits.value?.tags?.includes(id) ? id : undefined };
  });
});
function discover(choice: Suggestion) {
  state.browse.scroll['#/search'] = 0;
  state.browse.search = { query: '', page: 1, criteria: { selected: [choice] } };
  location.hash = '#/search';
}
const staff = computed(() => credits.value?.staff ?? detail.value?.staff ?? []);
const cast = computed(() => credits.value?.cast ?? []);
const showSeries = ref(false);
const series = computed(() => credits.value?.series ?? []);
const visibleSeries = computed(() => {
  if (showSeries.value || series.value.length <= 5) return series.value;
  const index = series.value.findIndex(item => item.id === anime.value?.id);
  const start = Math.max(0, Math.min(index - 2, series.value.length - 5));
  return series.value.slice(start, start + 5);
});
const creditsError = computed(() => state.creditsErrors.get(props.id) || [...new Set(Object.values(credits.value?.sources ?? {}).map(source => source.error).filter(Boolean))].join(' '));
const saved = computed(() => state.favorites.value.includes(props.id));
const backLabel = computed(() => state.browse.detailFrom.startsWith('#/season') ? '返回季度目录' : state.browse.detailFrom === '#/search' ? '返回搜索结果' : state.browse.detailFrom === '#/favorites' ? '返回我的追番' : '返回番表');
const allCharacters = ref(false);
const platformsHeading = ref<HTMLElement>();
const platformHighlight = ref<HTMLElement>();
const followButton = ref<HTMLElement>();
let feedback: Animation | undefined;
let platformArrival: Animation | undefined;
const entryReady = ref(false);
let entryVersion = 0, entryTimer: ReturnType<typeof setTimeout> | undefined;
async function toggleSaved() { const id = props.id, before = saved.value; await state.toggleFavorite(id); if (id === props.id && before !== saved.value) { feedback?.cancel(); feedback = animateSaved(followButton.value, state.appearance.reducedMotion.value); } }
watch(() => state.appearance.reducedMotion.value, reduced => { if (reduced) { feedback?.cancel(); platformArrival?.cancel(); } });
onUnmounted(() => { feedback?.cancel(); platformArrival?.cancel(); clearTimeout(entryTimer); entryVersion++; });
function hideWash(event: Event) { if (event.currentTarget instanceof HTMLImageElement) event.currentTarget.hidden = true; }
function showPlatforms(event: MouseEvent) {
  platformsHeading.value?.focus({ preventScroll: true });
  platformsHeading.value?.scrollIntoView({ block: 'start', behavior: 'instant' });
  if (event.detail === 0) { platformArrival?.cancel(); return; }
  if (platformArrival?.playState === 'running') return;
  const reduced = state.appearance.reducedMotion.value;
  platformArrival = platformHighlight.value?.animate([{ opacity: reduced ? .5 : 1 }, { opacity: 0 }], {
    duration: reduced ? 100 : 240, easing: 'cubic-bezier(.22,1,.36,1)',
  });
}
watch([() => props.id, () => anime.value?.id], ([id]) => {
  platformArrival?.cancel();
  const entry = history.state?.discovery;
  const restore = entry?.route === location.hash;
  showSeries.value = restore && !!entry.seriesOpen;
  allCharacters.value = restore && !!entry.castOpen;
  clearTimeout(entryTimer);
  const version = ++entryVersion;
  entryReady.value = state.details.has(id) || state.detailErrors.has(id);
  if (!anime.value) return;
  const task = state.detailErrors.has(id) ? Promise.resolve() : state.loadDetail(id);
  if (!entryReady.value) {
    const reveal = () => { if (version === entryVersion && props.id === id) { clearTimeout(entryTimer); entryReady.value = true; } };
    // Coalesce cached data into the first paint; slow upstream data never blocks base information.
    entryTimer = setTimeout(reveal, 160); void task.then(reveal);
  }
  void state.loadCredits(id);
}, { immediate: true });
function dateLabel(value: string) { return value.includes('T') ? `${dateKey(value, state.timezone.value)} ${formatClock(value, state.timezone.value)}` : value || '待定'; }
function describeRule(rule: AiringRule | undefined) {
  if (!rule?.anchor) return '时间待定';
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: state.timezone.value, weekday: 'long' }).format(new Date(rule.anchor));
  return rule.frequency === 'weekly' ? `每${weekday} ${formatClock(rule.anchor, state.timezone.value)}` : rule.frequency === 'daily' ? `每天 ${formatClock(rule.anchor, state.timezone.value)}` : rule.frequency === 'once' ? '只有首播时间' : '放送周期不固定，无法推算';
}
const ruleLabel = computed(() => {
  const rules = anime.value?.networkAiring?.rules?.length ? anime.value.networkAiring.rules : [anime.value?.rule];
  const regular = rules.filter(rule => rule?.anchor && (rule.frequency === 'weekly' || rule.frequency === 'daily'));
  return [...new Set((regular.length ? regular : rules).map(describeRule))].join('、');
});
const airingStatus = computed(() => anime.value && state.catalog.value ? getAiringStatus(anime.value, state.catalog.value, state.now.value) : 'unknown');
const airingSummary = computed(() => {
  const item = anime.value, snapshot = state.catalog.value;
  if (!item || !snapshot) return '';
  const now = state.now.value, zone = state.timezone.value;
  if (release.value) {
    const date = premiereDate(item, zone, snapshot.overrides.events);
    return releaseLabel(item) + (date ? ' · ' + date.replaceAll('-', '.') : '日期待定');
  }
  if (airingStatus.value === 'ended') return '已完结';
  if (airingStatus.value === 'paused') {
    if (item.resumeAt) return '暂停更新 · ' + dateLabel(item.resumeAt) + ' 恢复配信';
    if (!item.resumeDate) return '暂停更新';
    const label = item.resumeDate.length === 7 ? item.resumeDate.slice(0, 4) + ' 年 ' + Number(item.resumeDate.slice(5)) + ' 月' : item.resumeDate;
    return '暂停更新 · ' + label + ' 复播';
  }
  if (airingStatus.value === 'upcoming') {
    const day = premiereDate(item, zone);
    const network = networkPremiere(item);
    if (network?.includes('T') && Number.isFinite(Date.parse(network))) return dateLabel(network) + ' 首播';
    return day ? `${day} 首播` : '首播待定';
  }
  const end = new Date(Date.parse(now) + 14 * 86_400_000).toISOString();
  const next = buildSchedule({ ...snapshot, items: [item] }, { start: now, end }).find(event => event.status === 'scheduled');
  if (!next) return '排期待定';
  const day = dateKey(next.at, zone);
  const label = day === dateKey(now, zone) ? '今天' : day === dateKey(new Date(Date.parse(now) + 86_400_000).toISOString(), zone) ? '明天'
    : `${Number(day.slice(5, 7))}月${Number(day.slice(8))}日`;
  return `下次更新 · ${label} ${formatClock(next.at, zone)}`;
});
const broadcastLabel = computed(() => describeRule(anime.value?.broadcastRule));
async function retryDetail() {
  const id = props.id;
  await state.loadDetail(id, true);
  if (!state.detailErrors.has(id) && !state.details.get(id)?.detailError) await state.loadCredits(id, true);
}
function expandCharacters(event: Event) {
  allCharacters.value = (event.target as HTMLDetailsElement).open;
  if (allCharacters.value) void state.loadCharacterNames(props.id, true);
}
</script>
<template>
  <section class="detail-page"><a :href="state.browse.detailFrom" class="back-link"><Icon name="back" :size="16" />{{ backLabel }}</a>
    <div v-if="anime && entryReady" class="detail-layout">
      <header ref="hero" class="detail-hero" :class="{ 'detail-movie': anime.type === 'movie' }" :data-lit="lit" :data-motion="running ? 'running' : 'paused'"
        @load.capture="onImageEvent" @error.capture="onImageEvent">
        <div class="detail-image-wash" aria-hidden="true">
          <img v-if="detail?.image" :key="`${id}:${detail.image}`" :data-anime-id="id"
            :src="posterSource(id, 'hero', detail.image, detail.detailFetchedAt) ?? undefined" alt="" @error="hideWash" />
        </div>
        <div v-if="enabled" ref="layer" class="cover-light" aria-hidden="true">
          <div :key="id" class="cover-exposure" :class="{ ready: lit }">
            <canvas ref="shade" />
            <canvas ref="sun" class="cover-sun" />
          </div>
        </div>
        <SceneBackdrop variant="detail" :media-type="anime.type" :media-label="formatLabel(anime)" :season="anime.season" />
        <div class="detail-cover">
          <div :key="id" class="detail-print">
            <Poster :data-anime-id="id" :id="id" :revision="detail?.detailFetchedAt" size="hero" :image="detail?.image"
              :title="anime.title" :theme="state.appearance.theme.value" priority />
            <span v-if="enabled" class="frame-image-sheen" aria-hidden="true"><canvas ref="coating" /></span>
          </div>
        </div>
        <div class="detail-heading"><div class="detail-kicker"><span class="type-badge">{{ formatLabel(anime) }}</span><span>{{ seasonLabel(anime.season) }}</span><span v-if="anime.type === 'movie' && detail?.duration">{{ detail.duration }}</span><span v-else-if="!single && episodeCount">{{ episodeCount }} 集</span></div><h1 :class="{ 'group-title': release && anime.title.includes(' ') }" :lang="/[ぁ-ヿ]/u.test(anime.title) ? 'ja' : undefined">{{ anime.title }}</h1>
          <p v-if="anime.originalTitle && anime.originalTitle !== anime.title" class="detail-original">{{ anime.originalTitle }}</p>
          <div class="detail-metrics">
            <div class="detail-rating-row"><RatingBadge :summary="ratingSummary" variant="detail" :loading="state.ratingsLoading.has(id)" /></div>
            <p class="detail-airing-summary"><Icon name="clock" :size="17" />{{ airingSummary }}<span v-if="!release && anime.networkAiring && airingStatus === 'airing'" class="network-badge">网络配信</span><small v-if="!release && anime.networkAiring?.rules && airingStatus === 'airing'">{{ ruleLabel }}</small></p>
          </div>
          <DetailProgress v-if="saved" :id="id" :key="id" />
          <div class="detail-actions"><button ref="followButton" class="button primary follow-button" :class="{ followed: saved }" :aria-pressed="saved" @click="toggleSaved"><Icon :name="saved ? 'check' : 'bookmark'" :size="18" />{{ saved ? '已追番' : '加入追番' }}</button><button v-if="anime.platforms.length" class="button website-button" @click="showPlatforms">查看播放平台<Icon name="chevron" :size="15" /></button><a v-if="anime.officialSite" class="button website-button" :href="anime.officialSite" target="_blank" rel="noopener noreferrer">作品官网<Icon name="external" :size="15" /></a></div>
          <div v-if="tags.length" class="detail-tags">
            <span v-for="tag in tags" :key="tag.label">
              <button v-if="tag.id" type="button" data-discover
                :title="'查找' + tag.id + '作品'" @click="discover({kind:'tag', id:tag.id, label:tag.id})">{{ tag.label }}</button>
              <template v-else>{{ tag.label }}</template>
            </span>
          </div>
        </div>
      </header>
      <RatingPanel :key="id" :summary="ratingSummary" :loading="state.ratingsLoading.has(id)" :error="state.ratingErrors.get(id)" @retry="state.loadRatings(id, true)" />
      <div class="detail-content">
        <section class="detail-section story-section">
          <h2>故事简介</h2>
          <p v-if="synopsis.summary" class="synopsis">{{ synopsis.summary }}</p>
          <a v-if="synopsis.source" class="synopsis-source" :href="synopsis.source.href" target="_blank" rel="noopener noreferrer">
            简介来源 · {{ synopsis.source.host }}<Icon name="external" :size="12" />
          </a>
          <details v-if="synopsis.original" :key="`original-${id}`" class="synopsis-original"><summary @click="markDisclosureInput">简介原文</summary><p class="synopsis" lang="ja">{{ synopsis.original }}</p></details><div v-if="!detail?.summary && state.detailLoading.has(id)" class="loading-copy">加载中…</div><p v-else-if="!detail?.summary && !detailError" class="muted">暂无简介</p><div v-if="detailError" class="inline-error"><p>{{ detailError }}</p><button class="text-button" aria-label="重试加载作品详情" :disabled="state.detailLoading.has(id)" @click="retryDetail">重试</button></div>
          <details v-if="detail?.specials?.length" :key="id" class="story-specials">
            <summary @click="markDisclosureInput">特别篇 · {{ detail.specials.length }}</summary>
            <ul><li v-for="episode in detail.specials" :key="episode.episodeId">
              <a :href="episode.sourceUrl" target="_blank" rel="noopener noreferrer">{{ episode.title }}<Icon name="external" :size="13" /></a>
            </li></ul>
          </details>
        </section>
        <aside v-if="!release || launch || detail?.mainlandRelease || anime.platforms.length" class="detail-reference" :aria-label="release ? '发行与播放平台' : '放送与播放平台'">
        <section v-if="launch || detail?.mainlandRelease" class="detail-section airing-section">
          <h2>发行信息</h2>
          <dl class="detail-facts">
            <div v-if="!anime.onlineFilm && !(launch && anime.type === 'web')"><dt>{{ releaseLabel(anime) }}</dt><dd>{{ premiereDate(anime, state.timezone.value, state.catalog.value?.overrides.events) || '待定' }}</dd></div>
            <div v-if="detail?.mainlandRelease"><dt>中国大陆上映</dt><dd><a :href="detail.mainlandRelease.sourceUrl" target="_blank" rel="noopener noreferrer">{{ detail.mainlandRelease.date }} <Icon name="external" :size="13" /></a></dd></div>
            <div v-if="launch"><dt>网络首发</dt><dd>{{ dateLabel(launch.begin) }} <small>{{ state.timezone.value === 'Asia/Shanghai' ? '北京时间' : '日本时间' }}</small></dd></div>
            <div v-if="launch"><dt>配信平台</dt><dd><a :href="launch.sourceUrl" target="_blank" rel="noopener noreferrer">{{ launch.platform }} <Icon name="external" :size="13" /></a>
              <small v-if="launch.regions.length">（{{ launch.regions.join(' / ') }}）</small></dd></div>
          </dl>
        </section>
        <section v-else-if="!release" class="detail-section airing-section"><h2>放送信息</h2><dl class="detail-facts"><div><dt>{{ airingStatus === 'ended' ? '原配信时间' : '网络配信' }}</dt><dd>{{ ruleLabel }}</dd></div><div v-if="anime.networkAiring"><dt>配信平台</dt><dd><a :href="anime.networkAiring.sourceUrl" target="_blank" rel="noopener noreferrer">{{ anime.networkAiring.platform }}</a>（{{ anime.networkAiring.regions.length ? anime.networkAiring.regions.join(' / ') : '地区以平台为准' }}）</dd></div><div v-if="anime.networkAiring"><dt>网络首播</dt><dd>{{ dateLabel(anime.networkAiring.begin) }}</dd></div><div v-if="anime.broadcastRule.anchor || anime.broadcastRule.raw"><dt>原放送时间</dt><dd>{{ broadcastLabel }}</dd></div><div><dt>原放送首播</dt><dd>{{ dateLabel(anime.begin) }}</dd></div><div><dt>时区</dt><dd>{{ state.timezone.value === 'Asia/Shanghai' ? '北京时间 UTC+8' : '日本时间 UTC+9' }}</dd></div><div><dt>总集数</dt><dd>{{ episodeCount ? `${episodeCount} 集` : '未知' }}</dd></div></dl>
          <details class="schedule-basis">
            <summary @click="markDisclosureInput">排期依据</summary>
            <div class="detail-disclosure-copy">
              <p>排期参考平台配信时间与官方公告，临时调整以平台为准。</p>
              <p v-if="anime.scheduleNote" class="source-note">{{ anime.scheduleNote }} <a :href="anime.scheduleSource" target="_blank" rel="noopener noreferrer">查看依据</a></p>
            </div>
          </details>
        </section>
        <section v-if="!release || anime.platforms.length" class="detail-section platforms-section"><h2 ref="platformsHeading" class="platforms-heading" tabindex="-1"><span ref="platformHighlight" class="platform-arrival" aria-hidden="true" />播放平台 <span class="heading-count">{{ anime.platforms.length }}</span></h2><div v-if="anime.platforms.length" class="platform-list"><a v-for="platform in anime.platforms" :key="`${platform.name}:${platform.url}:${platform.regions.join(',')}`" :href="platform.url" target="_blank" rel="noopener noreferrer"><span><strong>{{ platform.name }}</strong><small>{{ platform.regions.length ? `地区：${platform.regions.join(' / ')}` : '地区以平台为准' }}</small></span><Icon name="external" :size="16" /></a></div><p v-else class="muted">暂无播放平台信息，可以去官网看看。</p></section>
        </aside>
        <section class="detail-section credits-section" aria-label="制作与角色配音">
          <div class="credit-columns">
            <section>
              <h2>制作阵容</h2>
              <dl v-if="staff.length" class="staff-list">
                <div v-for="entry in staff" :key="entry.role">
                  <dt>{{ entry.role }}</dt>
                  <dd>
                    <span v-for="(name, index) in entry.names" :key="index" class="staff-person">
                      <button v-if="entry.links?.[index]" type="button" data-discover
                        :title="'查看' + name + '的' + entry.role + '作品'" @click="discover(entry.links[index]!)">{{ entry.links[index]!.label }}</button>
                      <template v-else>{{ name }}</template>
                      <span v-if="index < entry.names.length - 1" class="staff-separator">、</span>
                    </span>
                  </dd>
                </div>
              </dl>
              <p v-else class="muted">{{ state.creditsLoading.has(id) ? '加载中…' : '暂无制作人员信息' }}</p>
            </section>
            <section>
              <h2>主要角色与 CV <span v-if="cast.length" class="heading-count">{{ cast.length }}</span></h2>
              <CastList v-if="cast.length" :cast="cast.slice(0, 8)" @discover="discover" />
              <details v-if="cast.length > 8" :key="`cast-${id}`" class="more-cast" :open="allCharacters" @toggle="expandCharacters">
                <summary @click="markDisclosureInput">展开其余 {{ cast.length - 8 }} 名角色</summary>
                <CastList :cast="cast.slice(8)" @discover="discover" />
              </details>
              <p v-if="!cast.length" class="muted">{{ state.creditsLoading.has(id) ? '加载中…' : '暂无角色与配音信息' }}</p>
              <p v-if="state.characterNamesLoading.has(id)" class="muted small">正在加载中文角色名…</p><div v-if="state.characterNameErrors.get(id) && state.characterNameErrors.get(id) !== credits?.sources.cast.error" class="inline-error"><p>{{ state.characterNameErrors.get(id) }}</p><button class="text-button" aria-label="重试加载中文角色名" :disabled="state.characterNamesLoading.has(id)" @click="state.loadCharacterNames(id, allCharacters)">重试</button></div>
            </section></div>
          <div v-if="creditsError" class="inline-error"><p>{{ creditsError }}</p><button class="text-button" aria-label="重试加载制作与配音信息" :disabled="state.creditsLoading.has(id)" @click="state.loadCredits(id, true)">重试</button></div>
        </section>
        <section v-if="series.length > 1" class="detail-section detail-series" aria-label="系列作品">
          <h2>系列作品<span class="heading-count">{{ series.length }}</span></h2>
          <ol>
            <li v-for="item in visibleSeries" :key="item.id">
              <component :is="item.id === anime.id ? 'div' : 'a'" :href="item.id === anime.id ? undefined : '#/anime/' + item.id"
                :aria-current="item.id === anime.id ? 'page' : undefined" class="series-item">
                <span>{{ seasonLabel(item.season) }}<em v-if="item.type">{{ formatLabel(item) }}</em></span>
                <strong>{{ item.title }}</strong>
                <small v-if="item.id === anime.id">当前作品</small>
                <small v-else>{{ item.relation }}<Icon name="chevron" :size="13" /></small>
              </component>
            </li>
          </ol>
          <button v-if="series.length > 5" type="button" class="text-button" :aria-expanded="showSeries" @click="showSeries = !showSeries">
            {{ showSeries ? '收起系列' : '查看全部 ' + series.length + ' 部' }}
          </button>
        </section>
        <p class="detail-source"><a :href="anime.sourceUrl" target="_blank" rel="noopener noreferrer">查看数据来源</a></p>
      </div></div>
    <div v-else-if="anime" class="detail-entry-loading" role="status"><span class="entry-cover" aria-hidden="true" /><div><p>加载中…</p><i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" /></div></div>
    <div v-else-if="state.loading.value" class="detail-entry-loading" role="status"><span class="entry-cover" aria-hidden="true" /><div><p>加载中…</p><i aria-hidden="true" /><i aria-hidden="true" /></div></div>
    <div v-else-if="state.viewError.value && !state.catalog.value" class="empty-state"><h1>作品加载失败</h1><button class="button" @click="state.retryView">重试</button></div>
    <div v-else class="empty-state"><Icon name="search" :size="36" /><h1>没有找到这部作品</h1><p>当前目录未收录这部作品，可能地址有误。</p><a class="button" href="#/season">返回季度目录</a></div>
  </section>
</template>

<style scoped>
.detail-entry-loading{display:grid;grid-template-columns:184px minmax(0,1fr);align-items:center;gap:34px;min-height:350px;padding:30px 36px;border:1px solid var(--line);border-radius:23px;background:linear-gradient(120deg,var(--surface),var(--soft));color:var(--muted);font-size:13px}.entry-cover{display:block;width:184px;aspect-ratio:5/7;border-radius:12px;background:linear-gradient(140deg,var(--soft),var(--surface))}.detail-entry-loading i{display:block;height:12px;margin-top:20px;border-radius:4px;background:var(--soft)}.detail-entry-loading i:nth-of-type(2){width:80%}.detail-entry-loading i:nth-of-type(3){width:55%}
.back-link{display:inline-flex;align-items:center;gap:7px;min-height:36px;padding:5px 0;color:var(--muted);font-size:13px}
@media(hover:hover) and (pointer:fine){.back-link:hover{color:var(--accent)}}
@media(pointer:coarse){.back-link{min-height:44px}}
.detail-hero{position:relative;isolation:isolate;min-height:350px;padding:30px 36px;gap:34px;border-radius:23px;border:1px solid color-mix(in srgb,var(--accent) 20%,var(--line));background:linear-gradient(115deg,var(--surface) 25%,var(--soft));box-shadow:0 16px 40px -28px var(--accent),inset 0 1px 0 var(--surface-glint)}
.detail-image-wash{position:absolute;z-index:0;inset:0;overflow:hidden;border-radius:inherit;opacity:.26;mask-image:linear-gradient(90deg,transparent 24%,#000 94%);pointer-events:none}
.detail-image-wash img{position:absolute;inset:-8% -4% -8% 34%;width:70%;height:116%;object-fit:cover;filter:blur(4.5px) saturate(1.12);transform:scale(1.06)}
.detail-hero:after{content:'';position:absolute;inset:0;z-index:0;background:linear-gradient(90deg,color-mix(in srgb,var(--surface) 98%,transparent) 28%,color-mix(in srgb,var(--surface) 74%,transparent) 62%,transparent);pointer-events:none}
.detail-hero :deep(.scene-backdrop){z-index:1;opacity:1;background:transparent;pointer-events:none;mask-image:linear-gradient(90deg,transparent 48%,#000 76%)}
.detail-cover{position:relative;z-index:1;width:184px;padding:7px;border:1px solid color-mix(in srgb,var(--surface) 85%,var(--line));border-radius:13px;transform:rotate(-2deg);box-shadow:0 15px 24px -10px color-mix(in srgb,var(--ink) 27%,transparent);background:var(--surface)}
.detail-cover :deep(.poster){border-radius:7px}
.detail-print{position:relative;overflow:hidden;border-radius:7px}
.detail-print .frame-image-sheen{display:none}
.detail-hero[data-lit="true"] .frame-image-sheen{display:block;border-radius:inherit;box-shadow:inset 1px 1px 1px #ffffff38}
.detail-hero .cover-light{z-index:0}
.detail-hero[data-lit="true"]::after{content:none}
.detail-hero[data-lit="true"] .detail-cover{
  background:linear-gradient(145deg,var(--surface),color-mix(in srgb,var(--surface) 89%,var(--frame-blue)));
  box-shadow:inset 1px 1px var(--surface-glint),0 2px 4px -2px #101c3533,2px 10px 16px -12px #111e3b59;
}
.detail-metrics{display:contents}
.detail-heading{position:relative;z-index:1;max-width:850px}.detail-heading h1{font-size:34px;line-height:1.45;letter-spacing:.2px}
.detail-kicker{font-size:12px;gap:12px}.detail-kicker .type-badge{padding:2px 7px;border-radius:5px;background:var(--surface);border:1px solid var(--line)}
.detail-original{font-size:13px;overflow-wrap:anywhere}.detail-rating-row{margin-top:13px}.detail-rating strong{font-size:26px}.detail-airing-summary{margin-top:15px}.detail-airing-summary small{color:var(--muted);font-size:12px}.detail-progress+.detail-actions{margin-top:12px}
.detail-actions{gap:9px;margin-top:18px}.detail-actions .button{border-radius:10px;min-height:44px;background:var(--glass)}.detail-actions .primary{background:var(--accent);box-shadow:0 6px 16px -6px color-mix(in srgb,var(--accent) 40%,transparent),inset 0 1px 0 rgba(255,255,255,.22)}
.detail-tags{min-height:24px;gap:6px;margin-top:14px}.detail-tags>span{max-width:100%;overflow-wrap:anywhere;font-size:11px;line-height:1.65;padding:2px 7px;border-radius:5px;background:var(--glass)}
.detail-section h2{display:flex;align-items:center;gap:10px;margin-bottom:15px}
.detail-section h2:before{content:'';width:3px;height:18px;flex-shrink:0;border-radius:2px;background:linear-gradient(180deg,var(--frame-blue),var(--frame-violet) 52%,var(--frame-rose))}
.detail-section .heading-count{font:500 13px/1.5 system-ui;color:var(--muted);font-variant-numeric:tabular-nums}
.synopsis-source{display:inline-flex;align-items:center;gap:6px;min-height:32px;max-width:100%;overflow-wrap:anywhere;color:var(--muted);font-size:12px;margin-top:6px}
.synopsis-source:hover{color:var(--accent)}
.synopsis{font-size:15px;line-height:2;max-width:46em;overflow-wrap:anywhere;text-wrap:pretty}
.detail-facts{font-size:14px;gap:0;line-height:1.7}
.detail-facts>div{grid-template-columns:100px minmax(0,1fr);padding-block:9px;border-bottom:1px solid color-mix(in srgb,var(--line) 56%,transparent)}
.detail-facts>div:first-child{padding-top:0}
.detail-facts>div:last-child{border-bottom:0}
.detail-facts dd{font-variant-numeric:tabular-nums}
.schedule-basis{margin-top:7px}
.detail-section :is(.schedule-basis,.more-cast,.synopsis-original,.story-specials)>summary{
  list-style:none;cursor:pointer;display:flex;align-items:center;gap:9px;font-size:13px;color:var(--accent);width:fit-content;
}
.detail-section summary::-webkit-details-marker{display:none}
.detail-section summary::after{content:'';width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:translateY(-2px) rotate(45deg)}
.detail-section details[open]>summary::after{transform:translateY(2px) rotate(225deg)}
.platform-list {grid-template-columns:repeat(auto-fit,minmax(min(182px,100%),1fr));gap:10px}
.platform-list a>span {min-width:0}
.platform-list a>svg {flex:none}
.platform-list small {overflow-wrap:anywhere}
.detail-page .inline-error {
  display:flex;align-items:center;flex-wrap:wrap;gap:4px 14px;padding:7px 13px;line-height:1.7;
  border-color:color-mix(in srgb,var(--error) 17%,transparent);border-radius:10px;
  background:color-mix(in srgb,var(--error) 5%,var(--surface));font-size:12px;
}
.inline-error p{min-width:0;flex:1 1 180px;overflow-wrap:anywhere}
.detail-page .inline-error button {margin:0}
.platforms-heading{position:relative;isolation:isolate}
.platform-arrival{position:absolute;inset-block:-4px;inset-inline-start:-5px;inline-size:min(100%,180px);z-index:-1;border-radius:9px;background:color-mix(in srgb,var(--accent) 12%,transparent);opacity:0;pointer-events:none}
.platform-list a{border-radius:12px;padding:12px 15px;background:color-mix(in srgb,var(--surface) 86%,transparent);box-shadow:0 4px 12px -10px #23347138,inset 0 1px var(--surface-glint);transition:border-color .16s,transform .16s,box-shadow .16s}
.platform-list a :deep(svg){transition:transform .18s cubic-bezier(.22,1,.36,1),color .16s}
@media(hover:hover) and (pointer:fine){.platform-list a:hover{border-color:var(--accent);transform:translateY(-2px);box-shadow:0 10px 22px -16px color-mix(in srgb,var(--accent) 42%,transparent)}.platform-list a:hover :deep(svg){color:var(--accent);transform:translate(2px,-2px)}}
@media(pointer:coarse){.platform-list a:active{background:var(--soft);border-color:var(--accent)}}
.platform-list strong{font-size:14px;font-weight:600}.platform-list small{font-size:12px;line-height:1.6}
.synopsis-original,.more-cast{border-radius:11px}.synopsis-original[open][data-pointer-open]>.synopsis,.more-cast[open][data-pointer-open]>.cast-list{animation:detail-reveal 180ms cubic-bezier(.22,1,.36,1)}
@keyframes detail-reveal{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@media(min-width:768px){
 .detail-hero :deep(.scene-backdrop){z-index:0;mask-image:linear-gradient(90deg,transparent 58%,#000 100%)}
 .detail-heading{min-width:0}.detail-heading h1{text-wrap:balance}
}
@media(min-width:1024px) {
  .detail-hero {
    container-type: inline-size;
    --edition-width: clamp(232px,26cqi,350px);
    --cover-width: 184px;
    --column-gap: 34px;
    gap: var(--column-gap);
  }
  .detail-cover { width:var(--cover-width); }
  .detail-hero :deep(.broadcast-geometry), .detail-hero :deep(.broadcast-edition) {
    width:var(--edition-width);
    right:clamp(5px,1.8cqi,30px);
  }
  .detail-hero :deep(.broadcast-edition) { display:grid; }
  .detail-hero :deep(.scene-backdrop) { mask-image:linear-gradient(90deg, transparent 50%, #000 69%); }
  .detail-heading {
    width:calc(100cqi - var(--cover-width) - var(--column-gap) - var(--edition-width) - 20px);
    max-width:890px;
  }
  .detail-heading h1 { font-size:clamp(29px,2.7cqi,36px); line-height:1.36; letter-spacing:.015em; }
  .detail-original { margin-top:7px; line-height:1.6; }
  .detail-kicker { margin-bottom:13px; }
  .detail-metrics { display:flex; gap:10px 18px; flex-wrap:wrap; align-items:center; margin-top:17px; }
  .detail-rating-row { flex:none; display:flex; align-items:center; gap:17px; margin:0; }
  .detail-rating-row::after { content:""; height:18px; width:1px; background:color-mix(in srgb,var(--muted) 26%,transparent); }
  .detail-rating-row :deep(.rating-badge-detail) { gap:6px; font-size:28px; }
  .detail-rating-row :deep(.rating-badge-label) { margin-left:3px; }
  .detail-airing-summary { margin:0; min-width:0; line-height:1.65; }
  .detail-airing-summary small { overflow-wrap:anywhere; }
  .detail-tags { gap:6px; margin-top:16px; }
  .detail-tags>span { background:color-mix(in srgb,var(--surface) 56%,transparent); border-color:color-mix(in srgb,var(--line) 76%,transparent); }
}
@media(min-width:1024px) and (max-width:1199px){
  .detail-hero{--cover-width:162px;--column-gap:26px}
}
@media(max-width:1199px){.detail-hero{padding:26px 28px;gap:26px}.detail-cover{width:162px}.detail-heading h1{font-size:29px}}
@media(max-width:1023px){
  .detail-hero :deep(.scene-backdrop){opacity:.45}
  .detail-hero :deep(.broadcast-edition){display:none}
  .detail-hero :deep(.broadcast-geometry){width:min(27%,210px);right:0;top:0;transform:none}
}
@media(max-width:767px){
 .detail-heading h1,.detail-original{text-wrap:balance;overflow-wrap:anywhere}
 .detail-heading .group-title:not([lang="ja"]){word-break:keep-all}
 .detail-heading h1[lang="ja"]{line-break:strict;text-wrap:pretty}
 .detail-entry-loading{grid-template-columns:92px minmax(0,1fr);gap:16px;min-height:230px;padding:20px 17px;border-radius:18px}.entry-cover{width:92px}
 .detail-hero{display:grid;grid-template-columns:92px minmax(0,1fr);padding:20px 17px;gap:6px 16px;min-height:0;align-items:start;border-radius:18px}.detail-cover{grid-column:1;grid-row:1 / span 4;width:92px;padding:4px;margin-top:0;border-radius:10px}.detail-print,.detail-cover :deep(.poster){border-radius:5px}
 .detail-heading{display:contents}.detail-heading>*,.detail-metrics>*{position:relative;z-index:1}.detail-kicker{grid-column:2;grid-row:1}.detail-heading h1{grid-column:2;grid-row:2}.detail-original{grid-column:2;grid-row:3}.detail-rating-row{grid-column:2;grid-row:4}.detail-airing-summary{grid-column:1 / -1;grid-row:5}.detail-progress,.detail-actions,.detail-tags{grid-column:1 / -1}
 .detail-heading h1{font-size:23px;line-height:1.5}.detail-kicker{font-size:10px;gap:6px;margin-bottom:8px}.detail-original{font-size:11px}.detail-rating-row{margin-top:8px}.detail-rating strong{font-size:23px}.detail-airing-summary{font-size:11px;margin-top:12px;gap:5px}
 .detail-actions{margin-top:14px;gap:7px}.detail-actions .button{min-height:44px;padding:7px 10px;font-size:11px;gap:5px}.detail-tags{gap:5px;min-height:24px;margin-top:12px}.detail-tags>span{font-size:10px;padding:1px 5px}
 .detail-kicker,.detail-original,.detail-rating-row{margin:0}.detail-airing-summary{margin-top:4px}.detail-airing-summary>svg{display:block}.detail-actions{margin-top:6px}.detail-tags{margin-top:2px}
 .detail-section h2{font-size:23px}.synopsis{font-size:14px;line-height:2}.detail-facts{font-size:13px}.detail-facts>div{grid-template-columns:90px minmax(0,1fr)}.platform-list{grid-template-columns:repeat(2,minmax(0,1fr))}.platform-list a{padding:11px;gap:6px}.platform-list strong{font-size:13px}.platform-list small{font-size:11px}
}
@media(max-width:359px){
 .detail-movie{padding-inline:15px;column-gap:12px}
 .detail-movie .detail-kicker{gap:4px}
 .detail-movie .detail-kicker .type-badge{padding-inline:4px}
}
@media(prefers-reduced-motion:reduce){.platform-list a:hover{transform:none}.synopsis-original[open]>.synopsis,.more-cast[open]>.cast-list{animation:none}}
</style>
