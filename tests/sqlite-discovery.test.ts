import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnimeService } from '../server/service.js';
import { ARCHIVE_FILE } from '../server/archive.js';
import { archiveRow, publishArchive } from '../server/archive-builder.js';
import type { ArchiveData } from '../server/archive.js';
import { databaseName, openDatabase } from '../server/sqlite/database.js';
import { rawCalendar, rawCatalog } from './fixtures.js';

const publishedAt = '2026-12-15T21:00:00Z';
const old: ArchiveData = {
  version: 1, digest: '2'.repeat(64), publishedAt,
  rows: [1, 2].map(id => archiveRow({ type: 2, nsfw: false, id, name: '作品' + id, platform: 1,
    date: '2026-10-01', tags: [], score: 8, score_details: { 8: 123 } }, publishedAt)!),
};
const upgraded: ArchiveData = { ...old, discovery: {
  version: 1,
  people: [[8, '制作甲', '制作甲', []], [9, '声优乙', '声优乙', []], [10, '其他公司', '其他公司', []]],
  characters: [[8, '角色甲', '角色甲', []]],
  staff: [[1, 8, 67], [1, 8, 67], [99, 10, 67]], cast: [[2, 8, 9, 1, 0]],
  tags: [[1, '推理', null]], related: [[1, 2, 3]],
} };
const directories: string[] = [];
let service: AnimeService;
afterEach(async () => {
  await service?.drain(); service?.close();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

it('上游未换包，提取版本升级后仍能重建网络番外、电影及制作信息，缺包时沿用 SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'discovery-upgrade-'));
  directories.push(directory);
  const open = () => AnimeService.open({ directory, overridesPath: join(directory, 'overrides.json'),
    now: () => new Date('2026-12-21T00:00:00Z'), fetcher: async url => Response.json(url.endsWith('/calendar') ? rawCalendar : rawCatalog) });
  await publishArchive(directory, upgraded);
  service = await open();
  await service.refresh();
  expect(service.item('bgm:99')).toBeUndefined();
  await service.drain(); service.close();
  const movie = archiveRow({ type: 2, platform: 3, name: '旧日的长旅', id: 99, nsfw: false, meta_tags: ['日本'],
    date: '2008-07-01', infobox: '|上映年度=2008年7月1日\n|片长=100分' }, publishedAt)!;
  await publishArchive(directory, { ...upgraded, version: 2, rows: [...upgraded.rows, movie] });
  for (const missing of [false, true]) {
    if (missing) await unlink(join(directory, ARCHIVE_FILE));
    service = await open();
    expect(service.item('bgm:99')).toMatchObject({ type: 'movie', season: '2008-3' });
    expect(service.searchDiscovery({ filters: { studios: [10] } })?.items.map(i => i.id)).toEqual(['bgm:99']);
    if (missing) {
      await service.refresh();
      expect(service.item('bgm:99')).toBeDefined();
      expect(await service.detail('bgm:99')).toMatchObject({ duration: '100 分钟' });
    } else { await service.drain(); service.close(); }
  }
});

it('同一摘要可补建关联，未变时不重写，重启与写入失败保留已提交关系', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'discovery-'));
  directories.push(directory);
  await publishArchive(directory, old);
  let catalog = rawCatalog;
  const open = () => AnimeService.open({ directory, overridesPath: join(directory, 'overrides.json'),
    now: () => new Date('2026-12-21T00:00:00Z'), fetcher: async url => {
      if (url.endsWith('/calendar')) return Response.json(rawCalendar);
      if (url.includes('raw.githubusercontent.com')) return Response.json(catalog);
      return new Response(null, { status: 404 });
    } });
  service = await open();
  await service.refresh();
  const ids = service.catalog()!.items.map(item => item.id);
  await service.drain(); service.close();
  await publishArchive(directory, upgraded);
  service = await open();
  expect(service.catalog()!.items.map(item => item.id)).toEqual(ids);
  // The service uses SQLite now. The full weekly cast and name arrays are
  // needed on import or remapping only, not for each subsequent search.
  expect(service['archive'].discovery).toBeUndefined();
  await service.drain(); service.close();
  service = await open();
  expect(service['archive'].discovery).toBeUndefined();
  const db = openDatabase(join(directory, databaseName));
  try {
    const revision = () => db.prepare("SELECT revision FROM sync_state WHERE source='discovery'").get()?.revision;
    expect(revision()).toBeTruthy();
    const initial = revision();
    db.exec("DROP TABLE discovery_term; UPDATE sync_state SET revision = 'old' WHERE source='discovery'");
    await service.drain(); service.close();
    service = await open();
    expect(revision()).toBe(initial);
    expect(service.searchDiscovery({q:'制作甲',filters:{}})?.suggestions[0]).toMatchObject({id:8,kind:'studio'});
    expect(db.prepare('SELECT subject_id, person_id FROM discovery_staff').all()).toEqual([{ subject_id: 1, person_id: 8 }]);
    expect(db.prepare('SELECT name FROM discovery_entity ORDER BY name').all()).toEqual([{name: '制作甲'}, {name: '声优乙'}, {name: '角色甲'}]);
    db.exec("CREATE TRIGGER stop_import BEFORE INSERT ON discovery_staff BEGIN SELECT RAISE(ABORT,'simulated failure'); END");
    await service.refresh();
    expect(service.status().warnings.join('')).not.toContain('未保存');
    const changed = structuredClone(upgraded);
    changed.digest = '3'.repeat(64);
    changed.discovery!.staff.push([2, 8, 67]);
    changed.discovery!.people[0][3].push('会社星旅制作');
    const moreForTitle = () => service.searchDiscovery({ q: '星旅', filters: {} })?.hasMore;
    expect(moreForTitle()).toBe(false);
    await publishArchive(directory, changed);
    await service.refresh();
    expect(service.status().warnings.join('')).toContain('未保存');
    expect(revision()).toEqual(initial);
    expect(moreForTitle()).toBe(false);
    expect(db.prepare('SELECT subject_id FROM discovery_staff').all()).toEqual([{subject_id: 1}]);
    db.exec('DROP TRIGGER stop_import');
    await service.refresh();
    expect(revision()).not.toEqual(initial);
    expect(moreForTitle()).toBe(true);
    expect(service.searchDiscovery({ q: '星旅', more: 1, filters: {} })?.suggestions).toMatchObject([{ id: 8, kind: 'studio' }]);
    expect(db.prepare('SELECT subject_id FROM discovery_staff ORDER BY subject_id').all()).toEqual([{subject_id:1},{subject_id:2}]);
    db.exec("CREATE TRIGGER no_rewrite BEFORE INSERT ON discovery_cast BEGIN SELECT RAISE(ABORT,'unchanged cast'); END");
    changed.digest = '4'.repeat(64);
    changed.discovery!.staff = upgraded.discovery!.staff;
    await publishArchive(directory, changed);
    await service.refresh();
    expect(service.status().warnings.join('')).not.toContain('未保存');
    expect(db.prepare('SELECT subject_id FROM discovery_staff').all()).toEqual([{subject_id:1}]);
    expect(service['archive'].discovery).toBeUndefined();
    catalog = structuredClone(rawCatalog);
    catalog.items[0].sites[0].id = '99';
    await service.refresh();
    expect(db.prepare('SELECT subject_id, person_id FROM discovery_staff').all()).toEqual([{ subject_id: 99, person_id: 10 }]);
    const remapped = revision();
    await service.drain(); service.close();
    await unlink(join(directory, ARCHIVE_FILE));
    service = await open();
    expect(revision()).toBe(remapped);
    expect(db.prepare('SELECT subject_id FROM discovery_staff').all()).toEqual([{ subject_id: 99 }]);
    expect(service.item('bgm:99')).toBeDefined();
  } finally { db.close(); }
});

it('首次安装中断不公开未提交的索引，重试后同时切换目录和查询结果', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'discovery-install-'));
  directories.push(directory);
  await publishArchive(directory, upgraded);
  service = await AnimeService.open({ directory, now: () => new Date('2026-12-21T00:00:00Z'),
    fetcher: async url => Response.json(url.endsWith('/calendar') ? rawCalendar : rawCatalog) });
  const db = openDatabase(join(directory, databaseName));
  try {
    db.exec("CREATE TRIGGER stop_publish BEFORE INSERT ON sync_state WHEN NEW.source='discovery' BEGIN SELECT RAISE(ABORT,'simulated failure'); END");
    await service.refresh();
    expect(db.prepare("SELECT count(*) AS n FROM sync_state WHERE source IN ('discovery','projection')").get()?.n).toBe(0);
    expect(service.catalog()).toBeNull();
    db.exec('DROP TRIGGER stop_publish');
    await service.refresh();
    expect(service.searchDiscovery({q:'制作甲', filters:{}})).toMatchObject({available:true, suggestions:[{id:8}]});
  } finally { db.close(); }
});
