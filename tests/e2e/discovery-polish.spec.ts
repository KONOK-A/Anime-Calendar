import { test, expect, type Page } from '@playwright/test';

const input = (page: Page) => page.getByRole('searchbox', { name: '搜索全站作品' });
const results = (page: Page) => page.locator('.catalog-search-results li');
const more = (page: Page) => page.getByRole('button', { name: '更多匹配', exact: true });

test('季度的全站搜索只放开季度，沿用制作方等条件，返回仍保留本季选择', async ({ page }) => {
  await page.goto('/#/season/2026/4');
  await page.getByRole('button', { name: '更多筛选' }).click();
  const panel = page.locator('#season-filters');
  await panel.getByRole('button', { name: '星星社', exact: true }).click();
  await expect(page.locator('[data-anime-id]')).toHaveCount(1);
  await page.getByRole('link', { name: '全站搜索', exact: true }).click();
  await expect(page.getByRole('button', { name: '移除 星星社' })).toBeVisible({ timeout: 1800 });
  await expect(results(page)).toHaveCount(2);
  await expect(results(page).last()).toContainText('漫长的夏日');
  await page.getByRole('link', { name: '返回季度目录' }).click();
  await expect(page.locator('[data-anime-id]')).toHaveCount(1);
  await page.getByRole('button', { name: '更多筛选' }).click();
  await expect(panel.getByRole('button', { name: '星星社', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('button', { name: '校园', exact: true }).click();
  await panel.getByRole('checkbox').check();
  await page.getByLabel('作品类型', { exact: true }).selectOption('tv');
  await page.getByLabel('作品排序', { exact: true }).selectOption('rating');
  await page.getByRole('searchbox', { name: '搜索作品', exact: true }).fill('音符');
  await page.getByRole('link', { name: '全站搜索', exact: true }).click();
  await expect(input(page)).toHaveValue('音符');
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first()).toContainText('放课后的音符');
  const expand = page.getByRole('button', { name: /另 \d+ 项/ });
  if (await expand.count()) await expand.click();
  for (const name of ['校园', '星星社', 'TV', '隐藏已收藏']) {
    await expect(page.getByRole('button', { name: '移除 ' + name, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('combobox', { name: '结果排序' })).toContainText('评分');
});

test('展开名称候选后翻作品页会收起候选，不把下一页误报成没有名称', async ({ page }) => {
  await page.goto('/#/search');
  await input(page).fill('历史分页样本');
  await more(page).click();
  const groups = page.getByRole('group', { name: '匹配类型' });
  await groups.getByRole('button', { name: '角色' }).click();
  await expect(page.getByRole('option', { name: /配角1.*星旅/ })).toBeVisible();
  const pager = page.getByRole('navigation', { name: '搜索结果分页', exact: true });
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(results(page).first()).toContainText('历史分页样本13');
  await expect(page.getByText(/没有匹配的(名称|角色)/)).toHaveCount(0, { timeout: 1200 });
  await expect(groups).toHaveCount(0);
  await pager.getByRole('button', { name: '上一页' }).click();
  await expect(results(page).first()).toContainText('历史分页样本1');
  await expect(groups).toHaveCount(0);
  await expect(more(page)).toBeVisible();
  await more(page).click();
  await expect(groups.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
});

test('已有筛选时，人物候选不会盖住片名全部被排除的提示', async ({ page }) => {
  await page.goto('/#/search');
  await input(page).fill('推理');
  await page.getByRole('option', { name: /题材.*推理/ }).click();
  await input(page).fill('音符');
  await expect(page.getByText('没有符合条件的作品')).toBeVisible({ timeout: 1800 });
  await expect(page.locator('.catalog-search-empty')).toContainText('片名匹配 1 部');
  await expect(page.getByRole('button', { name: '移除 推理' })).toBeVisible();
  await page.getByRole('button', { name: '移除 推理' }).click();
  await expect(input(page)).toHaveValue('音符');
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('放课后的音符');
});

test('已有制作方时优先展示作品，窄屏首条不被底栏挡住，仍可用键盘查关联', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto('/#/search');
  await input(page).fill('星星社');
  await page.getByRole('option', { name: /动画制作.*星星社/ }).click();
  await input(page).fill('音符');
  await expect(results(page)).toHaveCount(1);
  await expect(page.getByRole('listbox', { name: '相关匹配' })).toHaveCount(0, { timeout: 1050 });
  const box = await results(page).first().boundingBox();
  expect(box!.y + box!.height).toBeLessThan((await page.locator('.main-nav').boundingBox())!.y);
  await expect(more(page)).toBeVisible();
  await input(page).press('ArrowDown');
  await expect(page.getByRole('option', { name: /主角甲/ })).toHaveAttribute('aria-selected', 'true');
  await input(page).press('Escape');
  await expect(page.getByRole('option', { name: /主角甲/ })).toHaveCount(0);
  await more(page).click();
  await page.getByRole('option', { name: /主角甲/ }).click();
  await expect(input(page)).toHaveValue('');
  await expect(results(page)).toHaveCount(2);
  await expect(page.getByRole('button', { name: '移除 星星社' })).toBeVisible();
});

test('没有额外名称时不提供空入口，真实角色别名仍可展开', async ({ page }) => {
  await page.goto('/#/search');
  await input(page).fill('漫长的夏日');
  await expect(results(page)).toHaveCount(1);
  await expect(more(page)).toHaveCount(0, { timeout: 1200 });
  await input(page).fill('星旅');
  await expect(results(page)).toContainText('星旅');
  await more(page).click();
  await page.getByRole('option', { name: /角色.*主角甲/ }).click();
  await expect(results(page)).toHaveCount(3);
  await expect(input(page)).toHaveValue('');
});

test('关键词无匹配时只清空关键词，片名被筛掉时点名可移除的条件，不牺牲隐藏已收藏', async ({ page }) => {
  await page.goto('/#/search');
  await page.getByRole('button', { name: '推理', exact: true }).click();
  await page.getByRole('button', { name: '筛选作品' }).click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: /查看 2 部|收起筛选/ }).click();
  const empty = page.locator('.catalog-search-empty');
  await input(page).fill('不存在的作品甲乙丙');
  await expect(empty.getByRole('button', { name: '清空关键词' })).toBeVisible({ timeout: 1800 });
  await empty.getByRole('button', { name: '清空关键词' }).click();
  await expect(input(page)).toHaveValue('');
  await expect(results(page)).toHaveCount(2);
  await input(page).fill('音符');
  await empty.getByRole('button', { name: /移除.*推理/ }).click();
  await expect(input(page)).toHaveValue('音符');
  await expect(results(page)).toContainText('放课后的音符');
  await expect(page.getByRole('button', { name: '移除 隐藏已收藏' })).toBeVisible();
});

test('无结果时窄屏的组合条件可以直接逐项撤销，不必先展开或重置', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/search');
  await page.getByRole('button', { name: '校园', exact: true }).click();
  await page.getByRole('button', { name: '筛选作品' }).click();
  const panel = page.locator('#discovery-filters');
  for (const name of ['音乐', '推理']) await panel.getByRole('button', { name, exact: true }).click();
  await panel.getByRole('button', { name: '查看 0 部' }).click();
  await expect(page.locator('.catalog-search-empty')).toBeVisible();
  await expect(page.getByRole('button', { name: '移除 推理' })).toBeVisible({ timeout: 1300 });
  await page.getByRole('button', { name: '移除 音乐' }).click();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('星旅');
  await expect(page.getByRole('button', { name: '移除 校园' })).toBeVisible();
  await expect(page.getByRole('button', { name: '移除 推理' })).toBeVisible();
});

test('多家制作方取并集，零结果时一次解除制作方限制并保留片名', async ({ page }) => {
  await page.goto('/#/search');
  for (const studio of ['制作公司丙', '星星社']) {
    await input(page).fill(studio);
    await page.getByRole('option', { name: new RegExp('动画制作.*' + studio) }).click();
  }
  await input(page).fill('历史分页样本');
  const empty = page.locator('.catalog-search-empty');
  await expect(empty).toContainText('片名匹配 25 部');
  await expect(empty.getByRole('button', { name: '取消制作方限制' })).toBeVisible({timeout:1300});
  await empty.getByRole('button', { name: '取消制作方限制' }).click();
  await expect(input(page)).toHaveValue('历史分页样本');
  await expect(results(page)).toHaveCount(12);
  await expect(page.getByText('找到 25 部作品')).toBeVisible();
});

test('手机同时命中片名和多个角色时首条作品完整可见，展开仍能选其余角色', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/#/search');
  await input(page).fill('音符');
  await expect(results(page)).toHaveCount(1);
  const names = page.getByRole('listbox', { name: '相关匹配' }).getByRole('option');
  await expect(names).toHaveCount(1, { timeout: 1200 });
  const first = await results(page).first().boundingBox();
  expect(first!.y + first!.height).toBeLessThan((await page.locator('.main-nav').boundingBox())!.y);
  await more(page).click();
  await expect(names).toHaveCount(2);
  await page.getByRole('option', { name: /配角1/ }).click();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('星旅');
});

test('季度全站搜索通过原生链接在新标签页打开也保留筛选，地址不携带收藏名单', async ({ page, context }) => {
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1', JSON.stringify(['bgm:1015'])));
  await page.goto('/#/season/2026/4');
  await page.getByRole('button', { name: '更多筛选' }).click();
  const panel = page.locator('#season-filters');
  await panel.getByRole('button', { name: '星星社', exact: true }).click();
  await panel.getByRole('checkbox').check();
  await page.getByRole('searchbox', { name: '搜索作品', exact: true }).fill('音符');
  const link = page.getByRole('link', { name: '全站搜索', exact: true });
  const url = new URL((await link.getAttribute('href'))!, page.url());
  expect(url.search).toBe('');
  expect(decodeURIComponent(url.hash)).not.toContain('1015');
  const tab = await context.newPage();
  await tab.goto(url.href);
  await expect(input(tab)).toHaveValue('音符', { timeout: 1400 });
  await expect(tab).toHaveURL(/#\/search$/);
  await expect(tab.getByRole('button', { name: '移除 星星社' })).toBeVisible();
  await expect(tab.getByRole('button', { name: '移除 隐藏已收藏' })).toBeVisible();
  await expect(results(tab)).toHaveCount(1);
  await expect(results(tab).first()).toContainText('放课后的音符');
  await expect(page).toHaveURL(/#\/season\/2026\/4$/);
});

test('季度多选超出全站上限时保留选择并给出提示，减至十二家仍能带走条件', async ({ page }) => {
  const studios = Array.from({length: 13}, (_, i) => ({id:i + 1, label:'工作室' + (i + 1)}));
  await page.route('**/api/catalog/discovery?season=2026-4', route => route.fulfill({ json:{
    season:'2026-4', available:true, studios, works:{'bgm:1':{tags:[],studios:studios.map(s => s.id)}},
  } }));
  await page.goto('/#/season/2026/4');
  await page.getByRole('button', {name:'更多筛选'}).click();
  const panel = page.locator('#season-filters');
  await panel.getByRole('button', {name:'更多动画制作'}).click();
  for (const {label} of studios) await panel.getByRole('button',{name:label,exact:true}).click();
  const open = page.getByRole('link',{name:'全站搜索',exact:true});
  await open.press('Enter');
  await expect(page.getByText(/全站搜索最多选择 12 家/)).toBeVisible();
  await expect(page).toHaveURL(/season\/2026\/4$/);
  await panel.getByRole('button',{name:'工作室13',exact:true}).click();
  await open.click();
  await expect(results(page)).toHaveCount(2);
  await page.getByRole('button', {name:/另 \d+ 项/}).click();
  await expect(page.getByRole('button', {name:/移除 工作室/})).toHaveCount(12);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});

test('超长制作公司名称在空结果操作中仍是单行，键盘可读全名并撤销', async ({ page }) => {
  await page.setViewportSize({width:320,height:640});
  const name = '东京Studio' + 'Animation'.repeat(9);
  await page.route('**/api/catalog/search?*',async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('q') !== '长公司') return route.continue();
    await route.fulfill({json:{available:true,items:[],total:0,titleTotal:0,page:1,
      suggestions:[{kind:'studio',id:13,label:name}]}});
  });
  await page.goto('/#/search');
  await input(page).fill('长公司');
  await page.getByRole('option', { name: /东京Studio/ }).click();
  await input(page).fill('星旅');
  const undo = page.locator('.catalog-search-empty').getByRole('button', { name: '移除「' + name + '」', exact:true });
  await expect(undo).toBeVisible();
  const box = await undo.boundingBox();
  expect(box!.height).toBeLessThanOrEqual(48);
  expect(box!.y + box!.height).toBeLessThan((await page.locator('.main-nav').boundingBox())!.y);
  await undo.press('Enter');
  await expect(input(page)).toBeFocused();
  await expect(results(page)).toHaveCount(1);
  await expect(results(page)).toContainText('星旅');
});
