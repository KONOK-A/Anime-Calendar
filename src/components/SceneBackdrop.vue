<script setup lang="ts">
import type { AnimeType } from '../../shared/types';
import { computed, ref, useId } from 'vue';
import { dateKey, seasonLabel } from '../../shared/schedule';
import { useAppState } from '../state';
import { useMotionScope } from '../motion';

const props = withDefaults(defineProps<{ animate?: boolean; variant?: 'feature' | 'detail'; mediaType?: AnimeType; mediaLabel?: string; season?: string }>(), { animate: false, variant: 'feature' });
const state = useAppState(), element = ref<HTMLElement>();
const gradient = `broadcast-light-${useId()}`;
const inMotion = useMotionScope(element);
const active = computed(() => props.animate && inMotion.value);
const calendar = computed(() => {
  const [year, month, day] = dateKey(state.now.value, state.timezone.value).split('-');
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: state.timezone.value, weekday: 'long' }).format(new Date(state.now.value));
  return { year, month, day, weekday };
});
</script>

<template>
  <div ref="element" class="scene-backdrop" :data-variant="variant" :data-motion="active ? 'running' : 'paused'" aria-hidden="true">
    <svg v-if="variant === 'detail'" class="broadcast-geometry" viewBox="0 0 320 300" fill="none">
      <defs><linearGradient :id="gradient" x1="0" y1="0" x2="1" y2="1"><stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".52" /><stop class="frame-stop-rose" offset="1" /></linearGradient></defs>
      <g :stroke="`url(#${gradient})`">
        <ellipse class="broadcast-orbit outer" cx="160" cy="150" rx="144" ry="113" transform="rotate(-24 160 150)" />
        <circle class="broadcast-orbit" cx="160" cy="150" r="119" />
        <path class="broadcast-arc" d="M41 150a119 119 0 0 1 88.2-114.94M279 150a119 119 0 0 1-88.2 114.94" />
        <path class="broadcast-guide" d="M50 228h23m174-156h23" />
      </g>
      <circle class="broadcast-dot start" cx="129.2" cy="35.06" r="2.8" />
      <circle class="broadcast-dot end" cx="190.8" cy="264.94" r="2.8" />
    </svg>
    <div v-if="variant === 'feature'" class="broadcast-date">
      <strong class="frame-date-art"><svg class="frame-geometry" viewBox="0 0 420 300" fill="none">
        <defs><linearGradient :id="`${gradient}-date`" x1="25" y1="25" x2="242" y2="239" gradientUnits="userSpaceOnUse"><stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".52" /><stop class="frame-stop-rose" offset="1" /></linearGradient></defs>
        <g :stroke="`url(#${gradient}-date)`">
          <circle class="frame-date-orbit" cx="270" cy="146" r="142" />
          <path class="frame-date-trace" d="M147 217A142 142 0 0 1 282 4" />
          <text class="frame-date-number" x="4" y="190" textLength="114" lengthAdjust="spacingAndGlyphs">{{ calendar.day }}</text>
          <path class="frame-date-rule" d="M4 234h38" />
        </g>
        <circle class="frame-date-dot start" cx="282" cy="4" r="2.5" />
        <circle class="frame-date-tip" cx="147" cy="217" r="3" />
        <text class="frame-date-meta" x="4" y="94">{{ calendar.year }} / {{ calendar.month }}</text>
        <text class="frame-date-weekday" x="4" y="219">{{ calendar.weekday }}</text>
      </svg></strong>
      <span class="broadcast-short-date"><svg class="frame-mini-geometry" viewBox="0 0 96 22" fill="none">
        <defs><linearGradient :id="`${gradient}-mini`" x1="18" y1="0" x2="78" y2="0" gradientUnits="userSpaceOnUse"><stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".52" /><stop class="frame-stop-rose" offset="1" /></linearGradient></defs>
        <text x="48" y="14" text-anchor="middle" :fill="`url(#${gradient}-mini)`">{{ calendar.month }} / {{ calendar.day }}</text><path d="M22 21h52" :stroke="`url(#${gradient}-mini)`" opacity=".65" />
      </svg></span>
    </div>
    <div v-else-if="mediaType" class="broadcast-edition">
      <svg class="broadcast-symbol" viewBox="0 0 108 88" fill="none" :stroke="`url(#${gradient})`" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <g v-if="mediaType === 'tv'">
          <path d="M39 6l15 12L73 3"/>
          <rect x="13" y="18" width="82" height="53" rx="12"/>
          <path d="M43 71l-4 9m26-9 4 9M35 80h38"/>
          <path class="broadcast-symbol-detail" d="M21 46V35a9 9 0 0 1 9-9h17M61 63h16a10 10 0 0 0 10-10v-6"/>
          <circle class="broadcast-dot end" cx="87" cy="29" r="2.5" stroke="none"/>
        </g>
        <g v-else-if="mediaType === 'web'">
          <rect x="11" y="11" width="86" height="65" rx="10"/>
          <path d="M11 29h86M21 20h1m6 0h1m6 0h1"/>
          <circle cx="54" cy="52" r="15"/>
          <path class="broadcast-symbol-detail" d="M39 52h30M54 37c-9 7-9 23 0 30m0-30c9 7 9 23 0 30"/>
          <circle class="broadcast-dot end" cx="89" cy="20" r="2.5" stroke="none"/>
        </g>
        <g v-else-if="mediaType === 'movie'" data-symbol="movie">
          <rect x="10" y="14" width="88" height="60" rx="9"/>
          <path d="M10 27h88M10 61h88"/>
          <path class="broadcast-symbol-detail" d="M21 21h5m10 0h5m10 0h5m10 0h5m10 0h5M21 67h5m10 0h5m10 0h5m10 0h5m10 0h5"/>
          <path d="M27 53l15-14 12 10 9-8 16 12"/>
          <circle cx="62" cy="35" r="2" stroke="none" :fill="`url(#${gradient})`"/>
        </g>
        <g v-else data-symbol="ova">
          <circle cx="54" cy="44" r="37"/>
          <circle cx="54" cy="44" r="9"/>
          <circle cx="54" cy="44" r="4" class="broadcast-symbol-detail"/>
          <path class="broadcast-symbol-detail" d="M24 43a30 30 0 0 1 23-28M84 45a30 30 0 0 1-23 28"/>
          <path d="M39 40l-9-3m11-2-8-6m36 19 9 3m-11 2 8 6"/>
        </g>
      </svg>
      <strong>{{ mediaLabel || mediaType.toUpperCase() }}</strong><span v-if="season">{{ seasonLabel(season) }}</span>
    </div>
    <span class="broadcast-edge" />
  </div>
</template>
