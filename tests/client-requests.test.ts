import { afterEach, expect, it, vi } from 'vitest';
import { createCatalogClient } from '../src/catalog-client';
import { createCredits } from '../src/credits';
import { RequestScope } from '../src/requests';
import { catalogViewFixture } from './support/catalog-view-fixture';
import { normalizeCatalog } from '../server/normalize';
import { rawCatalog } from './fixtures';

afterEach(() => vi.unstubAllGlobals());

const url = '/api/catalog/season?season=2026-4';
const view = catalogViewFixture('http://localhost' + url, {
  ...normalizeCatalog(rawCatalog), schemaVersion: 1, activeIds: [],
  fetchedAt: { catalog: null, calendar: null }, overrides: { version: 1, active: [], events: [] },
});
const request = { url, scope: view.scope };
const previous = { schemaVersion: 1 as const, savedAt: Date.now(), etag: '"first"', data: view };

it('分开传输和旧服务器的完整警告都能还原为同一份状态，304 沿用已有缓存', async () => {
  const { fetchView } = createCatalogClient(new RequestScope(), () => []);
  const catalog = { ...view.catalog!, warnings: ['目录提示'] };
  for (const warnings of [['实时异常'], ['实时异常', '目录提示']]) {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...view, catalog, status: { ...view.status, warnings } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', fetch);
    const { data } = await fetchView(request, undefined, false);
    expect(data.status.warnings).toEqual(['实时异常', '目录提示']);
    expect(data.catalog?.warnings).toEqual(['目录提示']);
    expect((await fetchView(request, { ...previous, data }, false)).data).toBe(data);
  }
});

it('相同读取复用校验，强制刷新接管后旧请求收尾不会清掉新请求', async () => {
  const old = Promise.withResolvers<Response>(), fresh = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  vi.stubGlobal('fetch', fetch);
  const { fetchView } = createCatalogClient(new RequestScope(), () => []);
  const first = fetchView(request, previous, false);
  expect(fetchView(request, previous, false)).toBe(first);
  expect(fetch.mock.calls[0]![1].headers).toEqual({ Prefer: 'warnings=separate', 'if-none-match': previous.etag });
  const next = fetchView(request, previous, true);
  expect(fetch.mock.calls[1]![1].headers).toEqual({ Prefer: 'warnings=separate' });
  old.resolve(new Response(null, { status: 304 }));
  expect((await first).data).toBe(view);
  expect(fetchView(request, previous, false)).toBe(next);
  fresh.resolve(Response.json({ ...view, revision: 'second' }));
  expect((await next).data.revision).toBe('second');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('取消追番的分批请求时不影响同一目录的普通读取', async () => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    await Promise.resolve();
    init.signal?.throwIfAborted();
    return Response.json(view);
  });
  vi.stubGlobal('fetch', fetch);
  const { fetchView } = createCatalogClient(new RequestScope(), () => []);
  const batch = new AbortController();
  const first = fetchView(request, undefined, false);
  const second = fetchView(request, undefined, false, batch.signal);
  batch.abort();
  await expect(second).rejects.toThrow();
  await expect(first).resolves.toMatchObject({ data: view });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('切页取消配音资料的后台确认，不回写迟到的结果或误报加载失败', async () => {
  const scope = new RequestScope();
  const { credits, loadCredits, creditsLoading, creditsErrors } = createCredits(scope, () => true);
  const followUp = Promise.withResolvers<Response>();
  const data = { cast: [], staff: [], sources: {}, revalidating: true };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(data)).mockReturnValueOnce(followUp.promise);
  vi.stubGlobal('fetch', fetch);
  const task = loadCredits('bgm:1');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const [path, init] = fetch.mock.calls[1]!;
  expect(path).toBe('/api/anime/bgm%3A1/credits?wait=1');
  scope.cancelFollowUps();
  expect(init.signal.aborted).toBe(true);
  followUp.resolve(Response.json({ ...data, revalidating: false }));
  await task;
  expect(credits.get('bgm:1')).toEqual(data);
  expect(creditsLoading.size).toBe(0);
  expect(creditsErrors.size).toBe(0);
});
