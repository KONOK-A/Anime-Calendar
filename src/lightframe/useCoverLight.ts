import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch, type Ref } from 'vue';
import { useAppState } from '../state';
import { useCoverRenderer } from './renderer';

type Photo = { element: HTMLImageElement; url: string };

export function useCoverLight(
  hero: Ref<HTMLElement | undefined>, selected: Readonly<Ref<string>>,
  active: Readonly<Ref<boolean>>, variant: 'weekly' | 'detail' = 'weekly',
) {
  const { appearance } = useAppState();
  const { enabled, whenReady, submit, fail } = useCoverRenderer();
  const focused = ref(document.hasFocus());
  const detail = variant === 'detail';
  const lit = ref(false);
  const layer = useTemplateRef<HTMLDivElement>('layer');
  const shade = useTemplateRef<HTMLCanvasElement>('shade');
  const sun = useTemplateRef<HTMLCanvasElement>('sun');
  const coating = useTemplateRef<HTMLCanvasElement>('coating');
  const cover = shallowRef<Photo>(), wash = shallowRef<Photo>();
  const image = computed(() => wash.value ?? cover.value);
  const running = computed(() => active.value && focused.value);
  function sync() {
    focused.value = document.hasFocus();
  }
  window.addEventListener('focus', sync);
  window.addEventListener('blur', sync);
  onBeforeUnmount(() => {
    window.removeEventListener('focus', sync);
    window.removeEventListener('blur', sync);
  });

  // Only sample a decoded image already on screen. A leaving slide may finish loading later.
  function onImageEvent(event: Event) {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.animeId !== selected.value || img.closest('[inert]')) return;
    const source = new URL(img.currentSrc || img.src, location.href);
    const valid = event.type === 'load' && source.origin === location.origin && !source.pathname.startsWith('/poster-placeholder');
    const photo = valid ? { element: img, url: source.href } : undefined;
    if (img.closest('.frame-wash')) wash.value = photo;
    else if (img.closest('.hero-poster, .detail-cover')) cover.value = photo;
  }
  watch(selected, () => {
    wash.value = cover.value = undefined;
    lit.value = false;
  }, { flush: 'sync' });

  watch(layer, (canvas, _, cleanup) => {
    if (!canvas || !hero.value) return;
    const stage = detail ? hero.value : hero.value.querySelector<HTMLElement>('.frame-visual-stage')!;
    const paper = stage.querySelector<HTMLElement>(detail ? '.detail-cover' : '.frame-poster-stage')!;
    const art = stage.querySelector<HTMLElement>(detail ? '.broadcast-edition' : '.frame-date-art')!;
    let frame = 0, timer = 0, revision = 0, disposed = false;
    let texture: Photo | undefined, previousLayout = '';
    let cancel: (() => void) | undefined;
    function schedule() {
      frame = requestAnimationFrame(() => {
        frame = 0;
        void render(revision).catch(fail);
      });
    }
    function request(resizing = false) {
      ++revision;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      if (!image.value) lit.value = false;
      if (!running.value || !image.value) return;
      // Stretch the existing exposure while dragging. The poster itself updates immediately.
      if (resizing && texture === image.value) timer = window.setTimeout(schedule, 90);
      // On the weekly page the poster often precedes the preferred wash by a
      // couple of frames. Avoid baking both. Detail uses the poster directly.
      else if (!detail && !wash.value && texture !== image.value) timer = window.setTimeout(schedule, 36);
      else schedule();
    }
    async function render(id: number) {
      const photo = image.value;
      if (!canvas || !photo || !running.value) return;
      const { element } = photo;
      if (!element.isConnected || !element.naturalWidth || element.currentSrc !== photo.url) return;
      await whenReady();
      if (disposed || id !== revision || !enabled.value || !running.value || element.currentSrc !== photo.url) return;
      // Offset geometry is independent of entrance animations and link hover.
      const width = canvas.offsetWidth, height = canvas.offsetHeight;
      if (!width || !height || !paper.offsetHeight) return;
      const cx = (detail ? 0 : stage.offsetLeft) + paper.offsetLeft + paper.offsetWidth / 2;
      const cy = (detail ? 0 : stage.offsetTop) + paper.offsetTop + paper.offsetHeight / 2;
      const dateScale = art.offsetWidth / 420;
      const print = coating.value?.closest<HTMLElement>('.detail-print, .frame-poster-image');
      if (!print?.offsetWidth || !print.offsetHeight) return;
      const layout = {
        width, height, dark: appearance.theme.value === 'dark', detail,
        sourceAspect: element.naturalWidth / element.naturalHeight,
        paper: [cx, cy, paper.offsetWidth, paper.offsetHeight],
        printSize: [print.offsetWidth, print.offsetHeight],
        orbit: detail
          ? [art.offsetLeft + art.offsetWidth / 2, height / 2, art.offsetWidth / 2]
          : [stage.offsetLeft + 270 * dateScale, stage.offsetTop + 146 * dateScale, 142 * dateScale],
      };
      const key = JSON.stringify(layout);
      if (texture === photo && key === previousLayout && lit.value) return;
      let bitmap: ImageBitmap | undefined;
      if (texture !== photo) {
        try {
          bitmap = await createImageBitmap(element, { resizeWidth: 384, resizeHeight: 528, resizeQuality: 'high' });
        } catch {
          // A failed decode belongs to this URL, not to the renderer or the next slide.
          if (wash.value === photo) wash.value = undefined;
          if (cover.value === photo) cover.value = undefined;
          return;
        }
      }
      if (disposed || id !== revision || !running.value || photo !== image.value || element.currentSrc !== photo.url) {
        bitmap?.close();
        return;
      }
      texture = photo;
      previousLayout = '';
      cancel = submit({ ...layout, bitmap }, data => {
        if (disposed || id !== revision || !running.value) return;
        const outputs = [[shade.value, data.shade], [sun.value, data.sun], [coating.value, data.coating]] as const;
        for (const [target, image] of outputs) {
          const output = target?.getContext('bitmaprenderer');
          if (!target || !output) return fail();
          target.width = image.width;
          target.height = image.height;
          output.transferFromImageBitmap(image);
        }
        previousLayout = key;
        lit.value = true;
      });
    }
    const resize = new ResizeObserver(() => request(true));
    for (const el of [canvas, stage, paper, art]) resize.observe(el);
    const stop = watch([image, running, appearance.theme], () => request(), { immediate: true });
    cleanup(() => {
      disposed = true;
      lit.value = false;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      stop();
      resize.disconnect();
      cancel?.();
    });
  }, { flush: 'post' });
  return { enabled, lit, running, onImageEvent };
}
