import { expect, test, type Page } from '@playwright/test';
import { useCatalogFixture } from '../support/catalog-view-fixture';
import type { Anime, CatalogSnapshot } from '../../shared/types';

async function withRelease(page: Page, fields: Partial<Anime>, detail: Record<string, unknown> = {}) {
  const snapshot: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  const anime = snapshot.items.find(row => row.id === 'bgm:1')!;
  Object.assign(anime, { platforms: [], networkAiring: undefined, begin: '2026-10-10', ...fields });
  await useCatalogFixture(page, snapshot);
  await page.route(/\/api\/anime\/bgm(?::|%3A)1(?:\?.*)?$/i, route => route.fulfill({ json: {
    ...anime, summary: '星旅的故事', tags: [], image: null, staff: [], rating: null, detailError: null,
    detailFetchedAt: '2026-10-13T05:00:00Z', episodes: 3, ...detail,
  } }));
}

const group = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('已上映的电影能按网络首发进入近期排期，源数据的电视时间与发售日不占位', async ({ page }) => {
  await page.clock.install({ time:new Date('2026-10-28T06:00:00Z') });
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', '["bgm:1","bgm:2"]'));
  const snapshot: CatalogSnapshot = await (await page.request.get('/api/catalog')).json();
  const movie = snapshot.items[0]!, disc = snapshot.items[1]!;
  const sourceUrl = 'https://example.org/debut', at = '2026-10-28T05:00:00Z';
  const rule = { anchor:at, raw:'R/'+at+'/P0D', frequency:'once' as const, end:at };
  Object.assign(movie,{ type:'movie', begin:'2025-01-08', season:'2025-1', rule, scheduleSource:sourceUrl,
    networkAiring:{ begin:at, platform:'星网', regions:['JP'], sourceUrl, rule } });
  Object.assign(disc,{ type:'ova', networkAiring:undefined });
  snapshot.items = [movie,disc];
  snapshot.activeIds = [];
  await useCatalogFixture(page,snapshot);
  await page.goto('/#/weekly');
  await expect(page.locator('.frame-title-link')).toHaveText(movie.title);
  await expect(page.locator('.weekly-count')).toHaveText('1 条排期');
  await expect(page.locator('.weekly-page .continuing')).toHaveCount(0);
  await page.goto('/#/favorites');
  await expect(page.locator('.watch-reference-grid .watch-entry')).toHaveCount(1);
  await expect(page.locator('.watch-reference-grid')).toContainText('13:00');
  await expect(page.locator('.watch-reference-grid')).not.toContainText(disc.title);
});

test('电影看发行而非播出周期，不把分章显示成集数，也不留空的平台栏', async ({ page }) => {
  await withRelease(page, { type:'movie', releaseRegion:'JP' }, {
    duration:'约 63 分钟', tags:['剧场版','漫画改','奇幻','漫改','星旅','星の旅','导演甲','監督甲'], summary:'星旅的故事\n简介来源于：https://example.org/film',
  });
  await page.route(/\/api\/anime\/bgm(?::|%3A)1\/credits/i, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.staff = [{role:'导演',names:['監督甲'],personIds:[12],links:[{kind:'staff',id:12,label:'导演甲',position:2}]}];
    await route.fulfill({response,json:data});
  });
  await page.goto('/#/anime/bgm:1');
  const head = page.locator('.detail-hero');
  await expect(head.locator('.type-badge')).toHaveText('电影');
  await expect(head.getByText('约 63 分钟', { exact:true }).filter({ visible:true })).toHaveCount(1);
  await expect(page.locator('.story-section .synopsis')).toHaveText('星旅的故事');
  await expect(page.locator('.story-section').getByRole('link', { name:/example.org/ })).toHaveAttribute('href','https://example.org/film');
  await expect(head.locator('.detail-tags > span')).toHaveText(['漫画改', '奇幻', '导演甲']);
  await expect(head).toContainText('日本上映 · 2026.10.10');
  await expect(head).not.toContainText(/3 集|已完结|排期待定|每周/);
  await expect(page.locator('.detail-reference')).toHaveCount(0);
  await expect(page.locator('.broadcast-symbol [data-symbol="movie"]')).toHaveCount(1);
});

test('正片的剧情 SP 只在详情折叠展示，不增加总集数', async ({ page }) => {
  await withRelease(page, { type:'tv', reviewedEpisodes:12 }, { episodes:12,
    specials:[{episodeId:18,title:'很远的车站',sourceUrl:'https://example.org/sp'}] });
  await page.goto('/#/anime/bgm:1');
  const bonus = page.locator('.story-specials');
  await expect(bonus).toHaveJSProperty('open',false);
  await bonus.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(bonus.getByText('很远的车站')).toBeVisible();
  await expect(bonus.getByRole('button')).toHaveCount(0);
  await expect(page.locator('.detail-kicker')).toContainText('12 集');
});

test('电影可一键看完与撤销，重新收藏、刷新和离线编辑保留同一条记录', async ({ page, context }) => {
  await withRelease(page, { type:'movie' }, { episodes:null });
  await page.goto('/#/anime/bgm:1');
  await button(page,'加入追番').click();
  const progress = group(page,'我的观看进度');
  await expect(progress).not.toContainText('集');
  const finish = button(page,'标记看完');
  await finish.focus();
  await page.keyboard.press('Enter');
  await expect(progress).toContainText('已看完');
  await expect(button(page,'编辑追番记录')).toBeFocused();
  await button(page,'撤销').click();
  await expect(progress).toContainText('想看');
  await finish.click();
  await button(page,'编辑追番记录').click();
  const editor = page.getByRole('dialog',{name:'编辑追番记录'});
  await expect(editor.getByLabel('已看集数')).toHaveCount(0);
  await editor.getByRole('radio',{name:'想看'}).check();
  await editor.getByLabel('备注').fill('周末再看一次');
  await editor.getByRole('button',{name:'保存记录'}).click();
  await finish.click();
  await button(page,'已追番').click();
  await button(page,'加入追番').click();
  await expect(progress).toContainText('已看完');
  await page.goto('/#/favorites');
  await page.getByRole('navigation',{name:'我的追番分区'}).getByRole('button',{name:'全部作品'}).click();
  const entry = page.locator('.watch-entry[data-anime-id="bgm:1"]');
  await expect(entry).toContainText('周末再看一次');
  await expect(entry).toContainText('已看完');
  await expect(entry).not.toContainText(/\d+ 集|排期待定|14 天/);
  await page.reload();
  await expect(entry).toContainText('已看完');
  await context.setOffline(true);
  await entry.getByRole('button',{name:'编辑星旅追番记录'}).click();
  await editor.getByRole('radio',{name:'想看'}).check();
  await editor.getByRole('button',{name:'保存记录'}).click();
  await entry.getByRole('button',{name:'将星旅标记看完'}).click();
  await expect(entry).toHaveAttribute('data-status','completed');
  const value = await page.evaluate(() => new Promise<number>((resolve,reject) => {
    const db = indexedDB.open('anime-calendar:watchlist');
    db.onerror = reject;
    db.onsuccess = () => {
      const row = db.result.transaction('records').objectStore('records').get('bgm:1');
      row.onsuccess = () => { resolve(row.result.watched); db.result.close(); };
    };
  }));
  expect(value).toBe(1);
});

test('影院先行的 OVA 在详情显示日本上映日期，保留 OVA 分类', async ({ page }) => {
  await withRelease(page, { type: 'ova', releaseRegion: 'JP', begin: '2026-10-09' });
  await page.goto('/#/anime/bgm:1');
  const head = page.locator('.detail-hero');
  await expect(head.locator('.type-badge')).toHaveText('OVA');
  await expect(head).toContainText('日本上映 · 2026.10.09');
  await expect(head).not.toContainText('首次发售');
});

test('单篇随书作品无需点集数，独立多集特别篇仍可自动完结', async ({ page }) => {
  await withRelease(page, { type:'ova', edition:'oad', releaseEpisodes:1 }, { episodes:null });
  await page.goto('/#/anime/bgm:1');
  await button(page,'加入追番').click();
  await expect(button(page,'标记看完')).toBeVisible();
  await expect(page.locator('.detail-kicker')).not.toContainText('1 集');
  await withRelease(page, { type:'tv', edition:'special', reviewedEpisodes:2 }, { episodes:2 });
  await page.reload();
  const progress = group(page,'我的观看进度');
  await expect(progress).toContainText('共 2 集');
  await button(page,'+1 集').click();
  await expect(progress).toContainText('已看 1 / 2 集');
  await button(page,'+1 集').click();
  await expect(progress).toContainText('已看完');
});

test('从搜索直接追番后断网，电影和 OAD 不会退成可逐集累加的剧集', async ({ page }) => {
  await page.route('**/api/catalog/search?*', async route => {
    const response = await route.fetch();
    const result = await response.json();
    const item = { originalTitle:'星の旅', season:'2026-4' };
    result.items = [
      { ...item, id:'bgm:91001', title:'星旅电影', type:'movie' },
      { ...item, id:'bgm:91002', title:'星旅番外', type:'ova', edition:'oad', releaseEpisodes:1 },
    ];
    result.total = 2;
    await route.fulfill({ response, json:result });
  });
  await page.goto('/#/search');
  await page.locator('#catalog-search').fill('星旅');
  for (const title of ['星旅电影', '星旅番外']) {
    await button(page,'追番' + title).click();
    await expect(button(page,'取消追番' + title)).toBeVisible();
  }
  await page.route('**/api/**', route => route.abort('internetdisconnected'));
  // A reload immediately after the bookmark becomes active must not lose the format.
  await page.reload();
  await page.goto('/#/favorites');
  await page.getByRole('navigation',{name:'我的追番分区'}).getByRole('button',{name:'全部作品'}).click();
  await expect(button(page,'将星旅电影标记看完')).toBeVisible();
  await expect(button(page,'将星旅番外标记看完')).toBeVisible();
  await button(page,'将星旅电影标记看完').click();
  await expect(page.locator('.watch-entry[data-anime-id="bgm:91001"]')).toHaveAttribute('data-status','completed');
  await page.reload();
  await expect(button(page,'将星旅番外标记看完')).toBeVisible();
  await expect(page.locator('.watch-entry[data-anime-id="bgm:91001"]')).toContainText('已看完');
});

test('离线导入的多集特别篇在编辑、进度和自动完成时使用同一个总集数', async ({ page }) => {
  await page.route('**/api/**', route => route.abort('internetdisconnected'));
  await page.goto('/#/favorites');
  const date = '2026-10-12T02:00:00Z';
  const backup = {
    version:2, exportedAt:date, favorites:['bgm:91003'], lists:[], memberships:[],
    records:[{ id:'bgm:91003', status:'watching', watched:1, personalScore:null, plannedDate:null, note:'', archived:false, updatedAt:date }],
    titles:[{ id:'bgm:91003', title:'星旅特篇', originalTitle:'星の旅', aliases:[], season:'2026-4', type:'tv', edition:'special', episodes:2 }],
  };
  await page.getByLabel('导入追番备份').setInputFiles({ name:'watchlist.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(backup)) });
  await page.getByRole('dialog',{name:'预览备份'}).getByRole('button',{name:'合并导入'}).click();
  await page.getByRole('navigation',{name:'我的追番分区'}).getByRole('button',{name:'全部作品'}).click();
  const card = page.locator('.watch-entry[data-anime-id="bgm:91003"]');
  await expect(card).toContainText('共 2 集');
  await button(page,'编辑星旅特篇追番记录').click();
  await expect(page.getByRole('dialog',{name:'编辑追番记录'})).toContainText('共 2 集');
  await page.keyboard.press('Escape');
  await button(page,'为星旅特篇记录一集').click();
  await expect(card).toHaveAttribute('data-status','completed');
  await expect(card).toContainText('已看 2 集');
});

test('追番列表的特别篇首播日期与详情一致，跨日时按所选时区显示', async ({ page }) => {
  await withRelease(page,{ type:'tv', edition:'special', reviewedEpisodes:2, begin:'2026-10-10T15:30:00Z' },{episodes:2});
  await page.goto('/#/anime/bgm:1');
  await button(page,'加入追番').click();
  await page.goto('/#/favorites');
  await page.getByRole('navigation',{name:'我的追番分区'}).getByRole('button',{name:'全部作品'}).click();
  const card = page.locator('.watch-entry[data-anime-id="bgm:1"]');
  await expect(card).toContainText('首播 · 2026.10.10');
  await page.getByRole('combobox',{name:'显示时区'}).selectOption('Asia/Tokyo');
  await expect(card).toContainText('首播 · 2026.10.11');
});

test('电影不带入剧集条件，手机草稿可取消，应用后摘要与刷新一致', async ({ page }, info) => {
  const phone = info.project.name === 'mobile';
  await page.goto('/#/search');
  await button(page, '筛选作品').click();
  await button(page, '更多条件').click();
  await button(page, '12 集以内').click();
  const types = group(page, '作品形式');
  await expect(types.getByRole('button')).toHaveText(['全部', 'TV', 'WEB', '电影', 'OVA / OAD', '特别篇']);
  if (phone) {
    await button(page, '电影').click();
    await button(page, '取消筛选').click();
    await expect(page.locator('.discovery-chips')).toHaveCount(0);
    await button(page, '筛选作品').click();
    await button(page, '更多条件').click();
    await button(page, '12 集以内').click();
    await page.locator('#discovery-filters footer .primary').click();
    await button(page, '筛选作品').click();
  }
  await button(page, '电影').click();
  await expect(group(page, '播出状态')).toHaveCount(0);
  await expect(group(page, '条目集数')).toHaveCount(0);
  if (phone) await page.locator('#discovery-filters footer .primary').click();
  else await button(page, '收起筛选').click();
  await expect(page.getByText('已移除不适用于电影的剧集条件')).toBeVisible();
  await expect(page.locator('.discovery-chips')).toContainText('电影');
  await expect(page.locator('.discovery-chips')).not.toContainText('12 集以内');
  await page.reload();
  await expect(page.locator('.discovery-chips')).toContainText('电影');
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', page.viewportSize()!.width);
});

test('季度形式可随链接带到全站，回到本季仍为原筛选，清除后找回旧作品', async ({ page }) => {
  await page.goto('/#/season/2026/4');
  const type = page.getByRole('combobox', { name: '作品类型' });
  await button(page, '更多筛选').click();
  await group(page, '播出状态').getByText('连载中').click();
  await type.selectOption('movie');
  await expect(group(page, '播出状态')).toBeHidden();
  await expect(page.locator('.catalog-result-meta')).toContainText('已移除不适用于电影的剧集条件');
  await type.selectOption('ova');
  await page.locator('.catalog-search-link').click();
  await expect(page.locator('.discovery-chips')).toContainText('OVA / OAD');
  await page.goBack();
  await expect(type).toHaveValue('ova');
  await type.selectOption('');
  await expect(page.getByRole('link', { name: '查看星旅详情' })).toBeVisible();
});

test('搜索第二页进入长系列番外，逐步后退恢复展开、焦点和滚动位置', async ({ page }) => {
  await page.route(/\/api\/anime\/bgm(?::|%3A)10\d\d\/credits/i, async route => {
    const response = await route.fetch();
    const credits = await response.json();
    const id = decodeURIComponent(new URL(route.request().url()).pathname).split('/')[3];
    const series = Array.from({ length: 9 }, (_, i) => ({
      id: i === 6 ? id : 'bgm:' + (i + 1), type: i === 0 ? 'ova' : 'tv', season: '2025-4',
      title: i === 0 ? '星旅 随书特别篇' : '同系列作品' + i, ...(i === 0 && { edition:'oad',relation:'番外' }),
    }));
    await route.fulfill({ response, json:{ ...credits, series } });
  });
  await page.goto('/#/search');
  await page.locator('#catalog-search').fill('历史分页样本');
  await page.getByRole('navigation',{ name:'搜索结果分页', exact:true }).getByRole('button',{name:'下一页'}).click();
  const work = page.locator('.catalog-search-results a').filter({hasText:'历史分页样本22'});
  await work.focus();
  await work.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => scrollY);
  await page.keyboard.press('Enter');
  const current = page.locator('.detail-series [aria-current=page]');
  await expect(current).toBeVisible();
  await button(page,'查看全部 9 部').click();
  const link = page.locator('a.series-item').filter({hasText:'随书特别篇'});
  await expect(link).toContainText('OAD');
  await link.focus();
  await link.scrollIntoViewIfNeeded();
  const detailTop = await page.evaluate(() => scrollY);
  await page.keyboard.press('Enter');
  await expect(page.locator('.detail-heading h1')).toHaveText('星旅');
  await page.goBack();
  await expect(link).toBeVisible();
  await expect(link).toBeFocused();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(detailTop, -1);
  await page.goBack();
  await expect(work).toBeFocused();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(before, -1);
});
