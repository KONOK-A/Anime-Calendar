<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { posterSource, type PosterSize } from '../poster-source';
const props = withDefaults(defineProps<{ id?: string; image?: string | null; revision?: string | null; size?: PosterSize; title: string; theme?: 'light' | 'dark'; priority?: boolean; active?: boolean }>(), { active: true });
const failed = ref(false), loaded = ref(false), attempts = ref(0);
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
const source = computed(() => remote.value && !failed.value ? `${remote.value}${attempts.value ? `${remote.value.includes('?') ? '&' : '?'}retry=1` : ''}` : placeholder.value);
const placeholder = computed(() => props.theme === 'dark' ? '/poster-placeholder-dark.svg' : '/poster-placeholder.svg');
const highDensity = computed(() => {
  if (failed.value || props.size === 'hero' || !remote.value?.startsWith('/media/')) return undefined;
  const high = posterSource(props.id, props.size === 'thumb' ? 'card' : 'hero', props.image, revision.value)!;
  return `${source.value} 1x, ${high}${attempts.value ? `${high.includes('?') ? '&' : '?'}retry=1` : ''} 2x`;
});
function fail() {
  failed.value = true; loaded.value = false;
}
</script>
<template><img class="poster" :class="{ 'poster-ready': loaded, 'poster-loading': !loaded && !failed && !!remote }" :src="source" :srcset="highDensity" :alt="`${title}海报`" :loading="priority ? 'eager' : 'lazy'" :fetchpriority="priority ? 'high' : 'auto'" decoding="async" @load="loaded = true" @error="fail" /></template>

<style scoped>
.poster-loading {
  background: linear-gradient(155deg, var(--soft), color-mix(in srgb, var(--surface) 58%, var(--soft)));
}
</style>
