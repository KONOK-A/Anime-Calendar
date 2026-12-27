import { test, expect } from '@playwright/test';

test('制作公司候选、键盘选择、详情返回和移除', async ({ page }) => {
  await page.goto('/#/search');
  const input = page.getByRole('searchbox', { name: '搜索全站作品' });
  await input.fill('蓝工房');
  await expect(page.getByRole('option', { name: /制作公司丙/ })).toBeVisible();
  await expect(page.getByText('没有找到匹配的作品')).toHaveCount(0);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(2);
  await page.locator('.catalog-search-results').getByRole('link', { name: /星旅/ }).click();
  await page.getByRole('link', { name: '返回搜索结果', exact: true }).click();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(2);
  await page.getByRole('button', { name: /移除.*制作公司丙/ }).click();
  await expect(page.locator('.catalog-search-results')).toHaveCount(0);
});

test('声优与题材组合后可切换主角范围，主创按职位筛选', async ({ page }) => {
  await page.goto('/#/search');
  const input = page.getByRole('searchbox', {name: '搜索全站作品'});
  const rows = page.locator('.catalog-search-results li');
  await input.fill('声优零');
  await page.getByRole('option', {name: /声优0/}).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({hasText:'星旅'})).toContainText('声优0 饰 主角甲 · 主角');
  await page.getByRole('button', {name:'仅主角'}).click();
  await expect(rows).toHaveCount(1);
  await input.fill('校园');
  await page.getByRole('option', {name:/题材.*校园/}).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', {name:'清空筛选', exact:true}).first().click();
  await input.fill('导演甲');
  await page.getByRole('option', {name:/監督甲/}).click();
  await page.getByRole('button', {name:'音乐',exact:true}).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('音乐 · 导演甲');
  await page.reload();
  await expect(rows).toContainText('音乐 · 导演甲');
});

test('空输入即可挑选标签，包含与排除互斥，手机撤销不影响原结果', async ({page}, info) => {
  await page.goto('/#/search');
  const mobile = info.project.name === 'mobile';
  const trigger = page.getByRole('button', {name:'筛选作品'});
  await trigger.click();
  const panel = page.locator('#discovery-filters');
  const tag = panel.getByRole('button', {name:'校园', exact:true});
  await tag.click();
  if (mobile) {
    await expect(panel.getByRole('button', {name:'查看 2 部'})).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.locator('.catalog-search-results')).toHaveCount(0);
    await trigger.click();
    await tag.click();
  }
  await panel.getByRole('button',{name:'排除',exact:true}).click();
  await tag.click();
  await expect(tag).toHaveAttribute('data-state','exclude');
  await panel.getByRole('button',{name:'包含',exact:true}).click();
  await tag.click();
  await panel.getByRole('button',{name:'推理',exact:true}).click();
  await panel.getByRole('button',{name: mobile ? '查看 1 部' : '收起筛选',exact:true}).click();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(1);
  await expect(page.locator('.catalog-search-results li')).toContainText('星旅');
  await expect(trigger).toBeFocused();
});

test('收藏只在本地扣除，末页收藏后总数与页内条目同步更新', async ({page}, info) => {
  const params: string[] = [];
  await page.addInitScript(() => localStorage.setItem('anime-calendar:favorites:v1',JSON.stringify(['bgm:1000','bgm:5'])));
  await page.goto('/#/search');
  await page.getByRole('searchbox',{name:'搜索全站作品'}).fill('历史分页样本');
  await expect(page.locator('.catalog-search-results li')).toHaveCount(12);
  await page.getByRole('button',{name:'筛选作品'}).click();
  const panel=page.locator('#discovery-filters');
  page.on('request',req=>{ if(req.url().includes('/api/catalog/search'))params.push(decodeURIComponent(req.url())); });
  await panel.getByRole('checkbox',{name:'隐藏已收藏'}).check();
  await panel.getByRole('button',{name:info.project.name==='mobile'?'查看 24 部':'收起筛选'}).click();
  await expect(page.getByText('找到 24 部作品')).toBeVisible();
  expect(params.some(p=>p.includes('idsOnly=1'))).toBe(true);
  expect(params.some(p=>p.includes('bgm:1000')||p.includes('bgm:5'))).toBe(false);
  const nav=page.getByRole('navigation',{name:'搜索结果分页',exact:true});
  await nav.getByRole('button',{name:'下一页'}).click();
  await expect(nav).toContainText('2 / 2');
  await page.locator('.catalog-search-results li button').last().click();
  await expect(page.getByText('找到 23 部作品')).toBeVisible();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(11);
});

test('隐藏已收藏后最后一页变空会回退一页，失败重试不丢条件', async ({page}, info) => {
  await page.goto('/#/search');
  const input = page.locator('#catalog-search');
  await input.fill('历史分页样本');
  await expect(page.locator('.catalog-search-results li')).toHaveCount(12);
  await page.getByRole('button', {name:'筛选作品'}).click();
  const panel = page.locator('#discovery-filters');
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button',{name:info.project.name==='mobile'?'查看 25 部':'收起筛选'}).click();
  const nav = page.getByRole('navigation',{name:'搜索结果分页',exact:true});
  await expect(nav).toContainText('1 / 3');
  await nav.getByRole('button',{name:'下一页'}).click();
  await expect(nav).toContainText('2 / 3');
  await nav.getByRole('button',{name:'下一页'}).click();
  await expect(nav).toContainText('3 / 3');
  const rows=page.locator('.catalog-search-results li');
  await expect(rows).toHaveCount(1);
  await rows.locator('button').click();
  await expect(nav).toContainText('2 / 2');
  await expect(rows).toHaveCount(12);
  await page.route('**/api/catalog/search?*', r=>r.abort(), {times:1});
  await input.fill('星旅');
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole('button',{name:/移除.*隐藏已收藏/})).toBeVisible();
});

test('本季展开才请求关联，按季筛选与全站同范围一致，重置和切季不残留', async ({page})=>{
  const requests:string[] = [];
  page.on('request',r=>{if(r.url().includes('/api/catalog/discovery?'))requests.push(r.url());});
  await page.goto('/#/season/2026/4');
  const cards=page.locator('[data-anime-id]');
  await expect(cards.first()).toBeVisible();
  expect(requests).toHaveLength(0);
  await page.getByRole('button',{name:'更多筛选'}).click();
  const panel=page.locator('#season-filters');
  await panel.getByRole('button',{name:'校园',exact:true}).click({timeout:3000});
  await panel.getByRole('button',{name:'星星社',exact:true}).click();
  await expect(cards).toHaveCount(1);
  const data=await page.evaluate(async()=>await(await fetch('/api/catalog/search?discover=1&season=2026-4&includeTags=校园&studios=13')).json());
  expect(data.items.map(x=>x.id)).toEqual(['bgm:2']);
  await expect(cards.first()).toHaveAttribute('data-anime-id',data.items[0].id);
  expect(requests).toHaveLength(1);
  await page.reload();
  await expect(cards).toHaveCount(1);
  await page.getByRole('button',{name:'更多筛选'}).click();
  await panel.getByRole('button',{name:'重置'}).click();
  await expect(cards).toHaveCount(4);
  await page.goto('/#/season/2026/3');
  await expect(cards).toHaveCount(1);
  await expect(panel.getByText('校园',{exact:true})).toHaveCount(0);
});

test('从搜索第二页进入作品，按主创再次检索，逐层恢复两份独立的搜索',async ({page})=>{
  await page.goto('/#/search');
  const input=page.locator('#catalog-search');
  await input.fill('历史分页样本');
  const nav=page.getByRole('navigation',{name:'搜索结果分页',exact:true});
  await nav.getByRole('button',{name:'下一页'}).click();
  await expect(nav).toContainText('2 / 3');
  await page.locator('.catalog-search-results a').first().click();
  await expect(page).toHaveURL(/bgm:1012$/);
  await page.locator('.staff-list').getByText('导演甲',{exact:true}).click({timeout:3000});
  await expect(input).toHaveValue('');
  await page.locator('.catalog-search-results a').filter({hasText:'星旅'}).first().click();
  await page.getByRole('link',{name:'返回搜索结果'}).click();
  await expect(page.getByRole('button',{name:/移除.*导演甲/})).toBeVisible();
  await page.getByRole('link',{name:'返回作品详情'}).click();
  await expect(page).toHaveURL(/bgm:1012$/);
  await page.getByRole('link',{name:'返回搜索结果'}).click();
  await expect(input).toHaveValue('历史分页样本');
  await expect(nav).toContainText('2 / 3');
  await page.goForward(); await expect(page).toHaveURL(/bgm:1012$/);
  await page.goForward();
  await expect(page.getByRole('button',{name:/移除.*导演甲/})).toBeVisible();
  await page.goBack(); await page.goBack();
  await expect(input).toHaveValue('历史分页样本');
  await expect(nav).toContainText('2 / 3');
});

test('本季资料延迟不串季，失败后不挡住作品和基础筛选', async ({page})=>{
  let release!:()=>void;
  const pending = new Promise<void>(done=>{ release=done; });
  await page.route('**/api/catalog/discovery?season=2026-4',async route=>{
    await pending;
    await route.continue().catch(()=>{});
  });
  await page.goto('/#/season/2026/4');
  const start=page.waitForRequest('**/api/catalog/discovery?season=2026-4');
  await page.getByRole('button',{name:'更多筛选'}).click();
  await start;
  await page.route('**/api/catalog/discovery?season=2026-3',route=>route.abort(),{times:1});
  try {
    await page.goto('/#/season/2026/3');
    await page.getByRole('button',{name:'更多筛选'}).click();
    await expect(page.getByText(/题材与制作资料暂不可用/)).toBeVisible();
    await expect(page.locator('[data-anime-id="bgm:3"]')).toBeVisible();
    await page.getByRole('button',{name:'重试',exact:true}).click();
    await expect(page.locator('#season-filters').getByRole('button',{name:'推理'})).toBeVisible();
  } finally { release(); }
  await expect(page.locator('#season-filters').getByRole('button',{name:'校园'})).toHaveCount(0);
});

test('详情里的公司、演员、题材直接查询，站外人物入口仍可用',async ({page})=>{
  await page.goto('/#/anime/bgm:1');
  const cast = page.locator('.cast-list li').filter({hasText:'主角甲'});
  await expect(page.locator('.cast-list li').filter({hasText:'配角1'}).getByRole('button', {name:'声优0',exact:true})).toHaveCount(1);
  await expect(cast.getByRole('link',{name:'在 Bangumi 查看声优0'})).toHaveAttribute('href','https://bgm.tv/person/200');
  for(const [locator,expected] of [
    [cast.getByRole('button',{name:'声优0',exact:true}),2],
    [page.locator('.staff-list').getByRole('button',{name:'制作公司丙'}),2],
    [page.locator('.detail-tags').getByRole('button',{name:'日常'}),1],
  ] as const){
    await locator.click({timeout:3500});
    await expect(page.locator('.catalog-search-results li')).toHaveCount(expected);
    await page.getByRole('link',{name:'返回作品详情'}).click();
    await expect(page).toHaveURL(/bgm:1$/);
  }
});

test('按角色找出演作品，系列仅显示一次当前项，可访问相邻作品',async({page})=>{
  await page.goto('/#/search');
  await page.locator('#catalog-search').fill('主角甲');
  await page.getByRole('option',{name:/角色.*主角甲/}).click({timeout:2500});
  await expect(page.locator('.catalog-search-results li')).toHaveCount(3);
  await page.locator('.catalog-search-results a').filter({hasText:'星旅'}).click();
  const series=page.getByRole('region',{name:'系列作品'});
  await expect(series.getByText('当前作品')).toHaveCount(1);
  await expect(series.getByRole('link')).toHaveCount(2);
  await series.getByRole('link',{name:/放课后的音符/}).click();
  await expect(page).toHaveURL(/bgm:2$/);
  await expect(series.getByText('当前作品')).toHaveCount(1);
  await page.goBack();
  await expect(page).toHaveURL(/bgm:1$/);
  await page.getByRole('link',{name:'返回搜索结果'}).click();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(3);
  await page.goto('/#/anime/bgm:5');
  await expect(page.getByRole('heading',{name:'制作阵容'})).toBeVisible();
  await expect(series).toHaveCount(0);
});

test('直接访问全站搜索也可以按年份筛选',async ({page},info)=>{
  await page.goto('/#/search');
  await page.getByRole('button',{name:'筛选作品'}).click();
  const panel=page.locator('#discovery-filters');
  await expect(panel.getByText('目录年份', {exact:true})).toBeVisible();
  await panel.getByRole('combobox',{name:'起始年份'}).click();
  await panel.getByRole('option',{name:'2026 年',exact:true}).click({timeout:2800});
  await panel.getByRole('button',{name:info.project.name==='mobile'?'查看 5 部':'收起筛选'}).click({timeout:3000});
  await expect(page.locator('.catalog-search-results li')).toHaveCount(5);
});
test('跳到另一季详情后，页内返回不在两次搜索中循环', async ({page})=>{
  await page.goto('/#/search');
  const input=page.locator('#catalog-search');
  await input.fill('星旅');
  await page.locator('.catalog-search-results a').first().click();
  await page.locator('.cast-list li').filter({hasText:'主角甲'}).getByRole('button',{name:'声优0',exact:true}).click();
  await page.locator('.catalog-search-results a').filter({hasText:'漫长的夏日'}).click();
  await page.getByRole('region',{name:'系列作品'}).getByRole('link',{name:/放课后的音符/}).click();
  await expect(page).toHaveURL(/bgm:2$/);
  await page.getByRole('link',{name:'返回搜索结果'}).click();
  await page.getByRole('link',{name:'返回作品详情'}).click();
  await expect(page).toHaveURL(/bgm:1$/);
  await page.getByRole('link',{name:'返回搜索结果'}).click();
  await expect(input).toHaveValue('星旅');
});

test('资料缺失直达搜索时提示关联不可用，片名仍可继续搜', async ({page})=>{
  await page.route('**/api/catalog/search?*',route=>{
    const q=new URL(route.request().url()).searchParams.get('q');
    if(q!=='没有这个人')return route.continue();
    return route.fulfill({json:{items:[],total:0,page:1,available:false,suggestions:[]}});
  });
  await page.goto('/#/search');
  await page.locator('#catalog-search').fill('没有这个人');
  await expect(page.getByText(/关联资料暂不可用/)).toBeVisible();
  await page.locator('#catalog-search').fill('星旅');
  await expect(page.locator('.catalog-search-results li')).toHaveCount(1);
});

test('不用先知道姓名也能按职位找主创', async ({page},info)=>{
  await page.goto('/#/search');
  await page.getByRole('button',{name:'筛选作品'}).click();
  const panel=page.locator('#discovery-filters');
  await panel.getByRole('button',{name:'更多条件'}).click();
  await panel.getByRole('combobox',{name:'主创职位'}).click({timeout:2300});
  await panel.getByRole('option',{name:'导演',exact:true}).click();
  await panel.getByRole('option',{name:/导演甲.*監督甲/}).click();
  await panel.getByRole('button',{name:info.project.name==='mobile'?'查看 2 部':'收起筛选'}).click();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(2);
  await expect(page.locator('.catalog-search-results li').first()).toContainText('导演 · 导演甲');
});

test('替换主创保留条件顺序，移除最后一项仅移除实际位于末尾的标签', async ({page}) => {
  await page.goto('/#/search');
  const input = page.locator('#catalog-search');
  await input.fill('导演甲');
  await page.getByRole('option', {name: /監督甲/}).click();
  await input.fill('校园');
  await page.getByRole('option', {name: /题材.*校园/}).click();
  await input.fill('导演甲');
  await page.getByRole('option', {name: /別人/}).click();
  await page.locator('.catalog-search-empty').getByRole('button', { name: '移除「校园」', exact: true }).click();
  await expect(page.getByRole('button', { name: '移除 校园', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', {name: /移除.*导演甲/})).toBeVisible();
  await expect(page.locator('.catalog-search-results li')).toHaveCount(1);
  await expect(page.locator('.catalog-search-results li')).toContainText('漫长的夏日');
});

test('只命中人名时 Esc 收起候选不报无结果，键盘能再次选择', async ({page}) => {
  await page.goto('/#/search');
  const input = page.locator('#catalog-search');
  await input.fill('声优零');
  const voice = page.getByRole('option', {name: /声优0/});
  await expect(voice).toBeVisible();
  await input.press('Escape');
  await expect(voice).toHaveCount(0);
  await expect(input).toHaveValue('声优零');
  await expect(page.getByText('没有找到匹配的作品')).toHaveCount(0);
  await input.press('ArrowDown');
  await expect(voice).toHaveAttribute('aria-selected', 'true');
  await input.press('Enter');
  await expect(page.locator('.catalog-search-results li')).toHaveCount(2);
});

test('输入法合成期间不检索，回车不误选候选，普通片名仍优先', async ({page})=>{
  const calls:string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/catalog/search') calls.push(url.searchParams.get('q')!);
  });
  await page.goto('/#/search');
  const input = page.locator('#catalog-search');
  await input.focus();
  await input.evaluate(el => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    (el as HTMLInputElement).value = 'lan';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  });
  await page.waitForTimeout(240);
  expect(calls).toEqual([]);
  await input.evaluate(el => {
    (el as HTMLInputElement).value = '蓝工房';
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
  await expect(page.getByRole('option',{name:/制作公司丙/})).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('蓝工房');
  await expect(page.locator('.discovery-chips')).toHaveCount(0);
  await input.press('Escape');
  await expect(input).toHaveValue('蓝工房');
  expect(calls).toEqual(['蓝工房']);
});
