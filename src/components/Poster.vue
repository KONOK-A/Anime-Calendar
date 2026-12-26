<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { posterSource, type PosterSize } from '../poster-source';
const props = withDefaults(defineProps<{ id?: string; image?: string | null; revision?: string | null; size?: PosterSize; title: string; theme?: 'light' | 'dark'; priority?: boolean; active?: boolean; useSrcset?: boolean }>(), { active: true, useSrcset: true });
const failed = ref(false), loaded = ref(false), attempts = ref(0);
const quality = ref<'initial' | 'small' | 'upgrade' | 'restored'>('initial');
const revision = ref(props.revision);
watch([() => props.id, () => props.size, () => props.image, () => props.revision], ([id, size, image, version], [prevId, prevSize, prevImage, prevVersion]) => {
  // The first detail response describes the same ID-based cover already loading.
  // Keep its URL stable, but allow real replacements and local artwork through.
  const firstDetail = !prevImage && !prevVersion && !image?.startsWith('/');
  if (id?.startsWith('bgm:') && id === prevId && size === prevSize && firstDetail && !(failed.value && attempts.value)) return;
  revision.value = version;
  failed.value = false;
  loaded.value = false;
  attempts.value = 0;
  quality.value = 'initial';
});
const remote = computed(() => posterSource(props.id, props.size ?? 'card', props.image, revision.value));
watch([failed, () => props.active, remote], ([error, active, url], _, cleanup) => {
  if (!error || !active || !url || attempts.value) return;
  const retry = setTimeout(() => {
    attempts.value = 1;
    revision.value = props.revision;
    failed.value = false;
  }, 1200 + Math.random() * 600);
  cleanup(() => clearTimeout(retry));
});
// A successful response can be the previous thumbnail while the server is
// fetching the larger cover. Join that download once, only on screen.
watch([quality, () => props.active], ([state, active], _, cleanup) => {
  if (state !== 'small' || !active) return;
  const timer = setTimeout(() => { quality.value = 'upgrade'; }, 1200 + Math.random() * 600);
  cleanup(() => clearTimeout(timer));
});
function ready(event: Event) {
  loaded.value = true;
  const img = event.target as HTMLImageElement;
  if (quality.value === 'initial' && props.size !== 'thumb' && !failed.value && remote.value?.startsWith('/media/') &&
    img.naturalWidth > 0 && img.naturalWidth < 200) quality.value = 'small';
}
function candidate(url: string) {
  const param = quality.value === 'upgrade' ? 'upgrade=1' : attempts.value ? 'retry=1' : '';
  return param ? url + (url.includes('?') ? '&' : '?') + param : url;
}
const source = computed(() => remote.value && !failed.value ? candidate(remote.value) : placeholder.value);
const placeholder = computed(() => props.theme === 'dark' ? '/poster-placeholder-dark.svg' : '/poster-placeholder.svg');
const highDensity = computed(() => {
  if (failed.value || props.size === 'hero' || !props.useSrcset || !remote.value?.startsWith('/media/')) return undefined;
  const high = posterSource(props.id, props.size === 'thumb' ? 'card' : 'hero', props.image, revision.value)!;
  return `${source.value} 1x, ${candidate(high)} 2x`;
});
function fail() {
  if (quality.value === 'upgrade') { quality.value = 'restored'; return; }
  failed.value = true; loaded.value = false;
}
</script>
<template><img class="poster" :class="{ 'poster-ready': loaded, 'poster-loading': !loaded && !failed && !!remote }" :src="source" :srcset="highDensity" :alt="`${title}海报`" :loading="priority ? 'eager' : 'lazy'" :fetchpriority="priority ? 'high' : 'auto'" decoding="async" @load="ready" @error="fail" /></template>

<style scoped>
.poster-loading {
  background: linear-gradient(155deg, var(--soft), color-mix(in srgb, var(--surface) 58%, var(--soft)));
}
</style>
