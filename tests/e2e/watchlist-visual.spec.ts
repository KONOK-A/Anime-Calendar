import { expect, test, type Page } from '@playwright/test';

const now = '2026-10-29T04:00:00.000Z';
const nav = (page: Page) => page.getByRole('navigation', { name: '我的追番分区' });
const saved = ['bgm:1', 'bgm:2', 'bgm:3', 'bgm:4', 'bgm:5'];

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date(now) });
  await page.addInitScript(ids => localStorage.setItem('anime-calendar:favorites:v1', JSON.stringify(ids)), saved);
  await page.goto('/#/favorites');
});

test('近期排期的片名和时间能一起扫读，整条可用键盘打开详情', async ({ page }) => {
  const row = page.locator('.watch-reference-grid .watch-entry').first();
  await expect(row.locator('time')).toBeVisible();
  const distance = await row.evaluate(el => {
    const box = (s: string) => el.querySelector(s)!.getBoundingClientRect();
    return Math.abs(box('h3').left - box('time').left);
  });
  expect(distance).toBeLessThan(170);
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(page.workers()).toHaveLength(0);
  await row.getByRole('link').press('Enter');
  await expect(page.locator('.detail-hero')).toBeVisible();
});

test('追番记录有长备注时同排操作栏保持对齐，小屏状态筛选只占一行', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await nav(page).getByRole('button', { name: '全部作品' }).click();
  const cards = page.locator('.watch-library .watch-entry');
  await expect(cards).toHaveCount(saved.length);
  await page.getByRole('button', { name: '编辑星旅追番记录' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑追番记录' });
  await dialog.getByLabel('计划观看日期', { exact: true }).fill('2026-11-07');
  await dialog.getByLabel('备注', { exact: true }).fill('下一次从这里开始'.repeat(48));
  await dialog.getByRole('button', { name: '保存记录' }).click();
  await expect(cards.first().locator('.watch-entry-plan')).toBeVisible();
  await page.locator('.collection-grid').evaluate(async el => {
    await Promise.allSettled(el.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished));
  });
  const alignment = await cards.evaluateAll(rows => rows.slice(0, 2).map(el => el.querySelector('.watch-entry-actions')!.getBoundingClientRect().top));
  expect(Math.abs(alignment[1] - alignment[0])).toBeLessThan(1);
  for (const width of [320, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 812 });
    const buttons = page.getByRole('group', { name: '筛选观看状态' }).getByRole('button');
    await expect(buttons).toHaveCount(6);
    const boxes = await buttons.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    expect(new Set(boxes).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test('仅一部作品的清单展示完整竖版海报，长清单名不挤走编辑入口', async ({ page }) => {
  await nav(page).getByRole('button', { name: '待整理' }).click();
  await page.getByRole('checkbox', { name: '选择星旅', exact: true }).check();
  await page.getByRole('button', { name: '加入清单', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建清单' });
  await dialog.getByLabel('清单名称').fill('周末想看的作品'.repeat(7));
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  await nav(page).getByRole('button', { name: '我的清单' }).click();
  const cover = page.locator('.watch-list-cover[data-count="1"]');
  await expect(cover).toBeVisible();
  await expect(cover.locator('img')).toHaveAttribute('alt', '星旅海报');
  await expect(cover.locator('img')).not.toHaveAttribute('srcset', /\/hero/);
  const ratio = await cover.locator('img').evaluate(img => img.offsetWidth / img.offsetHeight);
  expect(ratio).toBeCloseTo(5 / 7, 1);
  expect(await cover.evaluate(el => {
    const photo = el.querySelector('img')!.getBoundingClientRect(), bounds = el.getBoundingClientRect();
    return photo.top >= bounds.top && photo.bottom <= bounds.bottom && photo.left >= bounds.left && photo.right <= bounds.right;
  })).toBe(true);
  await expect(page.locator('.watch-list-edit')).toBeVisible();
  const overlap = await page.locator('.watch-list-tile').evaluate(el => {
    const edit = el.querySelector('.watch-list-edit')!.getBoundingClientRect();
    const title = el.querySelector('.watch-list-name')!.getBoundingClientRect();
    return edit.left < title.right && edit.top < title.bottom;
  });
  expect(overlap).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
});

test('我的追番从底栏切回桌面导航时，第一帧没有横向滚动', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 880, height: 880 });
  const current = page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '我的追番' });
  await current.focus();
  await expect.poll(() => page.locator('.nav-indicator').evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThan(500);
  const firstWidth = await page.evaluateHandle(() => ({
    measured: new Promise<number>(resolve => {
      window.addEventListener('resize', () => resolve(document.documentElement.scrollWidth), { once: true });
    }),
  }));
  await page.setViewportSize({ width: 920, height: 880 });
  expect(await firstWidth.evaluate(state => state.measured)).toBe(920);
  await firstWidth.dispose();
  await expect(current).toBeFocused();
  await expect.poll(() => page.locator('.nav-indicator').evaluate(el => el.getBoundingClientRect().right)).toBeLessThan(920);
});

test('清单封面共用纸面和柔光，不同数量的海报都使用各自已加载的图片作底图', async ({ page }) => {
  await page.route('**/media/posters/*/card*', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="skyblue"/></svg>',
  }));
  const lists = [0, 1, 2, 3].map(count => ({
    id: 'list-' + count, name: '清单' + count, description: '', pinned: false, createdAt: now,
  }));
  const backup = {
    version: 2, exportedAt: now, favorites: saved, records: [], titles: [], lists,
    memberships: lists.flatMap((list, count) => saved.slice(0, count).map(animeId => ({ listId: list.id, animeId }))),
  };
  await page.getByLabel('导入追番备份').setInputFiles({
    name: 'lists.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page.getByRole('button', { name: '合并导入' }).click();
  await nav(page).getByRole('button', { name: '我的清单', exact: true }).click();
  await expect(page.locator('.watch-list-cover .poster-ready')).toHaveCount(6);
  await expect(page.locator('.watch-list-cover[data-count="0"] svg')).toBeVisible();
  const paper = await page.locator('.watch-list-cover').evaluateAll(covers =>
    covers.map(cover => getComputedStyle(cover).backgroundImage));
  expect(new Set(paper).size).toBe(1);
  const treatments = new Set<string>();
  for (const count of [1, 2, 3]) {
    const cover = page.locator(`.watch-list-cover[data-count="${count}"]`);
    const photos = await cover.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll('img')].map(image => {
        const rect = image.getBoundingClientRect();
        const background = getComputedStyle(image.parentElement!, '::before');
        return {
          inside: rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom,
          matches: !!image.currentSrc && background.backgroundImage.includes(image.currentSrc),
          filter: background.filter,
          opacity: Number(background.opacity),
        };
      });
    });
    expect(photos).toHaveLength(count);
    for (const photo of photos) {
      expect(photo.inside).toBe(true);
      expect(photo.matches).toBe(true);
      expect(photo.filter).toContain('blur');
      expect(photo.opacity).toBeGreaterThan(0);
      treatments.add(`${photo.filter}:${photo.opacity}`);
    }
  }
  expect(treatments.size).toBe(1);
});
