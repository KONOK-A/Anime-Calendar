import { expect, test } from '@playwright/test';

const poster = (width = 800) => ({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="420"/>` });
test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
});

test('目录只为接近视区的卡片加载海报，首次补齐详情不重复取图，更新后使用新版本', async ({ page }) => {
  let firstDetail!: () => void, freshDetail!: () => void;
  const initial = new Promise<void>(resolve => { firstDetail = resolve; });
  const fresh = new Promise<void>(resolve => { freshDetail = resolve; });
  const requests: string[] = [];
  await page.route('**/media/posters/**', route => {
    requests.push(decodeURIComponent(route.request().url()));
    return route.fulfill(poster());
  });
  await page.route(/\/api\/anime\/bgm(?:%3A|:)1000(?:\?.*)?$/, async route => {
    const confirming = new URL(route.request().url()).searchParams.has('wait');
    const response = await route.fetch();
    await (confirming ? fresh : initial);
    await route.fulfill({ json: { ...await response.json(), adaptation: confirming ? '原创' : '小说改', revalidating: !confirming,
      image: confirming ? 'https://lain.bgm.tv/new.jpg' : 'https://lain.bgm.tv/before.jpg',
      detailFetchedAt: confirming ? '2026-10-29T04:00:00Z' : '2026-10-27T04:00:00Z' } });
  });
  const first = page.locator('[data-anime-id="bgm:1000"]');
  const last = page.locator('[data-anime-id="bgm:1023"]');
  const fetched = () => requests.filter(url => url.includes('bgm:1000/'));
  try {
    await page.goto('/#/season/2025/4');
    await expect(first.locator('img.poster-ready')).toBeVisible();
    await expect(last).toBeAttached();
    await expect(last.locator('img.poster')).toHaveCount(0);
    firstDetail();
    await expect(first.locator('.card-adaptation')).toHaveText('小说改');
    await expect(first.locator('img.poster')).toHaveAttribute('src', /\/card\?q=2$/);
    expect(fetched()).toHaveLength(1);
    freshDetail();
    await expect(first.locator('img.poster')).toHaveAttribute('src', /\/card\?v=2026-10-29[^&]+&q=2$/);
    await expect.poll(fetched).toHaveLength(2);
    await last.scrollIntoViewIfNeeded();
    await expect(last.locator('img.poster-ready')).toBeVisible();
    await first.scrollIntoViewIfNeeded();
    await expect(first.locator('img.poster-ready')).toBeVisible();
    expect(fetched()).toHaveLength(2);
  } finally { firstDetail(); freshDetail(); }
});

test('目录已成功加载的旧缩略图仅在可见时自动补清一次，正常大图不再请求', async ({ page }) => {
  const calls: string[] = [];
  await page.route('**/media/posters/**', route => {
    const url = decodeURIComponent(route.request().url());
    calls.push(url);
    const width = url.includes('bgm:1000/') && !url.includes('upgrade=1') ? 150 : 800;
    return route.fulfill(poster(width));
  });
  await page.goto('/#/season/2025/4');
  const image = page.locator('[data-anime-id="bgm:1000"] img.poster-ready');
  const natural = () => image.evaluate((img: HTMLImageElement) => img.naturalWidth);
  await expect(image).toBeVisible();
  expect(await natural()).toBeLessThan(200);
  await page.locator('[data-anime-id="bgm:1023"]').scrollIntoViewIfNeeded();
  await expect(image).not.toBeInViewport();
  await page.clock.fastForward(10_000);
  expect(calls.filter(url => url.includes('upgrade=1'))).toHaveLength(0);
  await image.scrollIntoViewIfNeeded();
  await expect(image).toBeInViewport();
  await page.clock.runFor(100);
  await page.clock.fastForward(2000);
  await expect.poll(natural).toBeGreaterThanOrEqual(400);
  await page.clock.fastForward(10_000);
  expect(calls.filter(url => url.includes('upgrade=1'))).toHaveLength(1);
});

test('已有改编类型的目录卡片独立获取评分，离屏期间不重试海报', async ({ page }) => {
  let posters = 0, details = 0;
  await page.route('**/api/catalog/season?*', async route => {
    const response = await route.fetch();
    const view = await response.json();
    for (const item of view.catalog.items) item.adaptation = null;
    await route.fulfill({ json: view });
  });
  await page.route(/\/api\/anime\/bgm(?:%3A|:)1000(?:\?.*)?$/, route => { details++; return route.continue(); });
  await page.route('**/media/posters/**', route => {
    if (decodeURIComponent(route.request().url()).includes('bgm:1000/') && ++posters === 1) return route.fulfill({ status: 504 });
    return route.fulfill(poster());
  });
  await page.goto('/#/season/2025/4');
  const card = page.locator('[data-anime-id="bgm:1000"]');
  await expect(card.locator('img.poster')).toHaveAttribute('src', /poster-placeholder/);
  await page.locator('[data-anime-id="bgm:1023"]').scrollIntoViewIfNeeded();
  await expect(card).not.toBeInViewport();
  await page.clock.runFor(2200);
  expect(posters).toBe(1);
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport();
  await expect(card.locator('img.poster-ready')).toHaveAttribute('src', /retry=1/);
  await expect(card.locator('.rating-badge')).toBeVisible();
  expect(posters).toBe(2);
  expect(details).toBe(0);
});
