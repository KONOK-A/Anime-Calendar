import { createApp, effectScope, nextTick, reactive, ref, shallowRef } from 'vue';
import { expect, it, onTestFinished, vi } from 'vitest';
import { appKey, type AppState } from '../src/state';
import { useSearchResults } from '../src/useSearchResults';

const first = { available: true, page: 1, total: 25, items: [], suggestions: [] };
type SearchState = Pick<AppState, 'favorites' | 'timezone' | 'status' | 'lastCatalogSearch' | 'searchDiscovery'>
  & { browse: Pick<AppState['browse'], 'search'> };

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const scope = effectScope();
  onTestFinished(() => { scope.stop(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const search = reactive({ page: 1, query: '星旅' });
  const term = ref(search.query), favorites = ref<string[]>([]);
  const searchDiscovery = vi.fn<AppState['searchDiscovery']>().mockResolvedValue(first);
  const app = createApp({});
  app.provide<SearchState>(appKey, {
    browse: { search }, favorites, timezone: ref('Asia/Shanghai'), status: ref(null),
    lastCatalogSearch: shallowRef(), searchDiscovery,
  });
  const results = app.runWithContext(() => scope.run(() => useSearchResults(term, ref(0), ref(), vi.fn()))!);
  return { ...results, scope, term, search, favorites, searchDiscovery };
}

it('翻页保留总数但不显示旧页，返回原页后忽略迟到的响应', async () => {
  const { search, searchDiscovery, result, page, pages, searching } = setup();
  await nextTick();
  expect(result.value).toBe(first);
  const late = Promise.withResolvers<typeof first>();
  searchDiscovery.mockReturnValueOnce(late.promise);
  search.page = 2;
  await nextTick();
  expect([page.value, pages.value]).toEqual([2, 3]);
  expect(result.value).toBeUndefined();
  expect(searching.value).toBe(true);
  search.page = 1;
  await nextTick();
  expect(searchDiscovery.mock.calls[1]![1].aborted).toBe(true);
  late.resolve({ ...first, page: 2 });
  await nextTick();
  expect(result.value).toBe(first);
  expect(searching.value).toBe(false);
});

it('仅隐藏收藏时响应收藏变动，离开搜索页会清掉待执行的输入请求', async () => {
  const { favorites, criteria, searchDiscovery, scope, term } = setup();
  favorites.value.push('bgm:1');
  await nextTick();
  expect(searchDiscovery).toHaveBeenCalledTimes(1);
  criteria.value.hideSaved = true;
  await nextTick();
  favorites.value.push('bgm:2');
  await nextTick();
  expect(searchDiscovery).toHaveBeenCalledTimes(3);
  expect(searchDiscovery.mock.calls[2]![2]).toBe(true);
  term.value = '改词';
  await nextTick();
  await vi.advanceTimersByTimeAsync(179);
  expect(searchDiscovery).toHaveBeenCalledTimes(3);
  scope.stop();
  await vi.advanceTimersByTimeAsync(1);
  expect(searchDiscovery).toHaveBeenCalledTimes(3);
});
