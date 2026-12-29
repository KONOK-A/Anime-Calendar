import { expect, test, type Page } from '@playwright/test';

async function holdResponse(page: Page, pattern: string, json?: unknown) {
  const gate = Promise.withResolvers<void>();
  const started = page.waitForRequest(pattern);
  await page.route(pattern, async route => {
    await gate.promise;
    if (json) await route.fulfill({ json });
    else await route.continue();
  }, { times: 1 });
  return { started, release: gate.resolve };
}

test('经过搜索打开季度里的作品时，目录未返回前不误报缺失', async ({ page }) => {
  await page.goto('/#/season/2026/4');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(4);
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '搜索全站作品' }).fill('星旅');
  const pending = await holdResponse(page, '**/api/catalog/items?*');
  try {
    await page.locator('.catalog-search-results').getByRole('link', { name: /星旅/ }).click();
    await pending.started;
    await expect(page.getByText('没有找到这部作品')).toHaveCount(0);
    await expect(page.locator('.detail-entry-loading')).toBeVisible();
  } finally { pending.release(); }
  await expect(page.getByRole('heading', { name: '星旅', exact: true })).toBeVisible();
});

async function nextPaint(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

for (const initial of [true, false]) {
  test(`${initial ? '初始季度' : '上一次详情'}的迟到响应不重置当前详情的阅读位置`, async ({ page }) => {
    const pending = await holdResponse(page, initial ? '**/api/catalog/season?*' : '**/api/catalog/items?*');
    const detail = '/#/anime/bgm:1';
    if (initial) await page.goto('/#/season/2026/4');
    else {
      await page.goto('/#/search');
      await expect(page.locator('#catalog-search')).toBeVisible();
      await page.goto(detail);
    }
    const request = await pending.started;
    if (!initial) {
      // On the second visit the quarter can supply the item before the first request finishes.
      await page.goto('/#/season/2026/4');
      await expect(page.locator('.catalog-page .anime-card')).toHaveCount(4);
    }
    await page.goto(detail);
    await expect(page.getByRole('heading', { name: '星旅', exact: true })).toBeVisible();
    await expect(page.locator('.cast-character').first()).toBeVisible();
    await nextPaint(page);
    const top = await page.evaluate(() => { scrollTo({ top: 300, behavior: 'instant' }); return scrollY; });
    expect(top).toBeGreaterThan(100);
    pending.release();
    await (await request.response())!.finished();
    await nextPaint(page);
    expect(await page.evaluate(() => scrollY)).toBe(top);
  });
}

for (const removed of [false, true]) {
  test(`缓存建议刷新后，键盘选择${removed ? '随候选消失而清除' : '跟随同一候选换位'}`, async ({ page }) => {
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const studio = { kind: 'studio', id: 12, label: '同名制作方' };
    const actor = { kind: 'actor', id: 12, label: '同名声优' };
    const cached = { available: true, items: [], total: 0, page: 1, suggestions: [studio, actor] };
    const pattern = '**/api/catalog/search?*';
    await page.route(pattern, route => route.fulfill({ json: cached }), { times: 1 });
    await page.goto('/#/search');
    const input = page.locator('#catalog-search');
    const options = page.getByRole('listbox', { name: '相关匹配' }).getByRole('option');
    await input.fill('同名');
    await expect(options).toHaveCount(2);
    await input.clear();
    await expect(options).toHaveCount(0);
    const pending = await holdResponse(page, pattern, { ...cached, suggestions: removed ? [studio] : [actor, studio] });
    try {
      await input.fill('同名');
      await pending.started;
      await input.press('ArrowUp');
      await expect(options.last()).toHaveAttribute('aria-selected', 'true');
    } finally { pending.release(); }
    if (removed) await expect(options).toHaveCount(1);
    else {
      await expect(options.first()).toContainText(actor.label);
      await expect(options.first()).toHaveAttribute('aria-selected', 'true');
    }
    await input.press('Enter');
    expect(errors).toEqual([]);
    if (removed) {
      await expect(input).not.toHaveAttribute('aria-activedescendant');
      await expect(input).toHaveValue('同名');
    } else await expect(page.locator('.discovery-chips').getByRole('button', { name: /移除.*同名声优/ })).toBeVisible();
  });
}
