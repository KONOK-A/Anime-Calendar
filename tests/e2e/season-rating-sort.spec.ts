import { expect, test, type Page } from '@playwright/test';
import type { SeasonRatings } from '../../shared/types';
test.beforeEach(async ({ page }) => { await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') }); });
// Other tests can warm this season in the shared server. Exercise cold and
// pre-upgrade responses independently of which test ran first.
async function withoutInlineScores(page: Page) {
  await page.route('**/api/catalog/season?season=2025-4', async route => {
    const view = await (await route.fetch()).json();
    delete view.cardRatings;
    return route.fulfill({ json: view });
  });
}

test('真实季度接口带回已缓存的作品分，进入详情仍取得完整评分来源', async ({ page }) => {
  await page.request.get('/api/anime/bgm:1000?wait=1');
  const requests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/ratings') requests.push(...url.searchParams.get('ids')!.split(','));
  });
  const view = page.waitForResponse('**/api/catalog/season?season=2025-4');
  await page.goto('/#/season/2025/4');
  const catalog = await (await view).json();
  expect(catalog.cardRatings['bgm:1000'].score).toBe(6.1);
  const first = page.locator('.catalog-page .anime-card').first();
  await expect(first.locator('.rating-badge-score')).toHaveText('6.1');
  await page.clock.runFor(300);
  expect(requests).not.toContain('bgm:1000');
  await first.locator('.anime-link').click();
  await expect(page.locator('.rating-panel [data-provider="bangumi"]')).toContainText('100 人评分');
});

test('季度卡片在海报和评分接口被阻塞时已显示目录分，仅后台补齐可见的旧分', async ({ page }) => {
  const batches: string[][] = [], gate = Promise.withResolvers<void>();
  const fetchedAt = '2026-10-29T04:00:00Z';
  await page.route('**/api/catalog/season?season=2025-4', async route => {
    const view = await (await route.fetch()).json();
    view.cardRatings = Object.fromEntries(view.catalog.items.map(({ id }: { id: string }) => [id, {
      score: id === 'bgm:1000' ? 8.6 : 7.1, refreshAt: id === 'bgm:1001' || id === 'bgm:1023' ? 0 : Date.parse(fetchedAt) + 86400_000,
    }]));
    return route.fulfill({ json: view });
  });
  await page.route('**/media/posters/**', async route => { await gate.promise; await route.continue().catch(() => {}); });
  await page.route('**/api/ratings?ids=*', async route => {
    const ids = new URL(route.request().url()).searchParams.get('ids')!.split(',');
    batches.push(ids);
    await gate.promise;
    await route.fulfill({ json: ids.map(id => ({
      id, score: 8.9, count: 1, fetchedAt,
      sources: [{ provider: 'bangumi', score: 8.9, maxScore: 10, votes: 50, url: 'https://bgm.tv/subject/' + id.slice(4), fetchedAt, status: 'ready' }],
    })) });
  });
  const cards = page.locator('.catalog-page .anime-card');
  try {
    await page.goto('/#/season/2025/4', { waitUntil: 'domcontentloaded' });
    await expect(cards.first().locator('.rating-badge-score')).toHaveText('8.6', { timeout: 2000 });
    await expect(cards.nth(1).locator('.rating-badge-score')).toHaveText('7.1');
    await expect.poll(() => batches).toEqual([['bgm:1001']]);
    await expect(cards.first().locator('img.poster-ready')).toHaveCount(0);
  } finally { gate.resolve(); }
  await expect(cards.nth(1).locator('.rating-badge-score')).toHaveText('8.9');
  await expect(cards.first().locator('.rating-badge-score')).toHaveText('8.6');
  expect(batches).toEqual([['bgm:1001']]);
});

test('季度首屏合并可见卡片请求，先显示缓存分，站点冷却期间不逐部轮询', async ({ page }) => {
  await withoutInlineScores(page);
  const batches: string[][] = [], singles: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/anime/') && path.endsWith('/ratings')) singles.push(path);
  });
  await page.route('**/api/ratings?ids=*', route => {
    const ids = new URL(route.request().url()).searchParams.get('ids')!.split(',');
    batches.push(ids);
    return route.fulfill({ json: ids.map(id => ({
      id, score: 8.4, count: 1, fetchedAt: '2026-10-29T04:00:00Z', retryAfterMs: 60_000,
      sources: [{ provider: 'bangumi', score: 8.4, maxScore: 10, votes: 100, url: 'https://bgm.tv/subject/' + id.slice(4), fetchedAt: '2026-10-29T04:00:00Z', status: 'ready' }],
    })) });
  });
  await page.goto('/#/season/2025/4');
  const card = page.locator('.catalog-page .anime-card').first();
  await expect(card.locator('.rating-badge-score')).toHaveText('8.4', { timeout: 2000 });
  await page.clock.fastForward(61_000);
  expect(singles).toEqual([]);
  expect(batches.length).toBeLessThanOrEqual(2);
  expect(batches.flat().length).toBeGreaterThan(1);
  expect(batches.flat().length).toBeLessThan(24);
  expect(new Set(batches.flat()).size).toBe(batches.flat().length);
});

test('季度评分：默认首播不额外取整季评分，切换后最高分从第二页进入第一页', async ({ page }) => {
  const requests: string[] = []; page.on('request', request => requests.push(new URL(request.url()).pathname));
  await page.goto('/#/season/2025/4');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(24);
  await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1000');
  expect(requests.filter(path => path === '/api/catalog/ratings')).toHaveLength(0);
  await page.getByRole('combobox', { name: '作品排序', exact: true }).selectOption('rating');
  const first = page.locator('.catalog-page .anime-card').first();
  await expect(first).toHaveAttribute('data-anime-id', 'bgm:1024'); await expect(first.locator('.card-rating .rating-badge-score')).toHaveText('9.9');
  await expect(page.locator('.catalog-results .section-heading')).toContainText('评分从高到低');
  await page.getByRole('navigation', { name: '作品分页', exact: true }).getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(1);
  await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1002');
  await page.getByRole('combobox', { name: '作品排序', exact: true }).selectOption('premiere');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(24); await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1000');
});

test('季度评分：等待和部分结果都保留首播列表，评分完整后再重排', async ({ page }) => {
  const season = '2025-4', fetchedAt = '2026-10-29T04:00:00Z';
  const ids = Array.from({ length: 25 }, (_, index) => `bgm:${1000 + index}`);
  const complete: SeasonRatings = {
    schemaVersion: 1, scope: { type: 'ratings', key: `ratings:${season}`, season },
    ids, total: ids.length, processed: ids.length, status: 'ready', updatedAt: fetchedAt,
    entries: ids.map(id => ({ id, rating: { score: id === 'bgm:1024' ? 9.9 : 6, total: 100, rank: null }, fetchedAt, error: null })),
  };
  const partial: SeasonRatings = {
    ...complete, entries: complete.entries.slice(-1), processed: 1, status: 'loading', updatedAt: null,
  };
  const progress = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  let calls = 0;
  await page.route(`**/api/catalog/ratings?season=${season}`, async route => {
    const first = ++calls === 1;
    await (first ? progress.promise : ready.promise);
    await route.fulfill({ json: first ? partial : complete });
  });
  const cards = page.locator('.catalog-page .anime-card');
  const results = page.locator('.catalog-results');
  try {
    await page.goto('/#/season/2025/4');
    await expect(cards).toHaveCount(24);
    await page.getByRole('combobox', { name: '作品排序' }).selectOption('rating');
    await expect.poll(() => calls).toBe(1);
    await expect(results).toContainText('正在加载评分');
    await expect(results).toContainText('评分加载中，暂按首播顺序');
    await expect(cards).toHaveCount(24);
    await expect(cards.first()).toHaveAttribute('data-anime-id', 'bgm:1000');
    await expect(cards.first()).toBeVisible();

    progress.resolve();
    await expect.poll(() => calls).toBe(2);
    await expect(cards).toHaveCount(24);
    await expect(cards.first()).toHaveAttribute('data-anime-id', 'bgm:1000');
    const search = page.getByRole('searchbox', { name: '搜索作品' });
    await search.fill('历史分页样本25别名');
    await expect(cards).toHaveCount(1);
    await expect(page.getByRole('link', { name: '查看历史分页样本25详情', exact: true })).toBeVisible();
    await search.fill('');
    await expect(cards.first()).toHaveAttribute('data-anime-id', 'bgm:1000');
  } finally {
    progress.resolve();
    ready.resolve();
  }
  await expect(cards).toHaveCount(24);
  await expect(cards.first()).toHaveAttribute('data-anime-id', 'bgm:1024');
  await expect(results).not.toContainText('评分加载中，暂按首播顺序');
});

test('季度评分：评分排序与搜索/类型筛选配合，详情返回和重载恢复排序与页码', async ({ page }) => {
  await page.goto('/#/season/2025/4'); await page.getByRole('combobox', { name: '作品排序' }).selectOption('rating');
  await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1024');
  await page.getByRole('searchbox', { name: '搜索作品' }).fill('历史分页样本25别名'); await expect(page.locator('.catalog-page .anime-card')).toHaveCount(1);
  await page.getByRole('combobox', { name: '作品类型' }).selectOption('web'); await expect(page.getByText('没有匹配的作品', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: '作品类型' }).selectOption('tv'); await page.getByRole('searchbox', { name: '搜索作品' }).fill('');
  await page.getByRole('navigation', { name: '作品分页', exact: true }).getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByRole('link', { name: '查看历史分页样本3详情', exact: true }).click();
  await page.getByRole('link', { name: '返回季度目录' }).click();
  await expect(page.getByRole('combobox', { name: '作品排序' })).toHaveValue('rating');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(1); await expect(page.locator('.catalog-page .anime-card')).toHaveAttribute('data-anime-id', 'bgm:1002');
  await page.reload(); await expect(page.getByRole('combobox', { name: '作品排序' })).toHaveValue('rating');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(1); await expect(page.locator('.catalog-page .anime-card')).toHaveAttribute('data-anime-id', 'bgm:1002');
});
test('季度评分：服务失败保留首播列表，快速切换季度不会显示旧排名', async ({ page }) => {
  await page.route('**/api/catalog/ratings?season=2025-4', route => route.fulfill({ status: 503, json: { error: '测试：评分暂不可用' } }));
  await page.goto('/#/season/2025/4'); await page.getByRole('combobox', { name: '作品排序' }).selectOption('rating');
  await expect(page.getByText('测试：评分暂不可用', { exact: true })).toBeVisible();
  const cards = page.locator('.catalog-page .anime-card');
  await expect(cards).toHaveCount(24);
  await expect(cards.first()).toHaveAttribute('data-anime-id', 'bgm:1000');
  await expect(cards.first()).toBeVisible();
  await expect(page.locator('.catalog-results')).toContainText('暂按首播顺序');
  await expect(page.locator('.catalog-results')).not.toContainText('评分加载中');
  await expect(page.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  const sort = page.getByRole('combobox', { name: '作品排序' });
  await sort.selectOption('premiere');
  await expect(cards).toHaveCount(24);
  await sort.selectOption('rating');
  await page.evaluate(() => { location.hash = '#/season/2026/4'; });
  await expect(page.getByRole('combobox', { name: '作品排序' })).toHaveValue('premiere');
  await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1');
});
test('季度评分：浅深主题及手机下拉与卡片不横向溢出，旧偏好默认首播', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('anime-calendar:browse:v1', JSON.stringify({ version: 1, seasons: { '2025-4': { query: '', type: '', page: 1, sort: 'invalid' } } })));
  await page.goto('/#/season/2025/4'); await expect(page.getByRole('combobox', { name: '作品排序' })).toHaveValue('premiere');
  for (const theme of ['light', 'dark']) {
    await page.getByRole('combobox', { name: '页面主题' }).selectOption(theme);
    await page.getByRole('combobox', { name: '作品排序' }).selectOption('rating');
    await expect(page.locator('.catalog-page .anime-card').first()).toHaveAttribute('data-anime-id', 'bgm:1024');
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', page.viewportSize()!.width);
    await page.getByRole('combobox', { name: '作品排序' }).focus(); await page.keyboard.press('Space');
    await expect(page.getByRole('option', { name: '评分从高到低', exact: true })).toBeVisible(); await page.keyboard.press('Escape');
  }
});
test('筛掉的卡片停止后台确认，重新显示时补齐评分', async ({ page }) => {
  await withoutInlineScores(page);
  const id = 'bgm:1000';
  let calls = 0, restored = false;
  await page.route('**/api/ratings?ids=*', route => {
    const ids = new URL(route.request().url()).searchParams.get('ids')!.split(',');
    if (ids.includes(id)) calls++;
    return route.fulfill({ json: ids.map(key => ({ id: key, score: null, count: 0, sources: [], fetchedAt: null,
      revalidating: key === id && !restored, ...(key === id && !restored ? { confirmAfterMs: 5000 } : {}) })) });
  });
  await page.goto('/#/season/2025/4');
  const card = page.locator('.catalog-page [data-anime-id="bgm:1000"]');
  await expect(card).toBeVisible();
  await expect.poll(() => calls).toBe(1);
  const search = page.getByRole('searchbox', { name: '搜索作品' });
  await search.fill('历史分页样本25别名');
  await expect(card).toHaveCount(0);
  await page.clock.runFor(10_000);
  expect(calls).toBe(1);
  restored = true;
  await search.fill('');
  await expect(card).toBeVisible();
  await expect.poll(() => calls).toBe(2);
});
