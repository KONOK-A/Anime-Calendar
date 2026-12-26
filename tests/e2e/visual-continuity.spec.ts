import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('全站搜索只高亮一个入口，打开详情再返回仍能回到原来的分区', async ({ page }) => {
  await page.goto('/#/favorites');
  const header = page.locator('.site-header');
  const selected = header.locator('a[aria-current]');
  const search = header.getByRole('link', { name: '搜索全站作品' });
  await expect(selected).toHaveAttribute('href', '#/favorites');
  await search.click();
  await expect(selected).toHaveCount(1);
  await expect(search).toHaveAttribute('aria-current', 'page');
  await page.getByRole('searchbox', { name: '搜索全站作品' }).fill('星旅');
  await page.getByRole('link', { name: /星旅/ }).click();
  await expect(page.locator('.detail-hero')).toBeVisible();
  await expect(selected).toHaveAttribute('href', '#/search');
  await page.getByRole('link', { name: '返回搜索结果' }).click();
  await expect(page.getByRole('searchbox')).toHaveValue('星旅');
  await page.getByRole('link', { name: '返回我的追番' }).click();
  await expect(selected).toHaveAttribute('href', '#/favorites');
});

test('极长片名和原名不挤走季度、类型、收藏或下一个搜索结果', async ({ page }) => {
  const title = '异世界的超长标题与漫长的夏天'.repeat(10);
  const original = 'LongOriginalTitle'.repeat(18);
  await page.route('**/api/catalog/search?*', async route => {
    const data = await (await route.fetch()).json();
    Object.assign(data.items[0], { title, originalTitle: original });
    await route.fulfill({ json: data });
  });
  await page.goto('/#/search');
  const input = page.getByRole('searchbox');
  await input.fill('历史分页样本');
  const results = page.locator('.catalog-search-results li');
  await expect(results).toHaveCount(12);
  const row = results.first();
  await expect(row.getByRole('link')).toContainText(title);
  await expect(row).toContainText(original);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    const size = await row.evaluate(el => {
      const box = (s: string) => el.querySelector(s)!.getBoundingClientRect();
      return {
        height: el.getBoundingClientRect().height,
        clear: box('.catalog-search-context').right <= box('button').left,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    expect(size.height).toBeLessThanOrEqual(170);
    expect(size.clear).toBe(true);
    expect(size.overflow).toBe(0);
  }
  await expect(row.getByRole('link')).toHaveAttribute('title', `${title} / ${original}`);
  await row.getByRole('button').click();
  await expect(row.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/#\/search$/);
});

test('深色搜索区分请求失败和零结果，重试保留关键词，重新搜索回到输入框', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.route('**/api/catalog/search?*', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto('/#/search');
  const input = page.getByRole('searchbox');
  const empty = page.getByRole('heading', { name: '没有找到匹配的作品' });
  await input.fill('查无此番样本');
  const error = page.locator('.catalog-search-page').getByRole('alert');
  await expect(error).toContainText('搜索失败');
  await expect(empty).toHaveCount(0);
  await error.getByRole('button', { name: '重试' }).click();
  await expect(empty).toBeVisible();
  await expect(error).toHaveCount(0);
  await expect(input).toHaveValue('查无此番样本');
  await expect(page.getByText('找到 0 部作品')).not.toBeVisible();
  await page.getByRole('button', { name: '重新搜索' }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('');
  await input.fill('星旅');
  await expect(page.getByRole('link', { name: /星旅/ })).toBeVisible();
});

test('平板的进度提示不覆盖备份操作，撤销与关闭都有完整热区', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.goto('/#/favorites');
  await page.getByRole('button', { name: '全部作品', exact: true }).click();
  await page.getByRole('button', { name: '为星旅记录一集' }).click();
  const toast = page.locator('.notice');
  await expect(toast).toContainText('已看 1 集');
  const geometry = await toast.evaluate(el => {
    const box = el.getBoundingClientRect();
    const backup = document.querySelector('.watch-backup')!.getBoundingClientRect();
    const nav = document.querySelector('.main-nav')!.getBoundingClientRect();
    return {
      clear: box.top >= backup.bottom && box.bottom < nav.top,
      targets: [...el.querySelectorAll('button')].map(btn => Math.min(btn.offsetWidth, btn.offsetHeight)),
    };
  });
  expect(geometry.clear).toBe(true);
  expect(Math.min(...geometry.targets)).toBeGreaterThanOrEqual(44);
  await toast.getByRole('button', { name: '撤销' }).click();
  await expect(page.locator('.watch-entry-progress')).toContainText('未记录进度');
});
