<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useMotionScope } from '../motion';
const windowElement = ref<HTMLElement>();
// The sticky header covers at least 64px on both mobile and desktop.
const active = useMotionScope(windowElement, { rootMargin: '-64px 0px 0px' });
const focused = ref(document.hasFocus());
const syncFocus = () => { focused.value = document.hasFocus(); };
onMounted(() => {
  window.addEventListener('focus', syncFocus);
  window.addEventListener('blur', syncFocus);
});
onUnmounted(() => {
  window.removeEventListener('focus', syncFocus);
  window.removeEventListener('blur', syncFocus);
});
</script>

<template>
  <div class="ambient-backdrop" :data-motion="active && focused ? 'running' : 'paused'" aria-hidden="true">
    <div ref="windowElement" class="ambient-window"><span class="ambient-light blue" /><span class="ambient-light rose" /><span class="ambient-beam" /></div>
    <div class="ambient-grain" /><div class="ambient-edge" />
  </div>
</template>

<style scoped>
.ambient-backdrop{position:absolute;inset:0;z-index:-1;overflow:clip;pointer-events:none;background:linear-gradient(180deg,color-mix(in srgb,var(--bg) 88%,#d6e4ff) 0,var(--bg) 900px)}
.ambient-window{position:absolute;inset:0 0 auto;height:760px;overflow:hidden;mask-image:linear-gradient(180deg,#000 48%,transparent 100%)}
.ambient-light{position:absolute;display:block;width:900px;height:760px;border-radius:50%;animation:light-drift 28s ease-in-out infinite alternate;animation-play-state:paused}
.blue{left:-300px;top:-350px;background:radial-gradient(ellipse,color-mix(in srgb,var(--frame-blue) 26%,transparent),transparent 67%)}
.rose{right:-260px;top:10px;width:1100px;height:900px;background:radial-gradient(ellipse,color-mix(in srgb,var(--frame-rose) 20%,transparent),transparent 65%);animation-duration:36s;animation-direction:alternate-reverse}
.ambient-beam{position:absolute;left:30%;top:-180px;width:440px;height:1100px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.57),transparent);transform:rotate(32deg);opacity:.8}
.ambient-grain{position:absolute;inset:0;opacity:.2;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='84'%3E%3Cg fill='%237284aa' opacity='.3'%3E%3Ccircle cx='11' cy='17' r='.5'/%3E%3Ccircle cx='47' cy='8' r='.5'/%3E%3Ccircle cx='70' cy='39' r='.5'/%3E%3Ccircle cx='29' cy='63' r='.5'/%3E%3Ccircle cx='6' cy='77' r='.5'/%3E%3Ccircle cx='61' cy='70' r='.5'/%3E%3C/g%3E%3C/svg%3E")}
.ambient-edge{position:fixed;left:0;right:0;bottom:0;height:300px;background:radial-gradient(ellipse at 70% 130%,color-mix(in srgb,var(--accent) 8%,transparent),transparent 70%)}
.ambient-backdrop[data-motion='running'] .ambient-light{animation-play-state:running}
:global([data-theme='dark'] .ambient-backdrop){background:linear-gradient(180deg,#16213b 0,var(--bg) 860px)}
:global([data-theme='dark'] .ambient-backdrop .blue){background:radial-gradient(ellipse,color-mix(in srgb,var(--frame-blue) 22%,transparent),transparent 66%)}
:global([data-theme='dark'] .ambient-backdrop .rose){background:radial-gradient(ellipse,color-mix(in srgb,var(--frame-violet) 16%,transparent),color-mix(in srgb,var(--frame-rose) 10%,transparent) 38%,transparent 66%)}
:global([data-theme='dark'] .ambient-backdrop .ambient-beam){opacity:.06;background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--frame-blue) 45%,#fff),transparent)}
@keyframes light-drift{to{transform:translate(12px,10px) scale(1.035)}}
@media (min-width: 1024px) and (hover: hover) and (pointer: fine) {
  .blue { top: -375px; left: -236px; width: 1040px; height: 735px; }
  .rose { top: -90px; right: -185px; width: 1060px; height: 940px; }
  :global([data-theme='dark'] .ambient-backdrop .ambient-beam) { opacity: .08; }
}
@media(max-width:767px){.ambient-window{height:650px}.blue{width:600px;left:-300px}.rose{width:650px;right:-430px}.ambient-beam{left:15%;width:180px;opacity:.35}}
@media(prefers-reduced-motion:reduce){.ambient-light{animation:none}}
</style>
