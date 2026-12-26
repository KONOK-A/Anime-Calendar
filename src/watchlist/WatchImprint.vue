<script setup lang="ts">
import { useId } from 'vue';

defineProps<{ empty?: boolean }>();
const ink = `watch-ink-${useId()}`;
</script>

<template>
  <svg class="watch-imprint" viewBox="0 0 156 104" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <defs>
      <linearGradient :id="ink" x1="47" y1="25" x2="108" y2="81" gradientUnits="userSpaceOnUse">
        <stop class="frame-stop-blue" /><stop class="frame-stop-violet" offset=".54" /><stop class="frame-stop-rose" offset="1" />
      </linearGradient>
    </defs>
    <g :stroke="`url(#${ink})`">
      <ellipse cx="78" cy="52" rx="65" ry="30" transform="rotate(-23 78 52)" opacity=".39" />
      <circle cx="78" cy="52" r="43" opacity=".23" />
      <path d="M35 52A43 43 0 0 1 63 11.7M121 52A43 43 0 0 1 93 92.3" stroke-width="1.45" />
      <g v-if="empty" stroke-width="1.8">
        <path d="M64 31a4 4 0 0 1 4-4h20a4 4 0 0 1 4 4v43L78 64 64 74Z" transform="rotate(9 78 52)" fill="var(--surface)" fill-opacity=".8" />
        <path d="M79 36q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9Z" fill="var(--soft)" stroke-width="1.35" />
        <path d="M105 26v8m-4-4h8M49 63v6m-3-3h6" stroke-width="1.35" />
      </g>
      <g v-else transform="rotate(-7 78 52)" stroke-width="1.65">
        <rect x="63" y="28" width="37" height="49" rx="5" fill="var(--surface)" fill-opacity=".74" transform="rotate(18 81 52)" />
        <rect x="56" y="27" width="37" height="49" rx="5" fill="var(--surface)" />
        <path d="M63 27v49M69 59h17m-17 6h10" stroke-width="1.3" />
        <path d="M73 27v21l6-4 6 4V27z" fill="var(--soft)" />
      </g>
    </g>
    <circle cx="63" cy="11.7" r="2.1" fill="var(--frame-blue)" />
    <circle cx="93" cy="92.3" r="2.1" fill="var(--frame-rose)" />
  </svg>
</template>
