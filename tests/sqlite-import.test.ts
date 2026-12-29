import { mkdtemp, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AnimeService } from '../server/service.js';
import { databaseName, openDatabase, transaction } from '../server/sqlite/database.js';
import { readCatalog, registerAlias } from '../server/sqlite/catalog.js';
import { importLocalCatalog } from '../server/sqlite/import.js';
import { film, rawCalendar, rawCatalog } from './fixtures.js';

const now = new Date('2026-10-29T04:00:00Z');
const at = now.toISOString(), sourceUrl = 'https://example.com/onair';
let dir: string, path: string, overrides: string;
function cache(key: string, data: unknown, fetchedAt = at) {
  return writeFile(join(dir, key + '.json'), JSON.stringify({ version: 1, data, fetchedAt }));
}
function inspect<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}
const run = (confirmedAliases?: ReadonlyMap<string, string>) => importLocalCatalog(dir, overrides, { now, confirmedAliases });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'anime-sqlite-'));
  path = join(dir, databaseName);
  overrides = join(dir, 'overrides.json');
  await writeFile(overrides, JSON.stringify({ version: 1, active: [], events: [] }));
  await cache('catalog', rawCatalog);
  await cache('calendar', rawCalendar);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

async function legacyDatabase() {
  await run();
  const db = new DatabaseSync(path);
  const schema = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='anime'").get()!.sql);
  db.exec(`PRAGMA foreign_keys=OFF;
    ${schema.replace('CREATE TABLE anime', 'CREATE TABLE old_anime').replace(",'movie','ova'", '')};
    INSERT INTO old_anime SELECT * FROM anime;
    DROP TABLE anime;
    ALTER TABLE old_anime RENAME TO anime;
    CREATE INDEX by_season ON anime(season,sort_order) WHERE listed=1;
    PRAGMA user_version=1;`);
  return db;
}

it('首次导入电影并重新启动后，按原公开 ID 读取电影详情', async () => {
  await cache('catalog', { ...rawCatalog, items: [...rawCatalog.items, film] });
  expect((await run()).listed).toBe(3);
  const service = await AnimeService.open({ directory: dir, overridesPath: overrides, now: () => now,
    fetcher: async () => Response.json({ id: 31, name: film.title, eps: 3 }) });
  try {
    expect(await service.detailForView('bgm:31', true)).toMatchObject({ type: 'movie', begin: '2026-03-31' });
    expect(service.catalog()?.items.find(i => i.id === 'bgm:1')?.type).toBe('tv');
  } finally { await service.drain(); service.close(); }
});

it('旧库只读打开不写入，迁移后外键、主 ID 和季度索引可用，重复打开不再迁移', async () => {
  const legacy = await legacyDatabase();
  const before = readCatalog(legacy);
  legacy.close();
  const reader = openDatabase(path, { readOnly: true });
  expect(reader.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
  reader.close();
  for (let i = 0; i < 2; i++) {
    const db = openDatabase(path);
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
      expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='by_season'").get()).toBeTruthy();
      expect(readCatalog(db)).toEqual(before);
      expect(() => db.exec("UPDATE anime SET type='pv'")).toThrow();
      db.exec("BEGIN; UPDATE anime SET type='movie'; UPDATE anime SET type='ova'; ROLLBACK");
    } finally { db.close(); }
  }
});

it('迁移末尾发现作品身份损坏，版本号和原表均回滚', async () => {
  const legacy = await legacyDatabase();
  legacy.exec("UPDATE public_ids SET main=0 WHERE public_id='bgm:1'");
  const schema = legacy.prepare("SELECT sql FROM sqlite_schema WHERE name='anime'").get();
  legacy.close();
  expect(() => openDatabase(path).close()).toThrow('完整性');
  inspect(db => {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='anime'").get()).toEqual(schema);
    expect(db.prepare('SELECT COUNT(*) n FROM anime').get()?.n).toBe(2);
  });
});

it('离线导入保留目录顺序、共用评分编号、集数三态、休播与未匹配的放送 ID，重复运行不清理源文件', async () => {
  const network = vi.fn(() => { throw Error('offline'); });
  vi.stubGlobal('fetch', network);
  const source = structuredClone(rawCatalog);
  for (const item of source.items) item.sites.push({ site: 'mal', id: '7' });
  await cache('catalog', source);
  await cache('calendar', [{ items: [{ id: 1, type: 2 }, { id: 99, type: 2 }] }]);
  await writeFile(join(dir, 'catalog-facts.json'), JSON.stringify({ version: 1, facts: [
    { animeId: 'bgm:1', episodes: null, adaptation: null, sourceUrl, episodesSource: sourceUrl },
    { animeId: 'bgm:2', episodes: 12, adaptation: '原创', sourceUrl, episodesSource: sourceUrl },
  ] }));
  await writeFile(join(dir, 'catalog-additions.json'), JSON.stringify([
    { bangumiId: 3, title: '追加', titleCn: '', begin: '', season: '2027-1', type: 'tv', officialSite: null, sourceUrl },
  ]));
  await writeFile(overrides, JSON.stringify({ version: 1, active: [], events: [
    { animeId: 'bgm:1', at, status: 'cancelled', sourceUrl },
    { animeId: 'bgm:1', at: '2026-10-30T10:00:00Z', originalAt: at, status: 'scheduled', sourceUrl },
  ] }));
  await cache('catalog-supplement', { batches: {}, additions: [], review: [{ id: 8, issue: 'unmatched' }] });
  const expired = join(dir, 'character-name-11.json');
  await cache('character-name-11', { id: 11, name: '旧缓存' });
  await utimes(expired, 1, 1);
  const original = await readFile(expired);
  const first = await run();
  expect(first).toMatchObject({ listed: 3, ids: 3, events: 2, issues: 1, rules: 6 });
  const before = inspect(db => db.prepare('SELECT * FROM public_ids ORDER BY public_id').all());
  expect(await run()).toEqual(first);
  const local = await AnimeService.readLocalCatalog(dir, overrides, now);
  inspect(db => {
    expect(readCatalog(db)).toEqual(local.snapshot);
    expect(db.prepare('SELECT * FROM public_ids ORDER BY public_id').all()).toEqual(before);
    expect(db.prepare("SELECT count(*) n FROM external_links WHERE provider='mal' AND external_key='7'").get()?.n).toBe(2);
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  expect(network).not.toHaveBeenCalled();
  expect(await readFile(expired)).toEqual(original);
});

it('同 ID 的多个来源候选留作复核，不改变既有的首条收录规则', async () => {
  await cache('catalog', { ...rawCatalog, items: [...rawCatalog.items,
    { ...rawCatalog.items[0], title: '另一个季度' }, { ...rawCatalog.items[0], title: '再播' }] });
  expect(await run()).toMatchObject({ listed: 2, issues: 1 });
  inspect(db => {
    const issue = db.prepare("SELECT * FROM review_issues WHERE source='catalog'").get()!;
    expect(issue).toMatchObject({ source_key: 'bgm:1', reason: 'duplicate-id' });
    expect(JSON.parse(String(issue.evidence_json)).skipped).toHaveLength(2);
    expect(readCatalog(db).items[0].originalTitle).toBe(rawCatalog.items[0].title);
  });
  await cache('catalog', rawCatalog);
  expect((await run()).issues).toBe(0);
});

it('补齐 Bangumi 关联须明确核对，历史链接继续使用原主 ID，不能抢占其他作品的 ID', async () => {
  const source = structuredClone(rawCatalog);
  source.items[0].sites = [];
  await cache('catalog', source);
  await run();
  const oldId = inspect(db => readCatalog(db).items[0].id);
  expect(oldId).toMatch(/^bd:/);
  await cache('catalog', rawCatalog);
  await run(new Map([['bgm:1', oldId]]));
  await run();
  inspect(db => {
    const view = readCatalog(db);
    expect(view.items[0]).toMatchObject({ id: oldId, bangumiId: 1 });
    expect(view.activeIds).toEqual([oldId]);
    expect(db.prepare('SELECT count(DISTINCT anime_id) n FROM public_ids WHERE public_id IN (?,?)').get(oldId, 'bgm:1')?.n).toBe(1);
  });
  await expect(run(new Map([['bgm:2', oldId]]))).rejects.toThrow('另一部作品');
});

it('Annict 换季后保留已核实的条目关联，不靠同名推断新的编号', async () => {
  const title = '新番补充', begin = '2026-10-07';
  const subject = { title, titleCn: '', type: 'tv', bangumiId: 1234, begin, officialSite: null, sourceUrl, episodes: 12 };
  const work = { title, id: 88, type: 'tv', season: '2026-4', date: begin, mal: null, site: null, episodes: 12 };
  const batch = { works: [work], at: now.getTime(), months: { 10: [subject], 11: [], 12: [] } };
  await cache('catalog-supplement', { batches: { '2026-4': batch }, additions: [subject], review: [] });
  await run();
  const links = () => inspect(db => db.prepare("SELECT external_key FROM external_links WHERE provider='annict'").all());
  expect(links()).toEqual([{ external_key: '88' }]);
  await cache('catalog-supplement', { batches: {}, additions: [subject], review: [] });
  await run();
  expect(links()).toEqual([{ external_key: '88' }]);
});

it('条目暂时撤回时保留身份，再次收录不分配新编号', async () => {
  const expanded = { ...rawCatalog, items: Array.from({ length: 10 }, (_, i) => ({
    ...rawCatalog.items[1], sites: [{ site: 'bangumi', id: String(i + 1) }],
  })) };
  await cache('catalog', expanded);
  await run();
  const key = () => inspect(db => db.prepare("SELECT anime_id FROM public_ids WHERE public_id='bgm:10'").get()?.anime_id);
  const id = key();
  const last = expanded.items.pop()!;
  await cache('catalog', expanded);
  expect(await run()).toMatchObject({ listed: 9, retained: 1 });
  expect(key()).toBe(id);
  expanded.items.unshift(last);
  await cache('catalog', expanded);
  expect(await run()).toMatchObject({ listed: 10, retained: 0 });
  expect(key()).toBe(id);
});

it.each(['新版库', '旧版库'])('%s离线重导只比较基础目录的 TV 和 WEB，电影增加也不能掩盖超过一成的缩水', async version => {
  const series = Array.from({ length: 100 }, (_, i) => ({
    ...rawCatalog.items[i % 2], sites: i ? [{ site: 'bangumi', id: String(i + 1) }] : [],
  }));
  const films = Array.from({ length: 40 }, (_, i) => ({
    ...film, sites: [{ site: 'bangumi', id: String(900 + i) }],
  }));
  await writeFile(join(dir, 'catalog-additions.json'), JSON.stringify([
    { bangumiId: 1001, title: '人工追加', titleCn: '', begin: '', season: '2027-1', type: 'tv', officialSite: null, sourceUrl },
  ]));
  await cache('catalog', { ...rawCatalog, items: series });
  await run();
  const savedCount = () => inspect(db => db.prepare("SELECT json_extract(context_json, '$.baseSeriesCount') n FROM sync_state WHERE source='projection'").get()?.n);
  expect(savedCount()).toBe(100);
  if (version === '旧版库') {
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE sync_state SET context_json=json_remove(context_json, '$.baseSeriesCount') WHERE source='projection'"); }
    finally { db.close(); }
  }
  const before = inspect(readCatalog);
  await cache('catalog', { ...rawCatalog, items: [...series.slice(0, 70), ...films] });
  await expect(run()).rejects.toThrow(/TV \/ WEB.*100.*异常减少.*70/);
  expect(inspect(readCatalog)).toEqual(before);
  await cache('catalog', { ...rawCatalog, items: [...series.slice(0, 90), ...films] });
  expect((await run()).listed).toBe(131);
  expect(savedCount()).toBe(90);
});

it('拒绝严重缩水、过旧或损坏的来源，保留上次成功的数据', async () => {
  await run();
  const before = inspect(readCatalog);
  await cache('catalog', { ...rawCatalog, items: rawCatalog.items.slice(0, 1) });
  await expect(run()).rejects.toThrow('异常减少');
  await cache('catalog', rawCatalog, '2026-01-01T00:00:00Z');
  await expect(run()).rejects.toThrow('早于');
  await writeFile(join(dir, 'catalog.json'), '{');
  await expect(run()).rejects.toThrow('有效的基础目录');
  expect(inspect(readCatalog)).toEqual(before);
});

it('拒绝来自未来的目录时间及人工核实文件缺失，正常快照仍可重导', async () => {
  await run();
  await cache('catalog', rawCatalog, '2030-01-01T00:00:00Z');
  await expect(run()).rejects.toThrow('晚于');
  await cache('catalog', rawCatalog);
  await run();
  await unlink(overrides);
  await expect(run()).rejects.toThrow('人工核实文件');
  expect(inspect(readCatalog).items).toHaveLength(2);
});

it('仍在使用的季度不能回退或静默丢失官方排期', async () => {
  const key = 'streaming-2026-4';
  const page = JSON.parse(await readFile(new URL('../data/streaming-schedules.json', import.meta.url), 'utf8'));
  await cache(key, page);
  await run();
  await cache(key, page, '2026-10-28T12:00:00Z');
  await expect(run()).rejects.toThrow('早于');
  await unlink(join(dir, key + '.json'));
  await expect(run()).rejects.toThrow('缺失');
});

it('生成投影中途失败时回滚已写入的身份、目录、版本和排期', async () => {
  await run();
  const before = inspect(readCatalog);
  const revision = () => inspect(db => db.prepare("SELECT revision FROM sync_state WHERE source='catalog'").get()?.revision);
  const prior = revision();
  const changed = structuredClone(rawCatalog);
  changed.items[0].title = '改名';
  await cache('catalog', changed);
  await writeFile(overrides, JSON.stringify({ version: 1, active: [], events: [{ animeId: 'bgm:999', at, sourceUrl, status: 'cancelled' }] }));
  await expect(run(new Map([['bd:old', 'bgm:1']]))).rejects.toThrow('单次排期');
  expect(inspect(readCatalog)).toEqual(before);
  expect(revision()).toBe(prior);
  expect(inspect(db => db.prepare("SELECT 1 FROM public_ids WHERE public_id='bd:old'").get())).toBeUndefined();
});

it('拒绝误用其他数据库和未来版本，不覆盖原数据', () => {
  const other = new DatabaseSync(path);
  other.exec("CREATE TABLE unrelated(name TEXT); INSERT INTO unrelated VALUES('test')");
  other.close();
  expect(() => openDatabase(path)).toThrow('版本不匹配');
  expect(inspect(db => db.prepare('SELECT name FROM unrelated').get()?.name)).toBe('test');
  const future = join(dir, 'future.sqlite');
  const newer = openDatabase(future);
  newer.exec('PRAGMA user_version=3');
  newer.close();
  expect(() => openDatabase(future)).toThrow('版本不匹配');
  const memory = openDatabase(':memory:');
  try {
    expect(() => transaction(memory, () => registerAlias(memory, 'bgm:4', 'bd:another'))).toThrow('不存在');
  } finally { memory.close(); }
});
