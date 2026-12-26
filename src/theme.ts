import { computed, onUnmounted, ref, watch } from 'vue';
import { readThemePreference, resolveTheme, type ThemePreference } from './presentation';

export function useTheme(notify: (text: string) => void) {
  const preference = ref(readThemePreference(document.documentElement.dataset.themePreference ?? null));
  const media = window.matchMedia('(prefers-color-scheme: dark)'), reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const systemDark = ref(media.matches), reducedMotion = ref(reduced.matches);
  const theme = computed(() => resolveTheme(preference.value, systemDark.value));
  const updateSystem = () => { systemDark.value = media.matches; }, updateMotion = () => { reducedMotion.value = reduced.matches; };
  media.addEventListener('change', updateSystem); reduced.addEventListener('change', updateMotion);
  watch(theme, (value, old, cleanup) => {
    const root = document.documentElement;
    if (old && !reducedMotion.value) {
      // Apply the palette in one paint instead of starting hundreds of per-card transitions.
      root.toggleAttribute('data-switching-theme', true);
      const restore = () => root.removeAttribute('data-switching-theme');
      let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore); });
      cleanup(() => { cancelAnimationFrame(frame); restore(); });
    }
    root.dataset.theme = value;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', value === 'dark' ? '#11182B' : '#F4F6FD');
  }, { immediate: true, flush: 'sync' });
  function setTheme(value: ThemePreference) {
    preference.value = value; document.documentElement.dataset.themePreference = value;
    try { window.localStorage.setItem('anime-calendar:theme', value); }
    catch { notify('主题已切换，但保存失败'); }
  }
  onUnmounted(() => { media.removeEventListener('change', updateSystem); reduced.removeEventListener('change', updateMotion); });
  return { preference, theme, reducedMotion, setTheme };
}
