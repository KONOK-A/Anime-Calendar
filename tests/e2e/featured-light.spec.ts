import { expect, test, type Page } from '@playwright/test';
import { useCatalogFixture } from '../support/catalog-view-fixture';

async function openWeekly(page: Page) {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.route(/\/api\/anime\/bgm(?:%3A|:)\d+$/, async route => {
    const detail = await (await route.fetch()).json();
    await route.fulfill({ json: { ...detail, image: '/featured-print.svg' } });
  });
  await page.route('**/featured-print.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="560"><path fill="#6A8DB0" d="M0 0h400v560H0z"/><circle fill="#FFCC92" cx="270" cy="190" r="82"/></svg>',
  }));
  await page.goto('/#/weekly');
  const hero = page.getByRole('region', { name: '今日作品', exact: true });
  await expect(hero.locator('.frame-wash img')).toHaveAttribute('src', '/featured-print.svg');
  return hero;
}

test('桌面光照固定画面，指针穿过卡片不移动插画或海报', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const hero = await openWeekly(page);
  const surface = hero.locator('.cover-exposure.ready');
  await expect(surface).toBeVisible();
  await expect(surface.locator('canvas')).toHaveCount(2);
  await expect(surface).toHaveCSS('pointer-events', 'none');
  await expect(surface.locator('.cover-sun')).toHaveCSS('animation-play-state', 'running');
  expect(page.workers()).toHaveLength(1);

  // Inspect the separate reflection, not the poster beneath it.
  const film = hero.locator('.frame-image-sheen canvas');
  await expect(film).toBeVisible();
  await expect(film).toHaveCSS('pointer-events', 'none');
  const [corner, middle] = await film.evaluate((layer: HTMLCanvasElement) => {
    const probe = document.createElement('canvas');
    probe.width = probe.height = 32;
    const ctx = probe.getContext('2d')!;
    ctx.drawImage(layer, 0, 0, 32, 32);
    return [ctx.getImageData(3, 3, 1, 1).data[3], ctx.getImageData(16, 16, 1, 1).data[3]];
  });
  expect(corner).toBeGreaterThan(middle + 20);
  expect(middle).toBeLessThan(12);

  // Pause the light at a fixed exposure to compare the actual pixels, including the art crop.
  await expect(surface).toHaveCSS('opacity', '1');
  await expect.poll(() => hero.evaluate(el => el.getAnimations({ subtree: true }).filter(a =>
    a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity).length)).toBe(0);
  // The original page background is also visible through the rounded corners.
  await page.evaluate(async () => {
    const loops = document.getAnimations().filter(a => a.effect?.getTiming().iterations === Infinity);
    await Promise.all(loops.map(a => { a.pause(); a.currentTime = 1200; return a.ready; }));
  });
  const box = (await hero.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 15);
  // Compare the full decoded frames as well as their composite. Let the browser
  // finish compositing paused animations before capturing the reference.
  const pixels = () => hero.locator('canvas').evaluateAll(nodes =>
    nodes.map(node => (node as HTMLCanvasElement).toDataURL()));
  const frames = await pixels();
  expect(frames).toHaveLength(3);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Even with the pointer still, the compositor can present a transient
  // frame. Stabilize each sample independently before comparing the pair.
  async function stableExposure() {
    let frame = await surface.screenshot();
    await expect.poll(async () => {
      const next = await surface.screenshot();
      const stable = next.equals(frame);
      frame = next;
      return stable;
    }).toBe(true);
    return frame;
  }
  const before = await stableExposure();
  await page.mouse.move(box.x + box.width * .69, box.y + box.height * .63, { steps: 12 });
  await expect(hero.locator('.frame-poster-image')).toHaveCSS('transform', 'none');
  await expect(hero).not.toHaveAttribute('data-pointer', 'active');
  expect((await pixels()).every((frame, i) => frame === frames[i])).toBe(true);
  const after = await stableExposure();
  if (!after.equals(before)) {
    await test.info().attach('before', { body: before, contentType: 'image/png' });
    await test.info().attach('after', { body: after, contentType: 'image/png' });
  }
  expect(after.equals(before)).toBe(true);

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await surface.screenshot()).equals(before)).toBe(false);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(hero.locator('.cover-light')).toHaveCount(0);
  await expect(film).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(hero.locator('.hero-poster img')).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(surface).toBeVisible();
  const [renderer] = page.workers();
  await hero.getByRole('link', { name: '打开今日作品详情' }).click();
  const detail = page.locator('.detail-hero');
  await expect(detail).toBeVisible();
  await expect(detail.locator('.cover-exposure.ready')).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  expect(page.workers()[0]).toBe(renderer);
  await page.goBack();
  await expect(surface).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  expect(page.workers()[0]).toBe(renderer);
  const closed = new Promise<void>(resolve => renderer.once('close', () => resolve()));
  await page.getByRole('link', { name: '我的追番', exact: true }).click();
  await closed;
  await expect.poll(() => page.workers().length).toBe(0);
});

test('主视觉滑到吸顶栏背后就暂停光照，滚回时继续', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  const hero = await openWeekly(page);
  await expect(hero).toHaveAttribute('data-lit', 'true');
  await hero.evaluate(el => {
    document.body.style.minHeight = '2000px';
    window.scrollBy({ top: el.getBoundingClientRect().bottom - 32, behavior: 'instant' });
  });
  await expect(hero).toHaveAttribute('data-motion', 'paused');
  await expect(hero.locator('.cover-sun')).toHaveCSS('animation-play-state', 'paused');
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(hero.locator('.cover-sun')).toHaveCSS('animation-play-state', 'running');
});

type FrameProbe = typeof window & { coverFrames: number; releaseFrame: () => void };
async function countFrames(page: Page, hold = false) {
  await page.addInitScript(blocked => {
    const stats = window as FrameProbe;
    const queue: (() => void)[] = [];
    stats.coverFrames = 0;
    stats.releaseFrame = () => {
      blocked = false;
      for (const send of queue.splice(0)) send();
    };
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply(send, worker, args) {
        if (args[0]?.printSize) {
          stats.coverFrames++;
          if (blocked) {
            queue.push(() => Reflect.apply(send, worker, args));
            return;
          }
        }
        return Reflect.apply(send, worker, args);
      },
    });
  }, hold);
  return () => page.evaluate(() => (window as FrameProbe).coverFrames);
}

test('连续调整宽度合并光照计算，最终画布与新尺寸一致', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const count = await countFrames(page);
  const hero = await openWeekly(page);
  await expect(hero).toHaveAttribute('data-lit', 'true');
  await page.evaluate(() => document.fonts.ready);
  await page.clock.runFor(600);
  const initial = await count();
  await hero.evaluate(async el => {
    for (let step = 1; step <= 14; step++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      el.style.width = `${1360 - step * 16}px`;
    }
  });
  await page.clock.runFor(700);
  await expect.poll(() => hero.evaluate((el: HTMLElement) => {
    const layer = el.querySelector<HTMLElement>('.cover-light')!;
    const scale = Math.min(.86, Math.sqrt(300_000 / (layer.offsetWidth * layer.offsetHeight)));
    return el.offsetWidth === 1136 && layer.querySelector('canvas')!.width === Math.round(layer.offsetWidth * scale);
  })).toBe(true);
  const frames = await count() - initial;
  expect(frames).toBeGreaterThan(0);
  expect(frames).toBeLessThanOrEqual(2);
});

async function twoShows(page: Page) {
  const catalog = await (await page.request.get('/api/catalog')).json();
  catalog.items.find((item: { id: string }) => item.id === 'bgm:1').rule.anchor = '2026-10-29T05:00:00Z';
  await useCatalogFixture(page, catalog);
}

test('光照线程繁忙时换片立即生效，恢复后只计算最后一部', async ({ page }) => {
  await twoShows(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const count = await countFrames(page, true);
  const hero = await openWeekly(page);
  await expect.poll(count).toBeGreaterThan(0);
  for (const id of [2, 1, 2]) {
    await hero.getByRole('button', { name: '下一部今日作品' }).click();
    await expect(hero.locator('.hero-poster:not([inert])')).toHaveAttribute('href', `#/anime/bgm:${id}`);
    await expect(hero.locator('.frame-wash:not([inert]) img')).toHaveAttribute('data-anime-id', `bgm:${id}`);
    await page.clock.runFor(450);
  }
  expect(await count()).toBe(1);
  await page.evaluate(() => (window as FrameProbe).releaseFrame());
  await expect(hero).toHaveAttribute('data-lit', 'true');
  expect(await count()).toBe(2);
  await expect(hero.locator('.hero-poster:not([inert])')).toHaveAttribute('href', '#/anime/bgm:2');
});

test('窄屏不加载渲染线程，桌面切换作品后不残留旧画面', async ({ page }) => {
  await twoShows(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const hero = await openWeekly(page);
  await expect(hero.locator('.cover-light')).toHaveCount(0);
  expect(page.workers()).toHaveLength(0);
  await page.setViewportSize({ width: 1280, height: 768 });
  await expect(hero).toHaveAttribute('data-lit', 'true');
  const next = hero.getByRole('button', { name: '下一部今日作品' });
  await next.focus();
  await next.press('Enter');
  await expect(hero.locator('.hero-poster:not([inert])')).toHaveAttribute('href', '#/anime/bgm:2');
  await next.press('Enter');
  await expect(next).toBeFocused();
  await expect(hero.locator('.hero-poster:not([inert])')).toHaveAttribute('href', '#/anime/bgm:1');
  await expect(hero.locator('.cover-exposure.ready')).toHaveCount(1);
  await expect(hero).toHaveAttribute('data-lit', 'true');
  await expect(hero.locator('.hero-poster:not([inert]) .frame-image-sheen canvas')).toBeVisible();
  expect(page.workers()).toHaveLength(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.workers().length).toBe(0);
});
