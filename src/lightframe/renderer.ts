import { computed, inject, onBeforeUnmount, provide, ref, watch, type InjectionKey, type Ref } from 'vue';
import type { Exposure, Frame } from './cover.worker';

const desktop = '(min-width:1024px) and (hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference)';
const key: InjectionKey<ReturnType<typeof createRenderer>> = Symbol('cover renderer');

// The two pages share a single WebGL context. The worker owns no DOM or route state.
function createRenderer(page: Readonly<Ref<string>>) {
  const media = matchMedia(desktop);
  const supported = ref(media.matches), failed = ref(false);
  const enabled = computed(() => supported.value && !failed.value && (page.value === 'weekly' || page.value === 'detail'));
  const sync = () => { supported.value = media.matches; };
  let worker: Worker | undefined;
  let serial = 0;
  let pending: { id: number; present?: (data: Exposure) => void; done: Promise<void>; finish: () => void } | undefined;

  function release() {
    pending?.finish();
    pending = undefined;
    if (worker) {
      worker.onerror = worker.onmessage = null;
      worker.terminate();
    }
    worker = undefined;
  }
  function fail() { failed.value = true; }
  function receive({ data }: MessageEvent<Exposure | null>) {
    if (!data) return fail();
    try {
      if (pending?.id !== data.id) return;
      const { present, finish } = pending;
      pending = undefined;
      finish();
      present?.(data);
    } catch {
      fail();
    } finally {
      data.shade.close();
      data.sun.close();
      data.coating.close();
    }
  }
  function submit(frame: Omit<Frame, 'id'>, present: (data: Exposure) => void) {
    if (!worker) throw Error('Cover renderer is not active');
    const id = ++serial;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    pending = { id, present, done, finish };
    worker.postMessage({ ...frame, id }, frame.bitmap ? [frame.bitmap] : []);
    return () => { if (pending?.id === id) pending.present = undefined; };
  }
  async function whenReady() {
    // Wait before creating a bitmap. On wake-up only the current revision can
    // submit, even if several slides changed during shader initialization.
    if (worker) return pending?.done;
    const WorkerClass = (await import('./cover.worker?worker&inline')).default;
    if (!enabled.value || worker) return pending?.done;
    worker = new WorkerClass();
    worker.onerror = fail;
    worker.onmessage = receive;
  }
  media.addEventListener('change', sync);
  // Drop the previous view's callback before its DOM is removed. WebGL can stay warm
  // across a weekly/detail handoff, but cannot outlive the last supported route.
  watch(page, () => { if (pending) pending.present = undefined; }, { flush: 'sync' });
  watch(enabled, on => { if (!on) release(); }, { flush: 'sync' });
  onBeforeUnmount(() => {
    supported.value = false;
    media.removeEventListener('change', sync);
    release();
  });
  return { enabled, whenReady, submit, fail };
}

export function provideCoverRenderer(page: Readonly<Ref<string>>) {
  provide(key, createRenderer(page));
}
export function useCoverRenderer() {
  return inject(key)!;
}
