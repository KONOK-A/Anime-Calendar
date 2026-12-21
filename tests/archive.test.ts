import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveRow, publishArchive } from '../server/archive-builder.js';
import { ARCHIVE_FILE, ArchiveIndex, readArchive, type ArchiveData } from '../server/archive.js';
import { AnimeService } from '../server/service.js';
import { searchCatalog } from '../server/catalog-search.js';
import { getAiringStatus } from '../shared/schedule.js';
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
async function create(dir: string, date = '2026-12-21', live = false) {
  const requests: string[] = [];
  const service = new AnimeService({ directory: dir, overridesPath: join(dir, 'overrides.json'),
    now: () => new Date(date + 'T01:00:00Z'), fetcher: async url => {
      if (url.endsWith('/calendar')) return Response.json(rawCalendar);
      if (url.includes('raw.githubusercontent.com')) return Response.json(rawCatalog);
      requests.push(url);
      if (live && url.endsWith('/subjects/42')) return Response.json({ id: 42, name: '古い旅',
        images: { large: 'https://example.com/poster.jpg' }, eps: 13, summary: '新版简介', rating: { score: 8.1, total: 14 } });
      return new Response(null, { status: 404 });
    } });
  services.push(service);
  await service.initialize();
  await service.refresh();
  return { service, requests };
}
afterEach(async () => {
  for (const service of services.splice(0)) { service.close(); await service.drain(); }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('Bangumi 历史资料', () => {
  it('仅解析 TV 和 Web，按明确话数、日历日和评分分布构建条目', () => {
    expect(archiveRow(sample, publishedAt)).toMatchObject({
      include: true, type: 'tv', date: sample.date, end: '2007-06-06', episodes: 12,
      aliases: ['Past Journey', '昔日旅途'], rating: { score: 7.5, total: 8, rank: null },
    });
    expect(archiveRow({ ...sample, platform: 5 }, publishedAt)?.type).toBe('web');
    for (const extra of [{ platform: 2 }, { platform: 3 }, { type: 1 }, { nsfw: true }]) {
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
    expect(await online.detail(item.id)).toMatchObject({ summary: '新版简介', episodes: 13, image: 'https://example.com/poster.jpg' });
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
});
