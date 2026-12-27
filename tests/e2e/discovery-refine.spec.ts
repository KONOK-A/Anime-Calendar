import { expect, test, type Page } from '@playwright/test';

const search = (page: Page) => page.locator('#catalog-search');
const results = (page: Page) => page.locator('.catalog-search-results li');
const back = (page: Page) => page.locator('main .back-link').first().click();

test('季表末页作品在详情收藏后，等待关联资料再回到有效页', async ({ page }) => {
  const catalog = Array.from({ length: 25 }, (_, i) => ['bgm:' + (1000 + i), { tags: ['奇幻'], studios: [] }]);
  let slow = false;
  await page.route('**/api/catalog/discovery?season=2025-4', async route => {
    if (slow) await new Promise(resolve => setTimeout(resolve, 400));
    await route.fulfill({ json: { available: true, season: '2025-4', studios: [], works: Object.fromEntries(catalog) } });
  });
  await page.goto('/#/season/2025/4');
  await page.locator('.catalog-filter-toggle').click();
  const panel = page.locator('#season-filters');
  await panel.getByRole('button', { name: '奇幻' }).click();
  await panel.getByRole('checkbox').check();
  await page.getByRole('navigation',{ name: '顶部作品分页' }).getByRole('button', { name: '下一页' }).click();
  const card = page.locator('[data-anime-id]');
  await expect(card).toHaveCount(1);
  await card.locator('a.anime-link').click();
  await page.locator('.detail-hero').getByRole('button', { name: '加入追番' }).click();
  slow = true;
  await back(page);
  await expect(page.getByText('找到 24 部作品', { exact: true })).toBeVisible();
  await expect(card).toHaveCount(24, { timeout: 2000 });
  await expect(page.getByText('没有匹配的作品')).toHaveCount(0);
});

test('全局搜索重新开始，关联历史与页内返回不成环', async ({ page }) => {
  await page.goto('/#/season/2026/4');
  await page.locator('[data-anime-id="bgm:1"] a.anime-link').click();
  await page.locator('.cast-list [data-discover]').filter({ hasText: '声优0' }).first().click();
  await results(page).filter({ hasText: '漫长的夏日' }).locator('a').click();
  await expect(page).toHaveURL(/bgm:3$/);
  await expect(page.locator('.detail-hero')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page).toHaveURL(/#\/search$/);
  await expect(search(page)).toHaveValue('');
  await expect(page.locator('.discovery-chips')).toHaveCount(0);
  await search(page).fill('历史分页样本');
  await expect(results(page)).toHaveCount(12);
  await back(page);
  await expect(page).toHaveURL(/bgm:3$/);
  await back(page);
  await expect(page.getByRole('button', {name: /移除.*声优0/})).toBeVisible();
  await back(page);
  await expect(page).toHaveURL(/bgm:1$/);
  await back(page);
  await expect(page).toHaveURL(/season\/2026\/4$/);
  await page.locator('.site-header .global-search').click();
  await expect(page.locator('.discovery-chips')).toHaveCount(0);
  await expect(search(page)).toHaveValue('');
});

test('从角色名在新标签打开的地址也能独立还原人物条件', async ({ page, context }) => {
  await page.goto('/#/anime/bgm:1');
  const character = page.locator('.cast-character [data-discover]').first();
  await expect(character).toContainText('主角甲');
  const tab = await context.newPage();
  await tab.goto(new URL((await character.getAttribute('href'))!, page.url()).href);
  await expect(tab.getByRole('button', {name: /移除.*角色.*主角甲/})).toBeVisible({ timeout: 2200 });
  await expect(results(tab)).toHaveCount(3);
  await expect(page).toHaveURL(/bgm:1$/);
});

test('嵌套搜索返回时，即使原列表重新请求，也应恢复旧列表的末端', async ({ page }) => {
  await page.goto('/#/search');
  await search(page).fill('历史分页样本');
  await page.getByRole('navigation',{ name: '搜索结果分页', exact: true }).getByRole('button', {name: '下一页'}).click();
  const row = results(page).last();
  await expect(row).toContainText('历史分页样本24');
  await row.scrollIntoViewIfNeeded();
  const top = await page.evaluate(() => scrollY);
  expect(top).toBeGreaterThan(260);
  const open = page.locator('.catalog-search-results li').first().locator('a');
  await page.route('**/api/anime/*/credits', async route => {
    const data = await (await route.fetch()).json();
    data.staff = [{ role:'导演', names:['导演甲'], links:[{kind:'staff', id:10, label:'导演甲', position:2}] }];
    await route.fulfill({json:data});
  });
  await row.locator('a').click();
  await page.locator('.staff-list [data-discover]').first().click();
  await expect(open).toBeVisible();
  await back(page);
  await expect(page).toHaveURL(/bgm:1023$/);
  await page.route('**/api/catalog/search?*',async route => {
    await new Promise(resolve => setTimeout(resolve, 380));
    await route.continue();
  });
  await back(page);
  await expect(row).toContainText('历史分页样本24');
  await expect.poll(async () => Math.abs(await page.evaluate(() => scrollY) - top), {timeout:2000}).toBeLessThan(5);
});

test('只剩已收藏作品时可以直接显示，保留片名', async ({ page }) => {
  await page.goto('/#/search');
  await search(page).fill('星旅');
  await results(page).getByRole('button').click();
  await page.getByRole('button', { name: '筛选作品' }).click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', {name: /收起筛选|查看 0 部/}).click();
  await expect(page.getByText('匹配的作品已全部加入追番')).toBeVisible({ timeout: 1600 });
  await page.getByRole('button', {name: '显示已收藏作品'}).click();
  await expect(search(page)).toHaveValue('星旅');
  await expect(results(page)).toHaveCount(1);
});

test('评分或集数资料不足时能只移除缺资料的门槛', async ({page}) => {
  await page.route('**/api/catalog/search?*', route => {
    const args = new URL(route.request().url()).searchParams;
    if (!args.has('minScore') && !args.has('episodes')) return route.continue();
    return route.fulfill({json:{available:true,items:[],suggestions:[],total:0,page:1,
      missingScore:args.has('minScore') ? 1 : undefined, missingEpisodes:args.has('episodes') ? 1 : undefined}});
  });
  await page.goto('/#/search');
  await search(page).fill('星旅');
  await expect(results(page)).toHaveCount(1);
  for (const [option, field] of [['7.0','评分'],['12 集以内','集数']]) {
    await page.getByRole('button', { name:'筛选作品' }).click();
    const panel = page.locator('#discovery-filters');
    await panel.getByRole('button', {name:'更多条件'}).click();
    await panel.getByRole('button',{name:option,exact:true}).click();
    await panel.getByRole('button',{name:/收起筛选|查看 0 部/}).click();
    await expect(page.locator('.catalog-search-empty')).toContainText('1 部作品暂无' + field,{timeout:1700});
    await page.getByRole('button',{name:'移除' + field + '限制'}).click();
    await expect(search(page)).toHaveValue('星旅');
    await expect(results(page)).toHaveCount(1);
  }
});

test('笔记本展开高级条件后仍能看到总数和操作，新输入的候选紧靠搜索框', async ({ page }) => {
  await page.setViewportSize({ width:1366, height:768 });
  await page.goto('/#/search');
  await page.getByRole('button',{ name:'筛选作品' }).click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('button',{name:'更多条件'}).click();
  await panel.getByRole('button',{name:'校园', exact:true}).click();
  await expect(panel.getByText('匹配 2 部', {exact:true})).toBeInViewport({timeout:1800});
  await expect(panel.getByRole('button',{name:'收起筛选'})).toBeInViewport();
  await search(page).fill('蓝工房');
  const options = page.locator('.discovery-options');
  await expect(options).toBeInViewport();
  const inputBox = await search(page).boundingBox();
  expect((await options.boundingBox())!.y - inputBox!.y - inputBox!.height).toBeLessThan(25);
  await options.getByRole('option',{ name:/制作公司丙/ }).click();
  await expect(results(page)).toHaveCount(2);
  await expect(results(page).first()).toContainText('动画制作 · 制作公司丙');
});

test('片名命中时也可以继续展开相关身份并通过关键词选择', async ({page}) => {
  await page.route('**/api/catalog/search?*', async route => {
    const args = new URL(route.request().url()).searchParams;
    if (!args.has('more')) return route.continue();
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: {...data, suggestions:[{ kind:'character', id:100, label:'同名角色', hint:'《星旅》' }]} });
  });
  await page.goto('/#/search');
  await search(page).fill('星旅');
  await expect(results(page)).toHaveCount(1);
  await expect(page.getByRole('button', {name:'更多匹配'})).toBeVisible({timeout:1700});
  await page.getByRole('button',{name:'更多匹配'}).click();
  await page.getByRole('option',{name:/同名角色/}).click();
  await expect(results(page)).toHaveCount(3);
  await expect(search(page)).toHaveValue('');
});

test('选择主创后保留职位，重新展开仍能看懂这条条件', async ({ page }) => {
  await page.goto('/#/search');
  const trigger = page.getByRole('button',{name:'筛选作品'});
  await trigger.click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('button',{name:'更多条件'}).click();
  const role = panel.getByRole('combobox',{name:'主创职位'});
  await role.click();
  await panel.getByRole('option',{name:'导演',exact:true}).click();
  await panel.getByRole('option',{name:/导演甲.*監督甲/}).click();
  await expect(role).toContainText('导演', {timeout:1400});
  await panel.getByRole('button',{name:/收起筛选|查看 2 部/}).click();
  await trigger.click();
  await expect(role).toContainText('导演');
  await panel.getByRole('button',{name:'移除主创 导演甲'}).click();
  await expect(role).toContainText('选择职位');
});

test('季度制作公司可按原名与别名过滤，列表有归属数量，隐藏已收藏可单独撤回',async ({page})=>{
  await page.route('**/api/catalog/discovery?*', async route=>{
    const data = await (await route.fetch()).json();
    data.studios.push({id:77,label:'独立工作室'}, {id:78,label:'小组'});
    data.works['bgm:4'] = {tags:[],studios:[77]};
    data.works['bgm:5'] = {tags:[],studios:[78]};
    await route.fulfill({json:data});
  });
  await page.goto('/#/season/2026/4');
  await page.locator('.catalog-filter-toggle').click();
  const panel = page.locator('#season-filters');
  await panel.getByRole('button',{name:'更多动画制作'}).click();
  const field = panel.getByRole('searchbox',{name:'查找本季制作公司'});
  const studio = panel.getByRole('button',{name:'制作公司丙',exact:true});
  for (const alias of ['海の工房','蓝工房']) {
    await field.fill(alias);
    await expect(studio).toContainText('2',{timeout:1400});
  }
  await studio.click();
  await expect(page.locator('[data-anime-id]')).toHaveCount(2);
  await panel.getByRole('checkbox').check();
  for (let i=0;i<2;i++) await page.locator('[data-anime-id] .save-card').first().click();
  await expect(page.getByText('匹配的作品已全部加入追番')).toBeVisible({timeout:1400});
  await page.getByRole('button',{name:'显示已收藏作品'}).click();
  await expect(page.locator('[data-anime-id]')).toHaveCount(2);
  await expect(studio).toHaveAttribute('aria-pressed','true');
  await field.fill('完全不存在的制作方');
  await expect(panel.locator('.studio-count')).toHaveText('0 家');
  await expect(panel.getByText('没有匹配的制作公司')).toBeVisible();
  await expect(studio).toHaveAttribute('aria-pressed','true');
});

test('短屏触摸下的详情站内入口与外链热区相互独立', async ({ browser,baseURL }) => {
  const page = await browser.newPage({baseURL, hasTouch:true, isMobile:true, viewport:{width:320,height:660}});
  try {
    await page.goto('/#/anime/bgm:1');
    await expect(page.locator('.detail-tags [data-discover]').first()).toBeVisible();
    const small = await page.locator('main [data-discover], main .credit-external').evaluateAll(elements => elements.flatMap(node=>{
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height) return [];
      const next = node.nextElementSibling?.getBoundingClientRect();
      const overlap = next && next.top < box.bottom && next.left < box.right;
      return box.width < 44 || box.height < 44 || overlap ? [node.textContent] : [];
    }));
    expect(small).toEqual([]);
    await page.locator('.detail-tags [data-discover]').first().tap();
    await expect(results(page)).toHaveCount(1);
    await page.getByRole('button',{name:'筛选作品'}).tap();
    const dialog = page.getByRole('dialog',{name:'筛选作品'});
    await dialog.getByRole('button',{name:'更多条件'}).tap();
    const role = dialog.getByRole('combobox',{name:'主创职位'});
    await expect(role).toBeInViewport();
    await role.tap();
    await dialog.getByRole('option',{name:'导演',exact:true}).tap();
    const field = dialog.getByRole('searchbox',{name:'按姓名查找主创'});
    await field.tap();
    await page.setViewportSize({width:320,height:400});
    await field.fill('导演');
    await expect(dialog.getByRole('option',{name:/監督甲/})).toBeInViewport();
    await expect(field).toBeInViewport();
    await expect(dialog.getByRole('button',{name:'取消筛选'})).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(role).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button',{name:'筛选作品'})).toBeFocused();
  } finally {await page.close()}
});

test('直达详情后按快捷键搜索，返回还保留原来的返回目标', async ({page}) => {
  await page.goto('/#/anime/bgm:1');
  await expect(page.getByRole('link', { name:'返回番表' })).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('link', { name:'返回作品详情' })).toBeVisible();
  await back(page);
  await expect(page.getByRole('link', { name:'返回番表' })).toBeVisible();
  await back(page);
  await expect(page).toHaveURL(/#\/weekly$/);
});

test('同一职位能直接换人，选择另一个职位查找时显示当前生效的主创', async ({page}) => {
  await page.goto('/#/search');
  await page.getByRole('button',{name:'筛选作品'}).click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('button',{name:'更多条件'}).click();
  const position = panel.getByRole('combobox',{name:'主创职位'});
  const find = async (role: string) => {
    await position.click();
    await panel.getByRole('option',{name:role,exact:true}).click();
  };
  await find('导演');
  await panel.getByRole('option',{name:/导演甲.*監督甲/}).click();
  await find('导演');
  await panel.getByRole('option',{name:/导演甲.*別人/}).click({timeout:2300});
  await find('编剧');
  await expect(panel.getByRole('button',{name:'移除主创 导演甲'})).toContainText('导演 · 导演甲');
  await panel.getByRole('button',{name:/收起筛选|查看 1 部/}).click();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('漫长的夏日');
});

test('小屏切换评分排序保持首行高度，完整选项仍能读到', async ({page}) => {
  await page.goto('/#/search');
  for(const width of [390, 320]) {
    await page.setViewportSize({width,height:740});
    await search(page).fill('历史分页样本');
    await expect(results(page)).toHaveCount(12);
    const pick = page.getByRole('combobox',{name:'结果排序'});
    await pick.click();
    const full = page.getByRole('option',{name:'评分从高到低',exact:true});
    await expect(full).toBeVisible();
    await full.click();
    await expect(results(page)).toHaveCount(12);
    const line=await page.locator('.catalog-search-meta').boundingBox();
    expect(line!.height).toBeLessThanOrEqual(46);
    await pick.click();
    await page.getByRole('option',{name:'相关性',exact:true}).click();
  }
});

test('同一搜索页粘贴角色链接后，前进和后退分别恢复两次查询', async ({page}) => {
  await page.goto('/#/anime/bgm:1');
  const anchor = page.locator('.cast-character [data-discover]').first();
  const href = await anchor.getAttribute('href');
  await page.locator('.site-header .global-search').click();
  await search(page).fill('历史分页样本');
  await expect(results(page)).toHaveCount(12);
  const selected = page.getByRole('button', {name: /移除.*角色.*主角甲/});
  await page.goto(new URL(href!, page.url()).href);
  await expect(selected).toBeVisible({timeout:2300});
  await expect(results(page)).toHaveCount(3);
  await page.goBack();
  await expect(search(page)).toHaveValue('历史分页样本');
  await expect(results(page)).toHaveCount(12);
  await page.goForward();
  await expect(selected).toBeVisible();
  await expect(results(page)).toHaveCount(3);
});

test('多名声优仅主角无结果时，取消仅主角可保留两人重新查询', async ({page}) => {
  await page.goto('/#/search');
  for (const name of ['声优0', '声优1']) {
    await search(page).fill(name);
    await page.getByRole('option', {name:new RegExp(name)}).first().click();
  }
  await expect(results(page)).toHaveCount(1);
  await page.getByRole('button', {name:'仅主角', exact:true}).click();
  const empty = page.locator('.catalog-search-empty');
  await expect(empty).toContainText('共同出演');
  await empty.getByRole('button', {name:'取消仅主角'}).click();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('声优0');
  await expect(results(page)).toContainText('声优1');
  await expect(page.getByRole('button', {name:'仅主角', exact:true})).toHaveAttribute('aria-pressed', 'false');
});
