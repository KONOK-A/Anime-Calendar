import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { parseFilmarksDirectory, matchFilmarks } from '../server/filmarks-index.js';
import { supplementCatalog } from '../server/catalog-supplement.js';
import { normalizeCatalog } from '../server/normalize.js';
import { applyCatalogFact } from '../server/catalog-facts.js';
import { rawCatalog } from './fixtures.js';
import { normalizeRatingLinks } from '../server/rating-links.js';

async function shipped() {
  return normalizeRatingLinks(JSON.parse(await readFile(new URL('../data/rating-links.json', import.meta.url), 'utf8')));
}

it('验证跨站编号指向作品本身，不把同名电影或错误的间接关联写入评分', async () => {
  const links = await shipped();
  expect(links.get('bgm:321885')?.filmarks).toEqual({ seriesId: 1874, seasonId: 2452 });
  expect(links.get('bgm:4014')?.filmarks).toEqual({ movieId: 13785 });
  expect(links.get('bgm:66991')?.filmarks).not.toEqual({ movieId: 53118 });
  expect(links.get('bgm:8465')?.filmarks).not.toEqual({ movieId: 14736 });
  expect(links.get('bgm:8465')?.filmarks).toEqual({ movieId: 20587 });
});

const show = { id: 'bgm:100', originalTitle: '光と海（第２期）', aliases: ['光与海 第二季'], type: 'tv' as const, begin: '2024-12-31T16:30:00Z' };
const entry = { title: '光と海 第2期', date: '2025-01-01', url: 'https://filmarks.com/animes/8/23' };

it('仅根据编号以外的作品资料盲配，按日本日历日核对，跨年不丢失且去除重复目录页', () => {
  const result = matchFilmarks([show], [entry, { ...entry }]);
  expect(result).toEqual([{ id: show.id, url: entry.url, basis: 'original', days: 0 }]);
  expect(matchFilmarks([show], [{ ...entry, date: '2024-12-31' }])).toMatchObject([{ id: show.id, days: 1 }]);
  expect(matchFilmarks([show], [{ ...entry, date: '2024-12-30' }])).toEqual([]);
});

it('一对多、多对一、同季挂在不同系列或多页日期冲突时拒绝自动配对', () => {
  const second = { ...entry, url: 'https://filmarks.com/animes/8/99' };
  for (const rows of [[entry, second], [entry, { ...entry, date: '2024-12-31' }], [entry, { ...entry, url: 'https://filmarks.com/animes/9/23' }]]) {
    expect(matchFilmarks([show], rows)).toEqual([]);
    expect(matchFilmarks([show], [...rows].reverse())).toEqual([]);
  }
  expect(matchFilmarks([show, { ...show, id: 'bgm:101' }], [entry])).toEqual([]);
});

it('不消去季数、分篇、重映或电影版本信息，附赠篇不能借正篇的分数', () => {
  for (const patch of [{ title: '光と海 第1期' }, { title: '光と海 第2期 第2クール' }, { title: '光と海 第2期 前編' },
    { date: '2025-02-31' }, { url: 'https://filmarks.com/movies/23' }, { url: entry.url + '?preview=1' }]) {
    expect(matchFilmarks([show], [{ ...entry, ...patch }])).toEqual([]);
  }
  for (const work of [{ ...show, type: 'ova' as const }, { ...show, type: 'ova' as const, edition: 'oad' as const },
    { ...show, edition: 'special' as const }]) {
    expect(matchFilmarks([work], [entry])).toEqual([]);
  }
  const movie = { ...show, type: 'movie' as const, originalTitle: '劇場版 光と海', begin: '1989-07-29' };
  const listing = { title: '光と海', url: 'https://filmarks.com/movies/123', date: movie.begin };
  expect(matchFilmarks([movie], [listing])).toMatchObject([{ id: show.id, days: 0 }]);
  expect(matchFilmarks([movie], [{ ...listing, date: '1989-07-30' }])).toEqual([]);
  expect(matchFilmarks([movie], [{ ...listing, title: '光と海（4Kデジタルリマスター）' }])).toEqual([]);
});

it('只通过别名命中的作品标记为待复核，别名也参与消歧', () => {
  const translated = { ...entry, title: '光与海 第二季' };
  expect(matchFilmarks([show], [translated])).toEqual([{ id: show.id, url: entry.url, basis: 'alias', days: 0 }]);
  expect(matchFilmarks([show, { ...show, id: 'bgm:101', originalTitle: '光与海 第二季' }], [translated])).toEqual([]);
});

it('首季补充字样和独立附赠篇只进入人工复核，不能自动代替其他季度', () => {
  const plain = { ...show, originalTitle: '迷宮図書館', aliases: [] };
  const first = { ...entry, title: '迷宮図書館 第1期' };
  expect(matchFilmarks([plain], [first])).toMatchObject([{ id: plain.id, basis: 'review' }]);
  for (const title of ['迷宮図書館 第2期', '迷宮図書館 第1クール', '迷宮図書館 総集編']) {
    expect(matchFilmarks([plain], [{ ...entry, title }])).toEqual([]);
  }
  const ova = { ...plain, type: 'ova' as const, originalTitle: 'OVA 迷宮図書館 番外編' };
  expect(matchFilmarks([ova], [{ ...entry, title: ova.originalTitle }])).toMatchObject([{ basis: 'review' }]);
  expect(matchFilmarks([ova], [{ ...entry, title: ova.originalTitle, date: '2025-01-02' }])).toEqual([]);
  expect(matchFilmarks([{ ...plain, begin: '2025-01' }], [{ ...entry, title: plain.originalTitle }])).toEqual([]);
});

it('列表页的结构化作品顺序与卡片顺序不同时按链接和标题归属日期，不读取评论时间或星级', () => {
  const json = JSON.stringify({ '@type': 'ItemList', itemListElement: [
    { name: '光と海 第2期', url: entry.url },
    { name: '海の向こう', url: 'https://filmarks.com/animes/7/15' },
    { name: '光と海 劇場版', url: 'https://filmarks.com/movies/22' },
    { name: '別作品', url: 'https://example.org/animes/8/23' },
  ] });
  const html = '<script type="application/ld+json">' + json + '</script>' +
    '<div class="p-content-cassette__title-wrapper"><h3>海の向こう</h3>公開日：2024年03月05日<a href="/animes/7/15"></a></div>' +
    '<div class="p-content-cassette__title-wrapper"><h3>光と海 第2期</h3>公開日：2025年01月01日<a href="/animes/8/23"></a>' +
    '<div class="p-content-cassette__reviews">公開日：2024年05月01日</div></div>';
  expect(parseFilmarksDirectory(html, 'anime')).toEqual([entry,
    { title: '海の向こう', url: 'https://filmarks.com/animes/7/15', date: '2024-03-05' }]);
  expect(parseFilmarksDirectory(html.replace('2025年01月01日', '未定'), 'anime')[0]?.date).toBe('');
  expect(parseFilmarksDirectory(html.replace('href="/animes/8/23"', 'href="/animes/8/24"'), 'anime')[0]?.date).toBe('');
  expect(() => parseFilmarksDirectory('<html>unavailable</html>', 'anime')).toThrow();
});

it('日文标题引号、前后篇括号和英文季序仅统一写法，区分同日第一部和第二部', () => {
  const movies = [1, 2].map(n => ({ ...show, id: 'bgm:' + n, type: 'movie' as const, originalTitle: '劇場版 星旅 第' + n + '章' }));
  const film = { ...entry, url: 'https://filmarks.com/movies/5', title: '劇場版「星旅」第2章' };
  expect(matchFilmarks(movies, [film])).toEqual([{ id: 'bgm:2', url: film.url, days: 0, basis: 'original' }]);
  const part = { ...show, originalTitle: '星旅 2nd Season（後編）' };
  expect(matchFilmarks([part], [{ ...entry, title: '星旅 Season2 後編' }])).toHaveLength(1);
  expect(matchFilmarks([part], [{ ...entry, title: '星旅 Season2 前編' }])).toHaveLength(0);
  expect(matchFilmarks([part], [{ ...entry, title: '星旅 Season2' }])).toHaveLength(0);
});

it('仅已核实的独立 OVA 和特别篇可使用电影详情页，不修改本地作品种类', () => {
  const base = normalizeCatalog(rawCatalog);
  const links = normalizeRatingLinks({ version: 1, links: [1, 2].map(n => ({
    animeId: 'bgm:' + n, filmarks: { movieId: n }, sourceUrl: 'https://filmarks.com/movies/' + n,
  })) });
  base.items[1]!.type = 'ova';
  const original = supplementCatalog(base, [], links);
  expect(original.items[0]?.filmarksUrl).toBeUndefined();
  expect(original.items[1]).toMatchObject({ type: 'ova', filmarksUrl: 'https://filmarks.com/movies/2' });
  const facts = new Map([['bgm:1', { edition: 'special' as const, episodes: 1 }]]);
  const special = supplementCatalog(base, [], links, facts).items[0]!;
  expect(applyCatalogFact(special, facts.get(special.id))).toMatchObject({ type: 'tv', edition: 'special', filmarksUrl: 'https://filmarks.com/movies/1' });
  expect(base.items[0].filmarksUrl).toBeUndefined();
});

it('电影原版、重制版和同日不同篇各用自己的 ID，拒绝把 OAD 合集拆给多个作品', async () => {
  const links = await shipped();
  expect(links.get('bgm:305')?.filmarks).toEqual({ movieId: 3590 });
  expect(links.get('bgm:840')?.filmarks).toEqual({ movieId: 3904 });
  expect(links.get('bgm:43581')?.filmarks).toEqual({ movieId: 55891 });
  expect(links.get('bgm:97305')?.filmarks).toEqual({ movieId: 55892 });
  expect(links.get('bgm:395378')?.filmarks).toEqual({ seriesId: 3702, seasonId: 5000 });
  expect(links.get('bgm:268726')?.filmarks).toEqual({ seriesId: 4417, seasonId: 5957 });
  expect(links.get('bgm:88473')?.filmarks).toEqual({ movieId: 98541 });
  expect(links.get('bgm:269918')?.filmarks).not.toEqual({ seriesId: 860, seasonId: 635 });
  expect(links.get('bgm:302672')?.filmarks).not.toEqual({ seriesId: 1332, seasonId: 1772 });
  for (const id of ['bgm:80993', 'bgm:110049', 'bgm:221781']) {
    expect(links.get(id)?.filmarks).not.toEqual({ seriesId: 5107, seasonId: 6986 });
  }
});

it('明确标注为 0 部的年份是有效空目录，避免将连续空年份误判为访问故障', () => {
  expect(parseFilmarksDirectory('<title>1964年製作アニメ おすすめ人気ランキング 0作品| Filmarksアニメ</title>', 'anime')).toEqual([]);
  expect(() => parseFilmarksDirectory('<title>1964年製作アニメ おすすめ人気ランキング 10作品| Filmarksアニメ</title>', 'anime')).toThrow();
  expect(() => parseFilmarksDirectory('<html>0作品</html>', 'anime')).toThrow();
});
