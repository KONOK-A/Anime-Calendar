import { expect, test } from '@playwright/test';

test.use({ launchOptions: { args: ['--disable-gpu', '--disable-software-rasterizer'] } });
test.beforeEach(async ({ page }) => {
  // Match the fixture's broadcast day even when the real calendar is empty.
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
});

test('没有 WebGL 2 时使用原有渐变，番表仍可操作', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  expect(await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'))).toBe(false);
  expect(await page.evaluate(() => !!new OffscreenCanvas(4, 4).getContext('webgl2'))).toBe(false);
  await page.goto('/#/weekly');
  await expect(page.locator('.ambient-backdrop canvas')).toHaveCount(0);
  expect(page.workers()).toHaveLength(0);
  await expect(page.locator('.ambient-light.blue')).toBeVisible();
  await page.locator('.frame-title-link').click();
  await expect(page.locator('.detail-hero')).toBeVisible();
});

test('已加载海报但缺少 WebGL 时保留背景图和原生链接', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.route(/\/api\/anime\/bgm(?:%3A|:)\d+$/, async route => {
    const detail = await (await route.fetch()).json();
    await route.fulfill({ json: { ...detail, image: '/printed-cover.svg' } });
  });
  await page.route('**/printed-cover.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="560"><rect fill="#59739a" width="400" height="560"/></svg>',
  }));
  await page.goto('/#/weekly');
  const hero = page.getByRole('region', { name: '今日作品', exact: true });
  await expect(hero.locator('.frame-wash img')).toBeVisible();
  await expect.poll(() => hero.locator('.hero-poster img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(400);
  await expect(hero.locator('.cover-light')).toHaveCount(0);
  await expect(hero).toHaveAttribute('data-lit', 'false');
  await expect.poll(() => page.workers().length).toBe(0);
  await hero.getByRole('link', { name: '打开今日作品详情' }).click();
  await expect(page.locator('.detail-hero')).toBeVisible();
});
