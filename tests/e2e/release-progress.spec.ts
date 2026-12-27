import { expect, test, type Page } from '@playwright/test';
import type { CatalogSnapshot } from '../../shared/types';
import { useCatalogFixture } from '../support/catalog-view-fixture';

const id = 'bgm:1';
const legacy = { id, title: '星旅', originalTitle: '星の旅', aliases: [], season: '2026-4', type: 'tv', episodes: null };
const entry = (page: Page) => page.locator('.watch-library .watch-entry[data-anime-id="bgm:1"]');
const openList = (page: Page) => page.getByRole('navigation', { name:'我的追番分区' }).getByRole('button', { name:'全部作品' }).click();

async function importTitle(page: Page, title: object) {
  const backup = { version: 2, exportedAt: '2026-10-12T02:00:00Z', favorites: [id], records: [], lists: [], memberships: [], titles: [title] };
  await page.getByLabel('导入追番备份').setInputFiles({
    name: 'sample.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
  });
  const preview = page.getByRole('dialog', { name: '预览备份' });
  await preview.getByRole('button', { name: '合并导入' }).click();
  await expect(preview).toBeHidden();
}

async function delayCatalog(page: Page, type: 'movie' | 'tv') {
  const snapshot: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  const work = snapshot.items.find(item => item.id === id)!;
  snapshot.items = [{ ...work, type, networkAiring: undefined,
    ...(type === 'tv' && { edition: 'special', reviewedEpisodes: 1 }) }];
  snapshot.activeIds = [];
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await useCatalogFixture(page, snapshot, () => gate);
  await page.route('**/api/anime/**', route => route.abort('internetdisconnected'));
  return resume;
}

test('只有收藏 ID 时可改备注，确认是电影前不能误记集数', async ({ page }) => {
  const resume = await delayCatalog(page, 'movie');
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1"]'));
  await page.goto('/#/favorites');
  await openList(page);
  const card = entry(page);
  await expect(card).toContainText('正在加载信息');
  await expect(card.locator('.watch-increment')).toHaveCount(0);
  await card.getByRole('button', { name: '编辑bgm:1追番记录' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑追番记录' });
  await expect(dialog.getByLabel('已看集数')).toHaveCount(0);
  await dialog.getByLabel('备注').fill('周末补看');
  await dialog.getByRole('button', { name: '保存记录' }).click();
  await expect(card).toContainText('周末补看');
  resume();
  await card.getByRole('button', { name: '将星旅标记看完' }).click();
  await expect(card.locator('.watch-state-chip')).toHaveText('已看完');
});

test('编辑时旧 TV 快照被补齐为单篇，隐藏的草稿不能改变状态', async ({ page }) => {
  const resume = await delayCatalog(page, 'tv');
  await page.goto('/#/favorites');
  await importTitle(page, legacy);
  await openList(page);
  const card = entry(page);
  await card.getByRole('button', { name: '编辑星旅追番记录' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑追番记录' });
  await dialog.getByLabel('已看集数', { exact: true }).fill('1');
  await dialog.getByLabel('备注').fill('仍然想看');
  resume();
  await expect(dialog.getByLabel('已看集数')).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: '想看' })).toBeChecked();
  await dialog.getByRole('button', { name: '保存记录' }).click();
  await expect(card).toContainText('仍然想看');
  await expect(card).toHaveAttribute('data-status', 'wanted');
  await expect(card.getByRole('button', { name: '将星旅标记看完' })).toBeVisible();
});

test('离线合并新版备份，已显示的旧标题立即识别为单篇且刷新后仍有效', async ({ page }) => {
  await page.route('**/api/**', route => route.abort('internetdisconnected'));
  await page.goto('/#/favorites');
  await importTitle(page, legacy);
  await openList(page);
  const card = entry(page);
  await expect(card.getByRole('button', { name: '为星旅记录一集' })).toBeVisible();
  await importTitle(page, { ...legacy, edition: 'special', episodes: 1 });
  const finish = card.getByRole('button', { name: '将星旅标记看完' });
  await expect(finish).toBeVisible();
  await expect(card).toContainText('特别篇');
  await page.reload();
  await finish.click();
  await expect(card.locator('.watch-state-chip')).toHaveText('已看完');
});
