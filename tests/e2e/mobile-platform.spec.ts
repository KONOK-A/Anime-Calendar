import { expect, test } from '@playwright/test';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test('触控记录一集后，反馈结束会恢复按钮的普通样式', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.goto('/#/favorites');
  await page.getByRole('button', { name: '全部作品', exact: true }).tap();
  const card = page.locator('.watch-entry[data-anime-id="bgm:1"]');
  const record = card.getByRole('button', { name: '为星旅记录一集' });
  await record.tap();
  await expect(card.getByText('已看 1 集', { exact: true })).toBeVisible();
  await expect(record).toHaveText('+1 集');
  await expect(record).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('触控横屏时，顶栏、底栏和结果区避开左右安全区', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto('/#/season/2026/4');
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-area-left', '44px');
    document.documentElement.style.setProperty('--safe-area-right', '44px');
  });
  const brand = page.getByRole('link', { name: '番时记首页' });
  const nav = page.getByRole('navigation', { name: '主导航', exact: true });
  await expect(nav.locator('.nav-count')).toHaveText('1');
  const refresh = page.getByRole('button', { name: '刷新数据', exact: true });
  const search = page.getByRole('searchbox', { name: '搜索作品' });
  for (const [width, height] of [[844, 390], [901, 430], [932, 430]] as const) {
    await page.setViewportSize({ width, height });
    for (const target of [brand, nav, refresh, search]) {
      await expect(target).toBeVisible();
      const box = (await target.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(width - 44);
    }
  }
  await search.tap();
  await expect(search).toBeFocused();
  await search.fill('星旅别名');
  await expect(page.getByRole('link', { name: '查看星旅详情', exact: true })).toBeVisible();
});

test('触控平板与手机满足热区、无横向溢出、封面加载中不露出暂无封面占位图', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  let releasePoster!: () => void;
  const posterPending = new Promise<void>(resolve => { releasePoster = resolve; });
  await page.route('**/media/posters/*/hero*', async route => {
    await posterPending;
    await route.fulfill({ status: 404 });
  });

  await page.setViewportSize({ width: 768, height: 1024 });
  // The intentionally held hero image can delay window.load until releasePoster().
  await page.goto('/#/weekly', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: '本周番表', exact: false })).toBeVisible();

  const heroPoster = page.locator('.hero-poster img.poster');
  await expect(heroPoster).toHaveClass(/poster-loading/);
  const loadingBg = await heroPoster.evaluate(el => getComputedStyle(el).backgroundImage);
  expect(loadingBg).not.toContain('poster-placeholder');
  releasePoster();
  await page.waitForLoadState('load');
  await expect(heroPoster).toHaveAttribute('src', '/poster-placeholder.svg');

  const tabletMetrics = await page.evaluate(() => {
    const h = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().height;
    const saveAfter = getComputedStyle(document.querySelector('.lightframe-schedule .save-card')!, '::after');
    return {
      tz: h('.toolbar-controls .timezone-control'),
      theme: h('.toolbar-controls .theme-control'),
      refresh: h('.toolbar-controls .refresh-button'),
      help: h('.schedule-help summary'),
      saveAfterContent: saveAfter.content,
      overscroll: getComputedStyle(document.querySelector('.data-source-body')!).overscrollBehavior,
    };
  });
  expect(tabletMetrics.tz).toBeGreaterThanOrEqual(44);
  expect(tabletMetrics.theme).toBeGreaterThanOrEqual(44);
  expect(tabletMetrics.refresh).toBeGreaterThanOrEqual(44);
  expect(tabletMetrics.help).toBeGreaterThanOrEqual(44);
  expect(tabletMetrics.saveAfterContent).not.toBe('none');
  expect(tabletMetrics.overscroll).toBe('contain');

  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    expect(overflow, `${width}px 触控顶栏无横向溢出`).toBe(false);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/season/2026/4');
  // Check the layout hit area immediately. A fractional page translation can
  // round the two edges of the visual rectangle in opposite directions.
  const searchLink = page.locator('.catalog-search-link');
  expect(await searchLink.evaluate(el => el.offsetHeight)).toBeGreaterThanOrEqual(44);
  await expect(page.locator('.page-view:has(.catalog-page)')).not.toHaveClass(/page-enter/);
  const searchLinkHeight = await searchLink.evaluate(el => el.getBoundingClientRect().height);
  expect(searchLinkHeight).toBeGreaterThanOrEqual(44);
});
