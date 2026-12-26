import { expect, test } from '@playwright/test';
import type { CatalogSnapshot } from '../../shared/types';
import { useCatalogFixture } from '../support/catalog-view-fixture';

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('番表在窄列和触屏尺寸下时间、评分、追番按钮居中对齐', async ({ page }, info) => {
  const widths = info.project.name === 'desktop' ? [1440, 1200, 1024] : [390, 320];
  await page.goto('/#/weekly');
  const card = page.locator('.weekly-grid [data-anime-id="bgm:1"]');
  for (const width of widths) {
    await page.setViewportSize({ width, height: 860 });
    if (width < 1200) await page.getByRole('button', { name: '星期一 10月26日' }).click();
    for (const name of ['竖列番表', '横排番表']) {
      await page.getByRole('button', { name }).click();
      await expect(card.locator('.compact-rating')).toBeVisible();
      const centers = await card.evaluate(el => ['.event-time time', '.compact-rating', '.save-card'].map(selector => {
        const box = el.querySelector(selector)!.getBoundingClientRect();
        return box.y + box.height / 2;
      }));
      expect(Math.max(...centers) - Math.min(...centers), `${width} ${name}`).toBeLessThan(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  }
});

test('今日片单按整张海报切换，首尾可达，宽度改变后同步控制状态', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  const catalog: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  for (const [i, item] of catalog.items.slice(0, 14).entries()) {
    const at = `2026-10-29T06:${String(i).padStart(2, '0')}:00Z`;
    item.rule = { anchor: at, frequency: 'once', raw: `R/${at}/P0D`, end: null };
    delete item.networkAiring;
  }
  await useCatalogFixture(page, catalog);
  await page.goto('/#/weekly');
  const section = page.getByRole('region', { name: '今日片单' });
  const strip = section.locator('.poster-grid');
  const cards = strip.locator('.anime-card');
  await expect(cards).toHaveCount(14);
  const previous = section.getByRole('button', { name: '上一组作品' });
  const next = section.getByRole('button', { name: '下一组作品' });
  const visible = () => strip.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [...el.children].filter(card => {
      const box = card.getBoundingClientRect();
      return box.left >= rect.left - 1 && box.right <= rect.right + 1;
    }).map(card => card.getAttribute('data-anime-id'));
  });
  const initial = await visible();
  expect(initial.length).toBeGreaterThan(1);
  await expect(previous).toBeDisabled();
  await next.press('Enter');
  await expect.poll(visible).not.toEqual(initial);
  await page.setViewportSize({ width: 1440, height: 920 });
  await section.scrollIntoViewIfNeeded();
  await next.press('Enter');
  const middle = await visible();
  expect(middle).toHaveLength(6);
  await next.press('Enter');
  await expect(next).toBeDisabled();
  await expect(cards.last()).toBeInViewport({ ratio: .99 });
  await expect(previous).toBeFocused();
  await previous.press('Enter');
  await expect.poll(visible).toEqual(middle);
  await previous.press('Enter');
  await expect(previous).toBeDisabled();
  await expect(next).toBeFocused();
  await expect(cards.first()).toBeInViewport({ ratio: .99 });
});

test('跨月周表的说明在窄屏和桌面完整换行，日期和操作区没有溢出', async ({ page }) => {
  await page.goto('/#/weekly');
  const help = page.locator('.schedule-help');
  await help.locator('summary').click();
  await expect(help.locator('p')).toBeVisible();
  for (const width of [320, 360, 768, 1200, 1440]) {
    await page.setViewportSize({ width, height: 840 });
    const fits = await help.locator('p').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth
        && document.documentElement.scrollWidth <= innerWidth;
    });
    expect(fits, `${width}px`).toBe(true);
  }
});
