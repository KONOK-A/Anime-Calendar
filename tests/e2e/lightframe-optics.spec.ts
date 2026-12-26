import { expect, test } from '@playwright/test';
import { useCatalogFixture } from '../support/catalog-view-fixture';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
});

test('首页保留线稿日期和弧线，封面清晰，柔光复用原有图片', async ({ page }) => {
  await page.route(/\/api\/anime\/bgm(?:%3A|:)\d+$/, async route => {
    const detail = await (await route.fetch()).json();
    await route.fulfill({ json: { ...detail, image: '/poster-light.svg' } });
  });
  await page.route('**/poster-light.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="560"><path fill="#456" d="M0 0h400v560H0z"/><circle fill="#fff" cx="200" cy="250" r="100"/></svg>',
  }));
  await page.goto('/#/weekly');
  const hero = page.locator('.frame-hero');
  const date = hero.locator('.frame-date-number');
  await expect(date).toBeVisible();
  await expect(date).toHaveCSS('fill', 'none');
  await expect(date).not.toHaveCSS('stroke', 'none');
  await expect(hero.locator('.frame-date-trace')).toBeVisible();
  await expect(hero.locator('.frame-date-rule')).toHaveCSS('display', 'inline');
  await expect(page.locator('.ambient-backdrop canvas')).toHaveCount(0);
  await expect(hero.locator('.frame-wash img')).toBeAttached();
  const cover = hero.locator('.hero-poster img');
  await expect(cover).toBeVisible();
  await expect(cover).toHaveAttribute('src', '/poster-light.svg');
  await expect(hero.locator('.frame-wash img')).toHaveAttribute('src', '/poster-light.svg');
  await expect(hero.locator('.frame-wash img')).toHaveCSS('filter', /blur\(/);
  await expect(cover).toHaveCSS('filter', 'none');
  await expect(hero.locator('.frame-wash-window')).toHaveCSS('pointer-events', 'none');
  await hero.locator('.broadcast-date').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const box = await date.boundingBox();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(date).toHaveCSS('fill', 'none');
  expect(await date.boundingBox()).toEqual(box);
  await expect(hero).toHaveAttribute('data-lit', 'true');
  expect(page.workers()).toHaveLength(1);
  const [renderer] = page.workers();
  await hero.locator('.frame-title-link').click();
  await expect(page.locator('.detail-hero .broadcast-geometry')).toBeVisible();
  await expect(page.locator('.detail-hero .detail-image-wash')).toHaveCSS('pointer-events', 'none');
  await expect(page.locator('.detail-cover img')).toHaveCSS('filter', 'none');
  await expect(page.locator('.detail-hero')).toHaveAttribute('data-lit', 'true');
  await expect(page.locator('.detail-print .frame-image-sheen canvas')).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  expect(page.workers()[0]).toBe(renderer);
  const closed = new Promise<void>(resolve => renderer.once('close', () => resolve()));
  await page.getByRole('link', { name: '季度目录', exact: true }).click();
  await closed;
  expect(page.workers()).toHaveLength(0);
});

test('光影跟随窗口焦点，减少动态时保持静止', async ({ page }) => {
  await page.goto('/#/weekly');
  const sky = page.locator('.ambient-backdrop');
  await expect(sky).toHaveAttribute('data-motion', 'running');
  const session = await page.context().newCDPSession(page);
  const other = await page.context().newPage();
  try {
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await other.bringToFront();
    await expect(sky).toHaveAttribute('data-motion', 'paused');
    await page.bringToFront();
    await expect(sky).toHaveAttribute('data-motion', 'running');
  } finally {
    await other.close();
    await session.detach();
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(sky).toHaveAttribute('data-motion', 'paused');
  await expect(page.locator('.ambient-light.blue')).toHaveCSS('animation-name', 'none');
});

test('网格只读取一次当前卡片的位置，滚动、触摸和批量选择不留下高光', async ({ page }) => {
  await page.goto('/#/season/2025/4');
  const posters = page.locator('.poster-grid .lightframe-poster');
  const first = posters.first();
  await expect(first).toBeVisible();
  const reads = await first.evaluate(async el => {
    const box = el.getBoundingClientRect();
    const rect = el.getBoundingClientRect.bind(el);
    let calls = 0;
    el.getBoundingClientRect = () => { calls++; return rect(); };
    for (let dx = 6; dx >= 4; dx--) {
      el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.right - dx, clientY: box.top + 78, pointerType: 'mouse' }));
    }
    await new Promise(requestAnimationFrame);
    el.getBoundingClientRect = rect;
    return calls;
  });
  expect(reads).toBe(1);
  const lit = page.locator('.anime-card[data-pointer],.card-edge-glow[data-near]');
  await expect(lit).toHaveCount(1);
  const poster = first.locator('.poster-frame');
  await expect(poster).toHaveCSS('transition-duration', '0s');
  expect(await poster.evaluate(el => Number.parseFloat(el.style.getPropertyValue('--tilt-y')))).toBeGreaterThan(.5);
  await page.evaluate(() => window.scrollBy({ top: 60, behavior: 'instant' }));
  await expect(lit).toHaveCount(0);
  await expect(poster).not.toHaveCSS('transition-duration', '0s');
  expect(await poster.evaluate(el => el.style.getPropertyValue('--tilt-y'))).toBe('');
  await first.dispatchEvent('pointermove', { pointerType: 'touch', clientX: 54, clientY: 500 });
  await expect(lit).toHaveCount(0);
  for (const idx of [0, 1]) await posters.nth(idx).locator('.save-card').click();
  await page.goto('/#/favorites');
  await page.getByRole('button', { name: '全部作品', exact: true }).click();
  const works = page.locator('.watch-library .watch-entry');
  await works.first().locator('.watch-selection input').check();
  await works.nth(1).hover({ position: { x: 4, y: 72 } });
  await expect(lit).toHaveCount(0);
  await works.first().locator('.watch-selection input').uncheck();
  await works.nth(1).hover({ position: { x: 4, y: 72 } });
  await expect(works.nth(1)).not.toHaveAttribute('data-pointer', 'active');
});

test('换主题不让整个目录逐卡过渡，换色结束后保留原来的悬停反馈', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/#/season/2025/4');
  const first = page.locator('.poster-grid .lightframe-poster').first();
  await expect(first).toBeVisible();
  const before = await first.evaluate(el => getComputedStyle(el).borderColor);
  const transitions = await page.evaluate(async () => {
    const grid = document.querySelector('.poster-grid')!;
    const theme = document.querySelector<HTMLSelectElement>('.theme-control select')!;
    theme.value = 'dark';
    theme.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(requestAnimationFrame);
    return grid.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition &&
      /color|shadow/.test(a.transitionProperty)).length;
  });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(transitions).toBe(0);
  await expect(first).not.toHaveCSS('border-color', before);
  await expect.poll(() => first.evaluate(el => getComputedStyle(el).transitionProperty)).toContain('border-color');
  await first.hover({ position: { x: 10, y: 110 } });
  await expect(first).toHaveAttribute('data-pointer', 'active');
  await page.locator('.theme-control select').selectOption('system');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('滚动经过卡片时不逐张播放悬停过渡，停下后恢复并能直接打开详情', async ({ page }) => {
  await page.goto('/#/season/2025/4');
  const card = page.locator('.poster-grid .lightframe-poster').first();
  await expect(card).toBeVisible();
  await expect(card).not.toHaveCSS('transition-duration', '0s');
  const during = await card.evaluate(el => new Promise<string[]>(resolve => {
    window.addEventListener('scroll', () => {
      resolve([el, el.querySelector('.copy-title-button')!].map(node => getComputedStyle(node).transitionDuration));
    }, { once: true });
    window.scrollBy({ top: 200, behavior: 'instant' });
  }));
  expect(during).toEqual(['0s', '0s']);
  await expect(card).not.toHaveCSS('transition-duration', '0s');
  await card.locator('.anime-link').click();
  await expect(page.locator('.detail-hero')).toBeVisible();
});

test('慢到的海报不会把颜色带到下一部缺图的作品上', async ({ page }) => {
  const catalog = await (await page.request.get('/api/catalog')).json();
  catalog.items.find((item: { id: string }) => item.id === 'bgm:1').rule.anchor = '2026-10-29T05:00:00Z';
  await useCatalogFixture(page, catalog);
  const gate = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  await page.route(/\/api\/anime\/bgm(?:%3A|:)\d+$/, async route => {
    const detail = await (await route.fetch()).json();
    detail.image = detail.id === 'bgm:1' ? '/slow.svg' : null;
    await route.fulfill({ json: detail });
  });
  await page.route('**/slow.svg', async route => {
    observed.resolve();
    await gate.promise;
    await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="120"><rect width="90" height="120" fill="#ff8040"/></svg>' });
  });
  await page.goto('/#/weekly', { waitUntil: 'domcontentloaded' });
  try {
    await observed.promise;
    await page.getByRole('button', { name: '下一部今日作品' }).click();
    await expect(page.locator('.hero-work:not([inert]) .frame-title-link')).toHaveText('放课后的音符');
  } finally { gate.resolve(); }
  await page.waitForLoadState('load');
  await expect(page.locator('.frame-wash img')).toHaveCount(0);
  await expect(page.locator('.poster-halo')).toHaveCount(0);
  await expect(page.locator('.hero-poster:not([inert])')).toHaveAttribute('href', '#/anime/bgm:2');
});

test('快速切换导航后指示线落在选中项中心，键盘入口与减少动态保持可用', async ({ page }) => {
  await page.goto('/#/weekly');
  const nav = page.getByRole('navigation', { name: '主导航' });
  const indicator = nav.locator('.nav-indicator');
  await expect(indicator).toBeVisible();
  await nav.getByRole('link', { name: '我的追番', exact: true }).click();
  const weekly = nav.getByRole('link', { name: '本周番表', exact: true });
  await weekly.click();
  await expect(weekly).toHaveAttribute('aria-current', 'page');
  const season = nav.getByRole('link', { name: '季度目录', exact: true });
  await season.focus();
  await expect(season).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(season).toHaveAttribute('aria-current', 'page');
  const distance = () => nav.evaluate(el => {
    const middle = (selector: string) => {
      const rect = el.querySelector(selector)!.getBoundingClientRect();
      return rect.left + rect.width / 2;
    };
    return Math.abs(middle('.nav-indicator') - middle('[aria-current="page"]'));
  });
  await expect.poll(distance).toBeLessThan(1);
  await expect(indicator).toHaveCSS('box-shadow', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(indicator).toHaveCSS('transition-duration', '0s');
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect.poll(distance).toBeLessThan(1);
});

test('窄桌面长片名和原名不会压在详情线稿上', async ({ page }) => {
  const catalog = await (await page.request.get('/api/catalog')).json();
  const work = catalog.items.find((item: { id: string }) => item.id === 'bgm:1');
  work.title = '原本打算在魔法学院安静度过最后一个学期的我意外得到了一封从过去寄来的奇怪信件于是开始寻找这个城市失落的秘密';
  work.originalTitle = '魔法学院で静かに過ごすはずだった私に届いた不思議な手紙'.repeat(3);
  await useCatalogFixture(page, catalog);
  await page.goto('/#/anime/bgm:1');
  const heading = page.locator('.detail-heading');
  await expect(heading.locator('h1')).toHaveText(work.title);
  await expect(heading.locator('.detail-original')).toHaveText(work.originalTitle);
  for (const width of [1200, 1280, 1366, 1440, 1600, 1920]) {
    await page.setViewportSize({ width, height: 860 });
    const gap = await heading.evaluate(el => {
      const art = document.querySelector('.detail-hero .broadcast-geometry')!.getBoundingClientRect();
      const end = Math.max(...Array.from(el.querySelectorAll('h1, .detail-original'), node => node.getBoundingClientRect().right));
      return art.left - end;
    });
    expect(gap, width + 'px').toBeGreaterThanOrEqual(12);
  }
});
