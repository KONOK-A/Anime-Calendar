import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databaseName } from '../server/sqlite/database.js';
import { importLocalCatalog } from '../server/sqlite/import.js';
import { archiveRow, inspectArchive, publishArchive } from '../server/archive-builder.js';
import { ARCHIVE_FILE, ArchiveIndex, readArchive, type ArchiveData } from '../server/archive.js';
import { AnimeService } from '../server/service.js';
import { searchCatalog } from '../server/catalog-search.js';
import { getAiringStatus } from '../shared/schedule.js';
import { releaseLabel } from '../shared/work-format.js';
import { rawCatalog, rawCalendar } from './fixtures.js';

const publishedAt = '2026-12-15T21:03:43.000Z';
const sample = {
  id: 42, type: 2, platform: 1, nsfw: false, name: '古い旅', name_cn: '旧日之旅', date: '2007-03-21',
  summary: '离线简介', score: 7.5, score_details: { '6': 2, '8': 6 }, rank: 0,
  infobox: '{{Infobox animanga/TVAnime\r\n|别名= {\r\n[Past Journey]\r\n[昔日旅途]\r\n}\r\n|话数= 12\r\n|播放结束= 2007年6月6日\r\n}}',
  tags: [{ name: '奇幻', count: 20 }], meta_tags: ['日本', 'TV', '小说改'],
};
function snapshot(id = 42): ArchiveData {
  return { version: 1, publishedAt, digest: '1'.repeat(64), rows: [archiveRow({ ...sample, id }, publishedAt)!] };
}
const dirs: string[] = [], services: AnimeService[] = [];
async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'calendar-archive-'));
  dirs.push(dir);
  return dir;
}
async function create(dir: string, date = '2026-12-21', live = false, catalog: unknown = rawCatalog) {
  const requests: string[] = [];
  const service = await AnimeService.open({ directory: dir, overridesPath: join(dir, 'overrides.json'),
    now: () => new Date(date + 'T01:00:00Z'), fetcher: async url => {
      if (url.endsWith('/calendar')) return Response.json(rawCalendar);
      if (url.includes('raw.githubusercontent.com')) return Response.json(catalog);
      requests.push(url);
      if (live && url.endsWith('/subjects/42')) return Response.json({ id: 42, name: '古い旅',
        images: { large: 'https://lain.bgm.tv/poster.jpg' }, eps: 13, summary: '新版简介', rating: { score: 8.1, total: 14 } });
      return new Response(null, { status: 404 });
    } });
  services.push(service);
  await service.refresh();
  return { service, requests };
}
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('Bangumi 历史资料', () => {
  it('动画未来 2015 四部短片以正式公映日入春季，音乐少女与同名 TV 分开', async () => {
    const dir = await folder();
    for (const file of ['catalog-additions.json', 'catalog-facts.json']) {
      await writeFile(join(dir, file), await readFile(new URL('../data/' + file, import.meta.url)));
    }
    const rows = ['クミとチューリップ', '音楽少女', 'ハッピーカムカム', 'アキの奏で'].map((name, i) =>
      archiveRow({ ...sample, id: 108009 + i, name, name_cn: '', platform: i === 1 ? 2 : 3,
        infobox: i === 1 ? '|发售日= ' : '|上映年度=2015年3月22日' }, publishedAt)!);
    rows.push(archiveRow({ ...sample, id: 240366, name: '音楽少女', name_cn: '音乐少女', date: '2018-07-06' }, publishedAt)!);
    await publishArchive(dir, { ...snapshot(), rows });
    const { service } = await create(dir);
    for (const id of [108010, 108009, 108011, 108012]) {
      expect(service.item('bgm:' + id)).toMatchObject({ type: 'movie', begin: '2015-04-17', season: '2015-2' });
    }
    expect(service.item('bgm:240366')).toMatchObject({ type: 'tv', season: '2018-3' });
    const film = { title: '音楽少女', lang: 'ja', type: 'movie', begin: '2015-03-22T16:00:00Z',
      sites: [{ site: 'bangumi', id: '108010' }, { site: 'mal', id: '29511' }, { site: 'aniList', id: '21071' }] };
    const { service: refreshed } = await create(dir, '2026-12-22', false, { ...rawCatalog, items: [...rawCatalog.items, film] });
    expect(refreshed.item('bgm:108010')).toMatchObject({
      type: 'movie', begin: '2015-04-17', externalIds: { mal: 29511, aniList: 21071 },
    });
    expect(refreshed.catalog()!.items.filter(a => a.bangumiId === 108010)).toHaveLength(1);
  });

  it.each(['重启', '离线重导'])('%s时已有独立发行版仍在列，新增同名候选待核', async mode => {
    const dir = await folder();
    const first = archiveRow({ ...sample, platform: 2, infobox: '|发售日=2001年1月8日' }, publishedAt)!;
    // A single withdrawal must stay below the overall catalog shrinkage guard.
    const others = Array.from({ length: 8 }, (_, i) => ({ ...snapshot(100 + i).rows[0]!, name: '旧作' + i, cn: '' }));
    await publishArchive(dir, { ...snapshot(), version: 3, rows: [first, ...others] });
    const { service } = await create(dir);
    expect(service.item('bgm:42')?.begin).toBe('2001-01-08');
    await service.drain();
    const candidate = { ...first, id: 43, date: '2020-07-01' };
    await publishArchive(dir, { ...snapshot(), version: 3, digest: '2'.repeat(64),
      publishedAt: '2026-12-16T00:00:00Z', rows: [candidate, first, ...others] });
    if (mode === '离线重导') {
      await importLocalCatalog(dir, join(dir, 'overrides.json'), { now: new Date('2026-12-21T01:00:00Z') });
    }
    const { service: reopened } = await create(dir);
    expect(reopened.item('bgm:42')?.begin).toBe('2001-01-08');
    expect(reopened.item('bgm:43')).toBeUndefined();
    const db = new DatabaseSync(join(dir, databaseName), { readOnly: true });
    try {
      expect(db.prepare("SELECT source_key FROM review_issues WHERE source='archive' AND reason='same-title'").all())
        .toEqual([{ source_key: '43' }]);
    } finally { db.close(); }
  });
  it.each([3, 4] as const)('同一来源包重提取后使用 v%i 资料，缺包时可从 SQLite 读取该版本', async version => {
    const dir = await folder();
    const ova = archiveRow({ ...sample, platform: 2, infobox: '|发售日=2010年6月18日' }, publishedAt)!;
    await publishArchive(dir, { ...snapshot(), version: 2, rows: [ova] });
    expect((await create(dir)).service.item('bgm:42')?.edition).toBeUndefined();
    await publishArchive(dir, { ...snapshot(), version, rows: [{ ...ova, edition: 'oad' }] });
    expect((await create(dir)).service.item('bgm:42')?.edition).toBe('oad');
    await writeFile(join(dir, ARCHIVE_FILE), 'broken');
    expect((await create(dir)).service.item('bgm:42')?.edition).toBe('oad');
  });
  it('有独立版本证据时保留同名 OVA 和不同卷特典，未核实的撞名只进核查表', async () => {
    const dir = await folder();
    const names = ['星旅 2', '星旅²', '短篇: OAD', '短篇 OAD', '待核', '待核'];
    const rows = names.map((name, index) => archiveRow({ ...sample, id: 501 + index, platform: 2,
      name, name_cn: '', infobox: '|发售日=200' + index + '年1月1日' }, publishedAt)!);
    await publishArchive(dir, { ...snapshot(), version: 2, rows });
    await writeFile(join(dir, 'catalog-additions.json'), JSON.stringify([
      { bangumiId: 504, title: '短篇 OAD', titleCn: '', type: 'ova', begin: '2003-01-01', sourceUrl: 'https://example.org/504' },
    ]));
    await writeFile(join(dir, 'catalog-facts.json'), JSON.stringify({ version: 1, facts: rows.slice(0, 3).map(row => ({
      animeId: 'bgm:' + row.id, sourceUrl: 'https://example.org/' + row.id, releaseDate: row.date, distinctRelease: true,
    })) }));
    const { service } = await create(dir);
    expect(service.catalog()!.items.filter(item => item.type === 'ova').map(item => item.id).sort())
      .toEqual(['bgm:501', 'bgm:502', 'bgm:503', 'bgm:504']);
    const db = new DatabaseSync(join(dir, databaseName), { readOnly: true });
    try {
      expect(db.prepare("SELECT source_key FROM review_issues WHERE source='archive' AND reason='same-title' ORDER BY source_key")
        .all().map(row => row.source_key)).toEqual(['505', '506']);
    } finally { db.close(); }
  });
  it('排除明确的音乐剪辑集，剧情正片附带片头曲花絮仍收录', () => {
    const ova = { ...sample, platform: 2, infobox: '|发售日=2006年10月3日' };
    expect(archiveRow({ ...ova, summary: 'ゲームの挿入歌を用いたミュージッククリップ集。特別編。' }, publishedAt)).toBeNull();
    expect(archiveRow({ ...ova, summary: '故事的终章。另有片头曲 MV 特典。' }, publishedAt)?.include).toBe(true);
  });
  it('本年已发行电影与单篇随书动画使用有效快照分，不把尚未上映和进度未知的多集作品算作已结束', async () => {
    const dir = await folder();
    const rows = [3,2,3,2].map((platform, i) => archiveRow({ ...sample, platform, id:601+i, score_details: { '6': 4, '8': 12 },
      name:'同年作品'+i, name_cn:'同年作品'+i, infobox:'|话数=' + (i === 3 ? 4 : 1)
        + '\n|' + (platform === 3 ? '上映年度' : '发售日') + '=2026年12月' + (i === 2 ? 30 : 10) + '日' }, publishedAt)!);
    await publishArchive(dir,{...snapshot(),version:2,rows});
    const { service, requests } = await create(dir);
    const results = service.searchDiscovery({ filters:{ season:'2026-4', minScore:7 } });
    expect(results?.items.map(i=>i.id)).toEqual(['bgm:601','bgm:602']);
    expect(requests).toEqual([]);
    const { service:expired } = await create(dir, '2026-12-31');
    expect(expired.searchDiscovery({ filters:{ season:'2026-4', minScore:7 } })?.items).toEqual([]);
  });
  it('已核实的剧场先行 OVA 保留原类型，按日本公映日跨季，不把院线日标为发售日', async () => {
    const dir = await folder();
    await writeFile(join(dir, 'catalog-facts.json'), await readFile(new URL('../data/catalog-facts.json', import.meta.url)));
    const ids = [191302, 208825, 208826, 208827, 208829];
    const rows = [...ids, 999].map((id, i) => archiveRow({ ...sample, id, name: '第' + (i + 1) + '话',
      name_cn: '', platform: 2, infobox: id === 208829 ? '|发售日=\n|上映年度=2026年10月9日' : '|发售日=2024年3月27日' }, publishedAt)!);
    await publishArchive(dir, { ...snapshot(), rows });
    const { service } = await create(dir);
    const series = ids.map(id => service.item('bgm:' + id)!);
    expect(series.map(a => a.season)).toEqual(['2017-4', '2019-2', '2021-1', '2023-4', '2026-4']);
    for (const item of series) {
      expect(item.type).toBe('ova');
      expect(releaseLabel(item)).toBe('日本上映');
    }
    expect(series[4].begin).toBe('2026-10-09');
    expect(releaseLabel(service.item('bgm:999')!)).toBe('首次发售');
  });
  it('Annict 的同日补证不能使仅有影院日的 OVA 或未核准的总集重新入库', async () => {
    const dir = await folder();
    const rows = [2, 3, 3].map((platform, i) => archiveRow({ ...sample, platform, id: 501+i,
      name:'新作'+i, name_cn:'新作'+i, infobox:'|上映年度=2026年11月1日',
      meta_tags: i === 1 ? ['总集篇'] : [] }, publishedAt)!);
    await publishArchive(dir,{...snapshot(),version:2,rows});
    const additions = rows.map(row => ({ bangumiId:row.id, title:row.name, titleCn:row.cn, type:row.type,
      begin:'2026-11-01', officialSite:null, sourceUrl:'https://example.org/info' }));
    await writeFile(join(dir,'catalog-supplement.json'), JSON.stringify({ version:1, fetchedAt:publishedAt, data:{batches:{},additions,review:[]} }));
    const { service } = await create(dir);
    expect(service.item('bgm:501')).toBeUndefined();
    expect(service.item('bgm:502')).toBeUndefined();
    expect(service.item('bgm:503')?.type).toBe('movie');
  });
  it('电影与影碟首次扩展时，衔接上映日、片长和随书标识，旧 TV 身份不会被抢占', async () => {
    const archive = new ArchiveIndex();
    archive.restore({ ...snapshot(), rows: [
      archiveRow({ ...sample, id: 1, platform: 1 }, publishedAt)!,
      archiveRow({ ...sample, id: 2, name: '新作', platform: 3,
        infobox: '|上映年度=2026年4月12日\n|片长=93分' }, publishedAt)!,
      archiveRow({ ...sample, id: 3, name: '纸上之旅', platform: 2,
        infobox: '|发售日=2025年7月1日\n|话数=1', summary: '随单行本同捆动画DVD。' }, publishedAt)!,
    ] });
    const { normalizeCatalog } = await import('../server/normalize.js');
    const base = normalizeCatalog({ ...rawCatalog, items: [1, 2, 3].map(id => ({
      ...rawCatalog.items[0], type: id === 2 ? 'movie' : 'ova', sites: [{ site: 'bangumi', id: String(id) }],
    })) });
    const chosen = base.items.filter(item => archive.accepts(item));
    expect(chosen.map(i => i.id)).toEqual(['bgm:2', 'bgm:3']);
    expect(archive.enrich(chosen[0]!, false)).toMatchObject({ begin: '2026-04-12', season: '2026-2' });
    expect(archive.enrich(chosen[1]!, false)).toMatchObject({ begin: '2025-07-01', season: '2025-3', edition: 'oad' });
  });
  it('电影取日本上映日，光盘取发售日，不能把章节数或仅年份伪装成集数与日期', () => {
    const raw = { ...sample, platform: 3, date: '2026-07-20', meta_tags: ['日本', '剧场版'],
      infobox: '|上映年度=2025年12月30日（美国）、2026年1月1日（日本）\n|发售日=2026年7月20日\n|话数=3\n|片长=约63分钟' };
    expect(archiveRow(raw, publishedAt)).toMatchObject({ type: 'movie', date: '2026-01-01', include: true, duration: '约 63 分钟' });
    expect(archiveRow({ ...raw, platform: 2 }, publishedAt)).toMatchObject({ type: 'ova', date: '2026-07-20', include: true });
    expect(archiveRow({ ...raw, infobox: '|上映年度= 2026', date: '2026-01-01' }, publishedAt)?.include).toBeFalsy();
    for (const location of ['臺灣', '印度国际影展', '日本电影节', '北美DVD']) {
      const foreign = { ...raw, infobox: '|上映年度=2025年1月10日（' + location + '）' };
      expect(archiveRow(foreign, publishedAt)?.date).toBe('');
    }
    expect(archiveRow({ ...raw, name: '旧日之旅 総集編' }, publishedAt)?.include).toBeFalsy();
    expect(archiveRow({ ...raw, summary: '同系列的第一部非总集篇剧场动画。' }, publishedAt)?.include).toBe(true);
    expect(archiveRow({ ...raw, meta_tags: [] }, publishedAt)?.include).toBe(false);
  });
  it('上映资料可跨行和跨字段，优先明确的日本公映，不使用其他地区、影展或冲突的日期', () => {
    const movie = (infobox: string) => archiveRow({ ...sample, platform: 3, infobox }, publishedAt);
    expect(movie('|上映年度={\r\n[美国|2000年8月25日]\r\n[日本|2001年4月21日]\r\n}'))
      .toMatchObject({ date: '2001-04-21', releaseRegion: 'JP', include: true });
    expect(movie('|上映年度=2011年7月26日（美国）\n|其他上映年度=2011年9月3日（日本）'))
      .toMatchObject({ date: '2011-09-03', releaseRegion: 'JP' });
    expect(movie('|上映年度=1\n|上映日=2008-10-04')?.date).toBe('2008-10-04');
    expect(movie('|上映年度=2023年6月21日（菲律宾）/2023年6月29日（台湾、香港）/2023年7月7日（日本）')?.date).toBe('2023-07-07');
    expect(movie('|上映年度=2018/01/05(台湾) / 2019/11/29(日本)')?.date).toBe('2019-11-29');
    expect(movie('|上映年度=2015年3月22日（电影节）\n|劇場公開日=2015年4月17日')?.date).toBe('2015-04-17');
    for (const box of [
      '|上映年度={\n[美国|2000年8月25日]\n[日本电影节|2001年4月21日]\n}',
      '|上映日=2015年1月1日(日本)\n|公開日=2015年4月1日（日本）',
      '|上映年度=2000年\n|其他上映年度=2001年4月21日',
      '|上映年度={\n[日本|2019年2月29日]\n}\n|别名={\n[日本|2015年5月5日]\n}',
    ]) expect(movie(box)?.date).toBe('');
  });
  it('随书捆绑证据独立于标题，普通影碟与游戏附赠不能直接推定 OAD', () => {
    const ova = { ...sample, platform: 2, name: 'ROAD', infobox: '|发售日=2011年3月10日\n|话数=1' };
    expect(archiveRow(ova, publishedAt)).toMatchObject({ type: 'ova', include: true, episodes: 1 });
    expect(archiveRow(ova, publishedAt)?.edition).toBeUndefined();
    expect(archiveRow({ ...ova, summary: '游戏限定版附赠的 DVD。' }, publishedAt)?.edition).toBeUndefined();
    expect(archiveRow({ ...ova, summary: 'コミック第6巻に同梱されたアニメDVD。' }, publishedAt)?.edition).toBe('oad');
    expect(archiveRow({ ...ova, summary: '漫画单行本第6卷OAD付限定版预定于下月发售。' }, publishedAt)?.edition).toBe('oad');
    for (const summary of ['随漫画单行本第5巻限定版发售。', '原作第13巻DVD付限定版同梱のOVA。', '隨漫畫第六卷附帶的OAD。',
      '第8卷漫画单行本付原创DVD动画。', '「星旅」15巻にはオリジナルアニメDVDが付いた限定版が用意される。']) {
      expect(archiveRow({ ...ova, name: '旧日之旅 OAD', summary }, publishedAt)?.edition).toBe('oad');
    }
    for (const summary of ['特典映像。', '游戏限定版附赠的 DVD。', '漫画第5卷已发售。游戏附赠DVD。']) {
      expect(archiveRow({ ...ova, name: '旧日之旅 OAD', summary }, publishedAt)?.edition).toBeUndefined();
    }
    expect(archiveRow({ ...ova, summary: '随漫画单行本第5巻限定版发售。' }, publishedAt)?.edition).toBeUndefined();
  });
  it('按明确话数、日历日和评分分布构建电视及网络条目', () => {
    expect(archiveRow(sample, publishedAt)).toMatchObject({
      include: true, type: 'tv', date: sample.date, end: '2007-06-06', episodes: 12,
      aliases: ['Past Journey', '昔日旅途'], rating: { score: 7.5, total: 8, rank: null },
    });
    expect(archiveRow({ ...sample, platform: 5 }, publishedAt)?.type).toBe('web');
    for (const extra of [{ platform: 4 }, { platform: 2006 }, { type: 1 }, { nsfw: true }]) {
      expect(archiveRow({ ...sample, ...extra }, publishedAt)).toBeNull();
    }
    for (const extra of [{ meta_tags: [] }, { name: '特別編集版' }, { date: '2026-01-01' },
      { date: '2024-02-31' }, { infobox: '|话数= 1' }, { tags: [{ name: '广告' }] }]) {
      expect(archiveRow({ ...sample, ...extra }, publishedAt)?.include).toBe(false);
    }
    expect(archiveRow({ ...sample, infobox: '|话数= 12+2 SP', total_episodes: 14, score_details: { '8': -1 } }, publishedAt))
      .toMatchObject({ episodes: null, rating: null, include: false });
  });
  it('同 ID 补检索别名，保留已有中文名、季度和人工集数，不重复收录', async () => {
    const dir = await folder();
    const data = snapshot(1);
    data.rows.push(archiveRow({ ...sample, id: 88, name: '帰り道' }, publishedAt)!);
    await publishArchive(dir, data);
    await writeFile(join(dir, 'catalog-facts.json'), JSON.stringify({ version: 1, facts: [
      { animeId: 'bgm:1', sourceUrl: 'https://example.com/', adaptation: null, episodes: null, episodesSource: 'https://example.com/' },
    ] }));
    const { service } = await create(dir);
    const items = service.catalog()!.items;
    expect(items.map(a => a.id)).toEqual(['bgm:1', 'bgm:2']);
    expect(searchCatalog(items, '昔日旅途', 1).items[0]).toMatchObject({ id: 'bgm:1', title: '星旅', season: '2026-4' });
    expect(await service.detail('bgm:1')).toMatchObject({ episodes: null, adaptation: null });
  });
  it('断网时保留历史资料和真实时间戳，不推测网播，不把空图写入在线缓存', async () => {
    const dir = await folder();
    await publishArchive(dir, snapshot());
    const { service } = await create(dir);
    const item = service.item('bgm:42')!;
    expect(item).toMatchObject({ title: '旧日之旅', season: '2007-1', rule: { frequency: 'unknown', anchor: null } });
    expect(getAiringStatus(item, service.catalog()!, publishedAt)).toBe('ended');
    expect(JSON.stringify(service.catalog())).not.toContain('离线简介');
    expect(await service.detail(item.id)).toMatchObject({ summary: '离线简介', episodes: 12, detailFetchedAt: publishedAt, detailFetchFailed: true, image: null });
    const { service: online } = await create(dir, '2026-12-21', true);
    expect(await online.detail(item.id)).toMatchObject({ summary: '新版简介', episodes: 13, image: 'https://lain.bgm.tv/poster.jpg' });
    const { service: cached, requests } = await create(dir);
    expect((await cached.ratings(item.id, true))?.sources[0].score).toBe(8.1);
    expect(requests).toEqual([]);
  });
  it('明确待定的首播日保持空白，仍在连载的作品不采用归档集数或跳过在线评分', async () => {
    const dir = await folder();
    await publishArchive(dir, snapshot());
    await writeFile(join(dir, 'catalog-additions.json'), JSON.stringify([{
      bangumiId: 42, title: sample.name, titleCn: '', type: 'tv', begin: '', season: '2007-1',
      sourceUrl: 'https://example.com/news', officialSite: null,
    }]));
    await writeFile(join(dir, 'overrides.json'), JSON.stringify({
      version: 1, active: [{ animeId: 'bgm:42', active: true, sourceUrl: 'https://example.com/news' }], events: [],
    }));
    const { service, requests } = await create(dir);
    expect(service.item('bgm:42')).toMatchObject({ begin: '', season: '2007-1', title: sample.name_cn });
    await service.ratings('bgm:42', true);
    expect(requests).toContain('https://api.bgm.tv/v0/subjects/42');
    expect((await service.detail('bgm:42'))?.episodes).toBeNull();
  });
  it('历史评分排序和单项评分不触发整批详情请求，快照过期后重新取线上数据', async () => {
    const dir = await folder();
    await publishArchive(dir, snapshot());
    const { service, requests } = await create(dir);
    const items = [service.item('bgm:42')!];
    service.seasonRatings.get('2007-1', items);
    await service.drain();
    expect(service.seasonRatings.get('2007-1', items)).toMatchObject({ status: 'ready', entries: [{ rating: { score: 7.5, total: 8 }, fetchedAt: publishedAt }] });
    expect((await service.ratings('bgm:42', true))?.sources[0]).toMatchObject({ score: 7.5, votes: 8, fetchedAt: publishedAt });
    expect(requests).toEqual([]);
    const { service: older, requests: calls } = await create(dir, '2027-01-10', true);
    expect((await older.ratings('bgm:42', true))?.sources[0].score).toBe(8.1);
    expect(calls).toHaveLength(1);
  });
  it('更新检查只保留摘要，发布时仍拒绝异常缩水和构建期间被替换的快照', async () => {
    const dir = await folder();
    const first = snapshot();
    first.rows.push(snapshot(43).rows[0]!);
    await publishArchive(dir, first);
    const previous = await inspectArchive(dir);
    expect(previous.snapshot).toEqual({ version: 1, publishedAt, digest: first.digest, count: 2, hasDiscovery: false });
    await expect(publishArchive(dir, snapshot(), { previous })).rejects.toThrow('条目异常减少');

    const newer = { ...first, publishedAt: '2026-12-21T00:00:00.000Z' };
    await publishArchive(dir, newer);
    await expect(publishArchive(dir, first, { previous })).rejects.toThrow('已变化');
    expect(await readArchive(join(dir, ARCHIVE_FILE))).toEqual(newer);
    expect(await readArchive(join(dir, ARCHIVE_FILE + '.previous'))).toEqual(first);
  });

  it('只在新索引通过校验和压缩后备份并替换，保留手动调用方式', async () => {
    const dir = await folder();
    const previous = await inspectArchive(dir);
    const steps: string[] = [];
    const bytes = await publishArchive(dir, snapshot(), { previous, progress: stage => steps.push(stage) });
    expect(steps).toEqual(['serialize', 'compress']);
    expect((await readFile(join(dir, ARCHIVE_FILE))).length).toBe(bytes);
    await expect(publishArchive(dir, snapshot(50), { previous })).rejects.toThrow('已变化');
    expect(await readArchive(join(dir, ARCHIVE_FILE))).toEqual(snapshot());
  });

  it('更新失败不会替换可用索引，磁盘损坏后可恢复上一份完整数据', async () => {
    const dir = await folder(), file = join(dir, ARCHIVE_FILE);
    const first = snapshot();
    await publishArchive(dir, first);
    const bytes = await readFile(file);
    await expect(publishArchive(dir, { ...first, rows: [] })).rejects.toThrow();
    await expect(publishArchive(dir, { ...first, publishedAt: '2023-01-01T00:00:00Z' })).rejects.toThrow();
    expect(await readFile(file)).toEqual(bytes);
    const { service } = await create(dir);
    await publishArchive(dir, { ...snapshot(55), publishedAt: '2026-12-20T01:00:00Z' });
    await service.refresh();
    expect(service.item('bgm:55')?.title).toBe('旧日之旅');
    await writeFile(file, 'incomplete');
    await service.refresh();
    expect(service.item('bgm:55')).toBeDefined();
    expect(service.status().warnings.join()).toContain('历史资料索引异常');
    const index = new ArchiveIndex();
    expect(await index.load(dir)).toBe(true);
    expect(index.publishedAt).toBe(first.publishedAt);
    await expect(readArchive(file)).rejects.toThrow();
  });

  it.each(['重启', '离线重导'])('%s时单部发行日期丢失仍保留原类型与日期，来源恢复后解除待核', async mode => {
    const dir = await folder();
    const movies = Array.from({ length: 60 }, (_, i) => archiveRow({ ...sample, id: 301 + i, platform: 3,
      name: '电影' + i, name_cn: '', infobox: i === 5 ? '|上映年度=2027年1月5日' : '|上映年度=2019年4月3日' }, publishedAt)!);
    await publishArchive(dir, { ...snapshot(), rows: movies });
    const { service } = await create(dir);
    expect(service.item('bgm:301')?.type).toBe('movie');
    await service.drain();
    const missing = { ...movies[0]!, date: '', include: false };
    const rows = [
      { ...missing, type: 'ova' as const, edition: 'oad' as const }, { ...missing, id: 302, name: '电影1' },
      { ...missing, id: 303, name: '电影2', recut: true as const },
      { ...missing, id: 304, name: '不同的作品' }, { ...missing, id: 400, name: '未知新片' },
      { ...missing, id: 306, name: '电影5' }, ...movies.slice(6),
    ];
    await publishArchive(dir, { ...snapshot(), digest: '2'.repeat(64), rows });
    if (mode === '离线重导') {
      const result = await importLocalCatalog(dir, join(dir, 'overrides.json'), { now: new Date('2026-12-21T01:00:00Z') });
      expect(result.listed).toBe(58);
    }
    const { service: next } = await create(dir);
    for (const id of [301, 302]) {
      expect(next.item('bgm:' + id)).toMatchObject({ type: 'movie', begin: '2019-04-03', season: '2019-2' });
    }
    expect(next.item('bgm:301')?.edition).toBeUndefined();
    for (const id of [303, 304, 305, 306, 400]) expect(next.item('bgm:' + id)).toBeUndefined();
    const db = new DatabaseSync(join(dir, databaseName), { readOnly: true });
    try {
      const pending = db.prepare("SELECT source_key FROM review_issues WHERE source='archive' AND reason='missing-release-date' ORDER BY source_key");
      expect(pending.all().map(r => r.source_key)).toEqual(['301', '302']);
      await publishArchive(dir, { ...snapshot(), digest: '3'.repeat(64), rows: movies.map(m => ({ ...m, date: '2019-06-15' })) });
      await next.refresh();
      expect(next.item('bgm:301')?.begin).toBe('2019-06-15');
      expect(pending.all()).toEqual([]);
    } finally { db.close(); }
  });
  it('快照行数未变但上映日字段消失时保留已发布作品，修复来源后可再更新', async () => {
    const dir = await folder();
    const first = { ...snapshot(), version: 2 as const, rows: Array.from({length: 20}, (_, i) =>
      archiveRow({ ...sample, id: 301 + i, platform: 3, name: '电影' + i, name_cn: '电影' + i,
        infobox: '|上映年度=2019年4月3日' }, publishedAt)!) };
    await publishArchive(dir, first);
    const { service } = await create(dir);
    expect(service.catalog()?.items).toHaveLength(22);
    await publishArchive(dir, { ...first, digest: '2'.repeat(64), rows: first.rows.map(row => ({ ...row, include:false, date:'' })) });
    await service.refresh();
    expect(service.catalog()?.items).toHaveLength(22);
    expect(service.status().sources.catalog.error).toContain('未保存');
    await publishArchive(dir, { ...first, digest: '3'.repeat(64), rows: first.rows.map(row => ({ ...row, cn: row.cn + ' 修正' })) });
    await service.refresh();
    expect(service.item('bgm:301')?.title).toBe('电影0 修正');
  });
});
