import { expect, test } from '@playwright/test';
import type { RatingSummary } from '../../shared/scores';
import type { CatalogSnapshot } from '../../shared/types';
import { useCatalogFixture } from '../support/catalog-view-fixture';

for (const days of [7, 180] as const) test(`详情页跨过 ${days} 天时移除 Filmarks 旧分和人数，保留链接，新评分到达后恢复`, async ({ page }) => {
  const now = '2026-10-29T04:00:00Z', id = 'bgm:1', url = 'https://filmarks.com/animes/1/1';
  await page.clock.install({ time: new Date(now) });
  const catalog: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  const item = catalog.items.find(row => row.id === id)!;
  item.filmarksUrl = url;
  catalog.items = [item];
  catalog.activeIds = days === 7 ? [id] : [];
  await useCatalogFixture(page, catalog);

  let fresh = false;
  await page.route(/\/api\/anime\/bgm(?:%3A|:)1\/ratings(?:\?.*)?$/, route => {
    const fetchedAt = fresh ? '2026-10-29T04:01:00Z' : new Date(Date.parse(now) - days * 86_400_000 + 30_000).toISOString();
    const summary: RatingSummary = {
      season: item.season, score: fresh ? 7.6 : 9.2, count: 2, fetchedAt: fresh ? now : fetchedAt,
      sources: [
        { provider: 'bangumi', maxScore: 10, score: 6, votes: 12, status: 'ready', url: item.sourceUrl, fetchedAt: now },
        { provider: 'filmarks', maxScore: 5, score: fresh ? 4 : 5, votes: fresh ? 79 : 48, status: 'ready', url, fetchedAt, ...(days !== 7 && { validDays: days }) },
      ],
    };
    return route.fulfill({ json: { ...summary, id } });
  });
  await page.goto('/#/anime/bgm:1');
  const score = page.locator('.detail-rating-row .rating-badge-score');
  const film = page.locator('.rating-panel [data-provider="filmarks"]');
  const refresh = page.locator('.rating-panel .rating-refresh');
  await expect(score).toHaveText('9.2');
  await expect(film).toContainText('48 人评分');
  await expect(refresh).toBeEnabled();

  // The open tab's minute clock crosses the expiry without a navigation or a new response.
  await page.clock.fastForward(61_000);
  await expect(score).toHaveText('6.0');
  await expect(film.locator('.rating-source-score')).toHaveText('已过期');
  await expect(film).not.toContainText('48 人评分');
  await expect(film.getByRole('link', { name: 'Filmarks' })).toHaveAttribute('href', url);

  fresh = true;
  await refresh.click();
  await expect(score).toHaveText('7.6');
  await expect(film.locator('.rating-source-score')).toHaveText('4.0 / 5');
  await expect(film).toContainText('79 人评分');
});
