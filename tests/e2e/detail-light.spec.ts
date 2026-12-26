import { expect, test, type Page } from '@playwright/test';

async function localCovers(page: Page) {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.route(/\/api\/anime\/bgm(?:%3A|:)\d+$/, async route => {
    const detail = await (await route.fetch()).json();
    const color = detail.id === 'bgm:1' ? 'blue' : 'red';
    await route.fulfill({ json: { ...detail, image: '/print-' + color + '.svg' } });
  });
  await page.route('**/print-*.svg', route => {
    const fill = route.request().url().includes('blue') ? '#3259dc' : '#ba192c';
    return route.fulfill({ contentType: 'image/svg+xml', body:
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="${fill}"/></svg>` });
  });
}

test('详情首屏的海报、光照和线稿在窄桌面不遮挡交互，离开后释放线程', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await localCovers(page);
  await page.goto('/#/anime/bgm:1');
  const hero = page.locator('.detail-hero');
  await expect(hero).toHaveAttribute('data-lit', 'true');
  const film = hero.locator('.frame-image-sheen canvas');
  await expect(film).toHaveCSS('pointer-events', 'none');
  expect(await film.boundingBox()).toEqual(await hero.locator('.detail-cover img').boundingBox());
  const bounds = await hero.evaluate(el => {
    const box = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
    const art = box('.broadcast-geometry');
    return {
      gap: art.left - box('.detail-heading').right,
      free: el.getBoundingClientRect().right - art.right,
      dynamic: el.querySelector('.cover-sun')!.getAnimations().some(a => a.playState === 'running'),
    };
  });
  expect(bounds.gap).toBeGreaterThanOrEqual(12);
  expect(bounds.free).toBeGreaterThanOrEqual(0);
  expect(bounds.dynamic).toBe(true);
  await page.getByText('评分说明', { exact: true }).click();
  await expect(page.locator('.rating-explanation .detail-disclosure-copy')).toBeVisible();
  await hero.getByRole('button', { name: '查看播放平台' }).click();
  await expect(page.locator('.platforms-heading')).toBeFocused();
  await expect(hero).toHaveAttribute('data-motion', 'paused');
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(hero).toHaveAttribute('data-motion', 'running');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(hero.locator('.cover-light')).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(hero.locator('.detail-airing-summary')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('渲染过程中切页，旧任务不能写入新详情，退出时只关闭一次', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await localCovers(page);
  let created = 0, closed = 0;
  page.on('worker', worker => {
    created++;
    worker.once('close', () => { closed++; });
  });
  const first = page.waitForEvent('worker');
  await page.goto('/#/weekly');
  const owner = await first;
  await page.goto('/#/anime/bgm:1');
  const hero = page.locator('.detail-hero');
  await expect(hero.locator('.detail-cover img')).toHaveAttribute('src', '/print-blue.svg');
  await page.goto('/#/anime/bgm:2');
  await expect(hero.locator('.detail-cover img')).toHaveAttribute('src', '/print-red.svg');
  await expect(hero.locator('.cover-exposure.ready')).toBeVisible();
  const point = await hero.locator('.cover-sun').evaluate((canvas: HTMLCanvasElement) => {
    const probe = document.createElement('canvas');
    const ctx = probe.getContext('2d')!;
    ctx.drawImage(canvas, 0, 0, 100, 40);
    return Array.from(ctx.getImageData(95, 8, 1, 1).data);
  });
  expect(point[0]).toBeGreaterThan(point[2]);
  expect(created).toBe(1);
  expect(page.workers()[0]).toBe(owner);
  await page.goto('/#/search');
  await expect.poll(() => closed).toBe(1);
  expect(page.workers()).toHaveLength(0);
  expect(created).toBe(1);
});
