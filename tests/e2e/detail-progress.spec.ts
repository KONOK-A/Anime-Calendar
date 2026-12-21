import { expect, test } from '@playwright/test';
import { useCatalogFixture } from '../support/catalog-view-fixture';

test('收藏后能在详情看到进度、完成最后一集、撤销并恢复状态', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  await page.goto('/#/anime/bgm:2');
  const progress = page.getByRole('group', { name: '我的观看进度' });
  await expect(page.locator('.detail-airing-summary')).toContainText('今天 20:00');
  await expect(progress).toHaveCount(0);
  await page.getByRole('button', { name: '加入追番', exact: true }).click();
  await expect(progress).toContainText('想看');
  const edit = page.getByRole('button', { name: '编辑追番记录', exact: true });
  await edit.click();
  await page.getByLabel('已看集数', { exact: true }).fill('11');
  await page.getByRole('button', { name: '保存记录' }).click();
  await expect(progress).toContainText('在看');
  await expect(progress).toContainText('11 / 12 集');
  const increment = progress.getByRole('button', { name: '+1 集', exact: true });
  await increment.press('Enter');
  await expect(progress).toContainText('已看完');
  await expect(progress).toContainText('12 / 12 集');
  await expect(increment).toHaveCount(0);
  await expect(edit).toBeFocused();
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(progress).toContainText('11 / 12 集');
  await page.reload();
  await expect(progress).toContainText('在看');
  await expect(progress).toContainText('11 / 12 集');
});

test('目录 ID 变化后手动找回原记录和清单，已有记录不能被覆盖', async ({ page }) => {
  const at = '2026-10-29T04:00:00.000Z';
  await page.clock.install({ time: new Date(at) });
  await page.goto('/#/favorites');
  const record = { status: 'watching', watched: 7, plannedDate: null, personalScore: null, note: '旧进度', archived: false, updatedAt: at };
  const backup = {
    version: 2, exportedAt: at, favorites: ['bd:orphan', 'bgm:2'],
    records: [{ ...record, id: 'bd:orphan' }, { ...record, id: 'bgm:2', watched: 3, note: '原有记录' }],
    lists: [{ id: 'list', name: '夏天补看', description: '', pinned: false, createdAt: at }],
    memberships: [{ listId: 'list', animeId: 'bd:orphan' }],
    titles: [{ id: 'bd:orphan', title: '星旅', originalTitle: '星の旅', aliases: [], season: '2026-4', type: 'tv', episodes: 12 }],
  };
  await page.getByLabel('导入追番备份').setInputFiles({ name: 'watchlist.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await page.getByRole('button', { name: '合并导入' }).click();
  await page.getByRole('button', { name: '全部作品', exact: true }).click();
  const relink = page.getByRole('button', { name: '重新关联', exact: true });
  await relink.click();
  const panel = page.getByRole('dialog', { name: '重新关联' });
  await panel.getByRole('searchbox').fill('音符');
  await panel.getByRole('button', { name: /放课后的音符/ }).click();
  await panel.getByRole('button', { name: '确认关联' }).click();
  await expect(panel.getByRole('alert')).toContainText('未覆盖');
  await panel.getByRole('button', { name: '重新选择' }).click();
  await panel.getByRole('searchbox').fill('星旅');
  await panel.getByRole('button', { name: /星旅/ }).click();
  await panel.getByRole('button', { name: '确认关联' }).click();
  await expect(panel).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.watch-entry[data-anime-id="bgm:1"]')).toContainText('旧进度');
  await expect(page.locator('.watch-entry[data-anime-id="bgm:2"]')).toContainText('原有记录');
  expect(await page.evaluate(() => localStorage.getItem('anime-calendar:favorites:v1'))).toBe('["bgm:1","bgm:2"]');
  await page.getByRole('button', { name: '我的清单', exact: true }).click();
  await page.locator('.watch-list-gallery').getByRole('button', { name: /夏天补看/ }).first().click();
  await expect(page.locator('.watch-entry[data-anime-id="bgm:1"]')).toContainText('已看 7 集');
});

test('新目录核准的正片数优先于旧详情，未知总数不能误判看完', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-10-29T04:00:00Z') });
  const catalog = await (await page.request.get('/api/catalog')).json();
  // The detail fixture still returns 12 for both items.
  catalog.items.find((item: { id: string }) => item.id === 'bgm:1').reviewedEpisodes = 8;
  catalog.items.find((item: { id: string }) => item.id === 'bgm:2').reviewedEpisodes = null;
  await useCatalogFixture(page, catalog);
  for (const id of [1, 2]) {
    await page.goto('/#/anime/bgm:' + id);
    await page.getByRole('button', { name: '加入追番', exact: true }).click();
    await page.getByRole('button', { name: '编辑追番记录', exact: true }).click();
    await page.getByLabel('已看集数', { exact: true }).fill(id === 1 ? '8' : '12');
    await page.getByRole('button', { name: '保存记录', exact: true }).click();
    const progress = page.getByRole('group', { name: '我的观看进度' });
    await expect(progress).toContainText(id === 1 ? '已看完' : '在看');
    await expect(progress).toContainText(id === 1 ? '8 / 8 集' : '已看 12 集');
    await expect(progress).not.toContainText('/ 12 集');
  }
});
