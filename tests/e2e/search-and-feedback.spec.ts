import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
});

test('保存记录的提示自动消失，焦点留在操作处', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.goto('/#/anime/bgm:1');
  const editor = page.getByRole('button', { name: '编辑追番记录', exact: true });
  await editor.click();
  const dialog = page.getByRole('dialog', { name: '编辑追番记录', exact: true });
  await dialog.getByLabel('已看集数', { exact: true }).fill('2');
  await dialog.getByRole('button', { name: '保存记录', exact: true }).click();
  const notice = page.locator('.notice');
  await expect(notice).toHaveText('已保存');
  await page.clock.fastForward(5_000);
  await expect(notice).toHaveCount(0, { timeout: 1_000 });
  await expect(editor).toBeFocused();
});

test('被聚焦的错误提示保留，移开焦点后仍可自动消失', async ({ page }) => {
  await page.route('**/api/refresh', route => route.fulfill({ status: 503, json: { error: '测试刷新错误' } }));
  await page.goto('/#/weekly');
  const refresh = page.getByRole('button', { name: '刷新数据', exact: true });
  await refresh.press('Enter');
  const notice = page.getByRole('alert').filter({ hasText: '测试刷新错误' });
  await expect(notice).toBeVisible();
  await page.clock.fastForward(5_000);
  await notice.getByRole('button', { name: '关闭提示', exact: true }).focus();
  await page.clock.fastForward(10_000);
  await expect(notice).toBeVisible();
  await refresh.focus();
  await page.clock.fastForward(9_000);
  await expect(notice).toHaveCount(0);
  await expect(refresh).toBeFocused();
});

test('周表和季度卡片复制完整展示片名，点击不进入详情', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#/weekly');
  for (const view of ['.weekly-grid', '.catalog-page']) {
    if (view === '.weekly-grid' && page.viewportSize()!.width < 1200) {
      await page.getByRole('button', { name: '星期一 10月26日', exact: true }).click();
    }
    if (view === '.catalog-page') await page.goto('/#/season/2026/4');
    const url = page.url();
    const card = page.locator(`${view} [data-anime-id="bgm:1"]`);
    const copy = card.getByRole('button', { name: '复制星旅片名', exact: true });
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await copy.click({ timeout: 1_500 });
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('星旅');
    await expect(page.locator('.notice')).toContainText('已复制片名');
    await expect(page).toHaveURL(url);
    await expect(card.getByRole('button', { name: '追番星旅', exact: true })).toBeEnabled();
  }
});

test('标题带装饰符的搜索在全站、季度和追番结果一致', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1","bgm:2"]'));
  for (const [route, label, selector] of [
    ['search', '搜索全站作品', '.catalog-search-results li'],
    ['season/2026/4', '搜索作品', '.catalog-page .anime-card'],
    ['favorites', '搜索追番作品', '.watch-library .watch-entry'],
  ]) {
    await page.goto('/#/' + route);
    if (route === 'favorites') await page.getByRole('button', { name: '全部作品', exact: true }).click();
    const input = page.getByRole('searchbox', { name: label, exact: true });
    await input.fill('星☆旅');
    const rows = page.locator(selector);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('星旅');
  }
});

test('从季度目录按原名查找历史作品，返回后保留搜索', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', request => requested.push(new URL(request.url()).pathname));
  await page.goto('/#/season/2026/4');
  await page.getByRole('searchbox', { name: '搜索作品', exact: true }).fill('ページ25');
  await expect(page.getByRole('heading', { name: '没有匹配的作品' })).toBeVisible();
  await page.getByRole('link', { name: '全站搜索', exact: true }).click({ timeout: 1_500 });
  const input = page.getByRole('searchbox', { name: '搜索全站作品' });
  await expect(input).toHaveValue('ページ25');
  const match = page.getByRole('link', { name: /历史分页样本25/ });
  await expect(match).toContainText('2025 年秋季');
  expect(requested).not.toContain('/api/catalog');
  expect(requested.filter(path => path === '/api/catalog/search')).toHaveLength(1);
  await match.click();
  await expect(page).toHaveURL(/#\/anime\/bgm:1024$/);
  await page.getByRole('link', { name: '返回搜索结果', exact: true }).click();
  await expect(input).toHaveValue('ページ25');
  await expect(match).toBeVisible();
});

test('首页快捷搜索、结果收藏和底部翻页不丢失入口，按需加载缩略图', async ({ page }) => {
  await page.goto('/#/weekly');
  await expect(page.getByRole('link', { name: '搜索全站作品' })).toBeVisible();
  await page.keyboard.press('Control+k');
  const input = page.getByRole('searchbox', { name: '搜索全站作品' });
  await expect(input).toBeVisible();
  await input.fill('历史分页样本');
  const rows = page.locator('.catalog-search-results li');
  await expect(rows).toHaveCount(12);
  await expect(rows.first().locator('img')).toBeVisible();
  const bookmark = rows.first().getByRole('button');
  await bookmark.click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/#\/search$/);
  await page.getByRole('navigation', { name: '底部搜索分页' }).getByRole('button', { name: '下一页' }).click();
  const top = page.getByRole('navigation', { name: '搜索结果分页' });
  await expect(top).toContainText('2 / 3');
  await expect(top).toBeInViewport();
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.getByRole('link', { name: '返回本周番表' }).click();
  await expect(page).toHaveURL(/#\/weekly$/);
});

test('全站搜索合并连续输入，只展示最新查询，结果可以翻页', async ({ page }) => {
  const queries: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/catalog/search?*', async route => {
    const query = new URL(route.request().url()).searchParams.get('q')!;
    queries.push(query);
    if (query === '星の旅') await held;
    await route.continue().catch(() => {});
  });
  await page.goto('/#/search');
  const input = page.getByRole('searchbox', { name: '搜索全站作品' });
  await input.fill('星の旅', { timeout: 1_500 });
  await expect.poll(() => queries).toEqual(['星の旅']);
  const cancelled = page.waitForEvent('requestfailed', request => new URL(request.url()).searchParams.get('q') === '星の旅');
  try {
    await input.fill('历史');
    await input.fill('历史分页');
    await input.fill('历史分页样本');
    await expect(page.getByRole('link', { name: /历史分页样本1\b/ })).toBeVisible();
    expect(queries).toEqual(['星の旅', '历史分页样本']);
    await cancelled;
  } finally { release(); }
  const pages = page.getByRole('navigation', { name: '搜索结果分页' });
  await expect(page.getByText('找到 25 部作品', { exact: true })).toBeVisible();
  await pages.getByRole('button', { name: '下一页' }).click();
  await expect(pages.getByRole('status', { name: '页码' })).toHaveText('2 / 3');
  await expect(page.getByRole('link', { name: /历史分页样本1\b/ })).toHaveCount(0);
});

test('桌面进入空全站搜索自动聚焦，季度与追番搜索支持清空按钮，手机提示条统一位于底栏上方', async ({ page, context }, info) => {
  await page.goto('/#/search');
  const globalInput = page.getByRole('searchbox', { name: '搜索全站作品' });
  if (info.project.name === 'desktop') await expect(globalInput).toBeFocused();

  await page.goto('/#/season/2026/4');
  const seasonInput = page.getByRole('searchbox', { name: '搜索作品', exact: true });
  await seasonInput.fill('星旅');
  const clearSeason = page.getByRole('button', { name: '清空搜索', exact: true });
  await expect(clearSeason).toBeVisible();
  await clearSeason.click();
  await expect(seasonInput).toHaveValue('');
  await expect(seasonInput).toBeFocused();

  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.goto('/#/favorites');
  await page.getByRole('button', { name: '全部作品', exact: true }).click();
  const watchInput = page.getByRole('searchbox', { name: '搜索追番作品', exact: true });
  await watchInput.fill('星旅');
  const clearWatch = page.getByRole('button', { name: '清空搜索', exact: true });
  await expect(clearWatch).toBeVisible();
  await clearWatch.click();
  await expect(watchInput).toHaveValue('');
  await expect(watchInput).toBeFocused();

  if (info.project.name === 'mobile') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/#/season/2026/4');
    await page.locator('[data-anime-id="bgm:1"]').getByRole('button', { name: '复制星旅片名', exact: true }).click();
    const notice = page.locator('.notice');
    await expect(notice).toBeVisible();
    const box = (await notice.boundingBox())!;
    expect(box.y).toBeGreaterThan(page.viewportSize()!.height / 2);
  }
});
