import { expect, test } from '@playwright/test';
import type { CatalogSnapshot } from '../../shared/types';
import { useCatalogFixture } from '../support/catalog-view-fixture';

test('作品形式第一层可见，切换电影和影碟时手指下的按钮位置不跳', async ({ page }) => {
  await page.goto('/#/search');
  const trigger = page.getByRole('button',{name:'筛选作品'});
  await trigger.click();
  const formats = page.getByRole('group', { name:'作品形式' });
  const movie = formats.getByRole('button', {name:'电影'});
  await expect(movie).toBeVisible();
  await movie.scrollIntoViewIfNeeded();
  const top = (await movie.boundingBox())!.y;
  for (const name of ['电影', 'OVA / OAD', '特别篇']) {
    await formats.getByRole('button',{name,exact:true}).click();
    await expect(formats.getByRole('button',{name,exact:true})).toHaveAttribute('aria-pressed','true');
    expect(Math.abs((await movie.boundingBox())!.y-top)).toBeLessThan(3);
  }
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('季度评分仅对筛选命中的作品请求排名，空列表和单项不请求', async ({ page }) => {
  const ranks: string[][] = [];
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname === '/api/catalog/ratings') ranks.push((u.searchParams.get('ids') ?? 'full').split(','));
  });
  await page.goto('/#/season/2025/4');
  const query = page.getByRole('searchbox',{name:'搜索作品'});
  await query.fill('历史分页样本25别名');
  await expect(page.locator('.catalog-page .anime-card')).toHaveCount(1);
  await page.locator('.sort-picker').selectOption('rating');
  await query.fill('没有这一部');
  await expect(page.getByText('没有匹配的作品',{exact:true})).toBeVisible();
  await query.fill('历史分页样本2');
  await expect.poll(()=>ranks.length).toBeGreaterThan(0);
  const visible = await page.locator('.catalog-page .anime-card').evaluateAll(els=>els.map(n=>n.getAttribute('data-anime-id')).sort());
  expect(visible.length).toBeGreaterThan(1);
  for (const request of ranks) expect(request.sort()).toEqual(visible);
  await expect(page.locator('.catalog-result-meta')).toContainText('评分从高到低');
});

test('无翻译的长片名不重复，窄屏保留特殊形式、日期和类型选择器箭头', async ({ page }) => {
  const title = '劇場版 星空の列車とふしぎな絵本の世界 眠れない夜の冒険';
  const snapshot: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  const first = snapshot.items.find(a=>a.id==='bgm:1')!;
  Object.assign(first,{title,originalTitle:title,edition:'special',adaptation:'小说改',begin:'2026-10-20'});
  await useCatalogFixture(page,snapshot);
  await page.setViewportSize({width:320,height:700});
  await page.goto('/#/season/2026/4');
  const type = page.locator('.type-picker');
  await type.selectOption('ova');
  expect(await type.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:768,height:900});
  expect(await type.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:320,height:700});
  await type.selectOption('special');
  const tags = page.locator('.anime-card .card-tags').first();
  await expect(tags).toContainText('特别篇');
  await expect(tags).toContainText('2026.10.20');
  expect(await tags.evaluate(el=>new Set([...el.children].filter(n=>n.clientWidth).map(n=>(n as HTMLElement).offsetTop)).size)).toBe(1);
  await page.locator('.anime-card .anime-link').first().click();
  await expect(page.locator('.detail-heading h1')).toHaveText(title);
  await expect(page.locator('.detail-original')).not.toBeVisible();
});
