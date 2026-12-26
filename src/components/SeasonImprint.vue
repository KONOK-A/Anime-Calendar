<script setup lang="ts">
import { useId } from 'vue';

defineProps<{ year: string; quarter: number }>();
const gradient = `season-ink-${useId()}`;
</script>

<template>
  <div class="season-imprint" aria-hidden="true">
    <svg class="season-print" viewBox="0 0 136 104" fill="none" stroke-linecap="round" stroke-linejoin="round">
      <defs>
        <linearGradient :id="gradient" x1="0" y1=".18" x2=".95" y2=".86">
          <stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".5" /><stop class="frame-stop-rose" offset="1" />
        </linearGradient>
      </defs>
      <g :stroke="`url(#${gradient})`" stroke-width=".9">
        <ellipse cx="68" cy="52" rx="55" ry="36" transform="rotate(-26 68 52)" opacity=".44" />
        <circle cx="68" cy="52" r="40" opacity=".3" />
        <path d="M30 65A40 40 0 0 1 54 14.5M105 37A40 40 0 0 1 80 90" stroke-width="1.4" />
      </g>
      <circle cx="54" cy="14.5" r="2" fill="var(--frame-blue)" />
      <circle cx="80" cy="90" r="2" fill="var(--frame-rose)" />
      <g transform="translate(68 52)" :stroke="`url(#${gradient})`" stroke-width="1.65">
        <g v-if="quarter === 1">
          <path v-for="i in 6" :key="i" :transform="`rotate(${60 * i})`" d="M0 0V-24M-6 -19L0 -13 6 -19M0 -9L7.8 -4.5" />
        </g>
        <g v-else-if="quarter === 2" transform="rotate(12)">
          <path v-for="i in 5" :key="i" :transform="`rotate(${72 * i})`"
            d="M-2 -4Q-13 -16 -4 -24L0 -20 4 -24Q13 -16 2 -4M0 -5V-10" />
          <circle r="2.5" />
        </g>
        <g v-else-if="quarter === 3">
          <path d="M-15 5A15 15 0 1 1 15 5M-25 5H25M-18 11H17M-9 17H8" />
          <path d="M0 -24V-19M-16 -18L-13 -14M16 -18L13 -14M-24 -5L-20 -4M24 -5L20 -4" />
        </g>
        <g v-else transform="rotate(28)">
          <path d="M0 12Q-6 3 -24 -6Q-17 -21 -3 -20L0 -10 3 -20Q17 -21 24 -6Q6 3 0 12ZM0 12Q.5 20 -5 25" />
          <path d="M0 10Q-6 -6 -14 -11M0 9Q6 -6 14 -11M0 9V-4" stroke-width="1.15" />
        </g>
      </g>
    </svg>
    <svg class="season-range" viewBox="0 0 202 84" fill="none">
      <text class="season-year" x="101" y="12" text-anchor="middle">{{ year }}</text>
      <g :stroke="`url(#${gradient})`" stroke-width="1.15">
        <text x="0" y="73">{{ String(quarter * 3 - 2).padStart(2, '0') }}</text>
        <path d="M82 52H120" stroke="var(--frame-violet)" stroke-linecap="round" stroke-width="1.5" />
        <text x="202" y="73" text-anchor="end">{{ String(quarter * 3).padStart(2, '0') }}</text>
      </g>
    </svg>
  </div>
</template>

<style scoped>
.season-imprint { display:flex; min-width:0; gap:16px; align-items:center; pointer-events:none; }
.season-imprint svg { min-width:0; flex-shrink:1; }
.season-print { width:130px; }
.season-range { width:200px; }
.season-year { font-size:11px; letter-spacing:4px; fill:var(--muted); }
.season-range g { font:300 64px 'SF Pro Display','Segoe UI',system-ui,sans-serif; font-variant-numeric:tabular-nums; }
@media(max-width:1099px) {
  .season-imprint { gap:5px; }
  .season-print { width:98px; }
  .season-range { width:158px; }
}
@media(max-width:767px) {
  .season-imprint { max-width:24%; }
  .season-print { width:88px; }
  .season-range { display:none; }
}
</style>
