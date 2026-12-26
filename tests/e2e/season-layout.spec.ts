import { expect, test } from '@playwright/test';
import { useCatalogFixture } from '../support/catalog-view-fixture';

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
});

test('目录在小屏中保留完整日期，片名和复制入口互不遮挡', async ({ page }) => {
  const catalog = await (await page.request.get('/api/catalog')).json();
  const sample = catalog.items.find((item: { id: string }) => item.id === 'bgm:5');
  Object.assign(sample, { type: 'web', title: '网络先行作品'.repeat(10), originalTitle: 'Original'.repeat(24) });
  await useCatalogFixture(page, catalog);
  await page.setViewportSize({ width: 320, height: 790 });
  await page.goto('/#/season/2026/4');
  const card = page.locator('.catalog-page .anime-card').filter({ hasText: '网络先行作品' });
  await expect(card.locator('.card-type')).toHaveText('WEB');
  await expect(card.locator('.card-adaptation')).toHaveText('小说改');
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 790 });
    const layout = await card.evaluate(el => {
      const box = (s: string) => el.querySelector(s)!.getBoundingClientRect();
      const tags = box('.card-tags'), date = box('.card-begin'), type = box('.card-type');
      return {
        split: Math.abs(type.top - date.top),
        within: date.right <= tags.right + 1 && date.left >= box('.card-adaptation').right,
        titleClear: box('h3').right <= box('.copy-title-button').left,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    expect(layout).toEqual({ split: 0, within: true, titleClear: true, overflow: 0 });
  }
});

test('窄桌面目录可在一行操作时间、搜索和排序，不启动海报渲染线程', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/#/season/2025/4');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(24);
  const toolbar = page.locator('.season-toolbar');
  const bounds = await toolbar.evaluate(el => [...el.querySelectorAll('.catalog-picker,.search-field')].map(node => {
    const box = node.getBoundingClientRect();
    return { top: box.top, left: box.left, right: box.right };
  }));
  expect(bounds).toHaveLength(5);
  for (const [i, item] of bounds.entries()) {
    expect(Math.abs(item.top - bounds[0].top)).toBeLessThanOrEqual(1);
    if (i) expect(item.left).toBeGreaterThanOrEqual(bounds[i - 1].right);
  }
  expect(page.workers()).toHaveLength(0);
  await expect(page.locator('.catalog-page canvas')).toHaveCount(0);
});

test('季度月份可用键盘直达，切季后焦点、筛选和页码仍归对应季度', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto('/#/season/2025/4');
  const rail = page.getByRole('navigation', { name: '同年季度' });
  const pager = page.getByRole('navigation', { name: '顶部作品分页' });
  await pager.getByRole('button', { name: '下一页' }).click();
  const spring = rail.getByRole('link', { name: /春季/ });
  const autumn = rail.getByRole('link', { name: /秋季/ });
  await spring.press('Enter');
  await expect(page).toHaveURL(/#\/season\/2025\/2$/);
  await expect(spring).toBeFocused();
  await expect(spring).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('combobox', { name: '季度', exact: true })).toHaveValue('2');
  await page.getByRole('searchbox').fill('春季搜索');
  await autumn.press('Enter');
  await expect(autumn).toBeFocused();
  await expect(pager.getByRole('status')).toHaveText('2 / 2');
  await expect(page.getByRole('searchbox')).toHaveValue('');
  await spring.click();
  await expect(page.getByRole('searchbox')).toHaveValue('春季搜索');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(768);
});

test('收起筛选后仍能核对生效条件，重置后恢复作品列表', async ({ page }) => {
  await page.goto('/#/season/2026/4');
  const toggle = page.getByRole('button', { name: '更多筛选' });
  const meta = page.locator('.catalog-result-meta');
  await toggle.click();
  await page.getByRole('button', { name: '连载中', exact: true }).click();
  await page.getByRole('button', { name: '小说改', exact: true }).click();
  await page.getByRole('checkbox', { name: '隐藏已收藏' }).check();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(meta).toContainText('找到 1 部作品');
  await expect(meta).toContainText('连载中 · 小说改 · 隐藏已收藏');
  await expect(meta).toBeVisible();
  await toggle.click();
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await page.getByRole('button', { name: '收起', exact: true }).click();
  await expect(meta).toBeHidden();
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(4);
});
