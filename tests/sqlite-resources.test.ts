import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ARCHIVE_FILE, ARCHIVE_RATING_AGE, ArchiveIndex } from '../server/archive.js';
import { LegacyCache, detailCacheKey, ratingCacheKey } from '../server/sqlite/legacy.js';
import { malApiUrl } from '../server/multi-ratings.js';
import { normalizeCatalog } from '../server/normalize.js';
import { openDatabase, transaction } from '../server/sqlite/database.js';
import { loadResources } from '../server/sqlite/resources.js';
import type { CatalogSnapshot } from '../shared/types.js';
import { rawCatalog } from './fixtures.js';

const now = new Date('2027-01-16T01:00:00Z');
const at = '2027-01-15T18:00:00.000Z', earlier = '2027-01-14T18:00:00.000Z';
const film = 'https://filmarks.com/animes/28/31', mal = 'https://myanimelist.net/anime/42';
const malData = { provider: 'mal', url: mal, score: 7.5, maxScore: 10, votes: 80, status: 'ready', fetchedAt: at };
const rating = { score: 8.2, total: 42, rank: null };
let dir: string, db: ReturnType<typeof openDatabase>, snapshot: CatalogSnapshot;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'calendar-sqlite-resources-'));
  db = openDatabase(':memory:');
  snapshot = { ...normalizeCatalog(rawCatalog), schemaVersion: 1, activeIds: [],
    fetchedAt: { catalog: at, calendar: at }, overrides: { version: 1, active: [], events: [] } };
  snapshot.items[0].externalIds = { mal: 42, aniList: 57 };
  snapshot.items[0].filmarksUrl = film;
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function save(key: string, data: unknown, fetchedAt = at) {
  return writeFile(join(dir, key + '.json'), JSON.stringify({ version: 1, data, fetchedAt }));
}
async function archiveAt(publishedAt: string) {
  const rows = [1, 2, 99].map(id => ({ id, name: '原名', cn: '中文', aliases: [], type: 'tv', date: '2026-10-01',
    end: '', summary: '历史简介', tags: ['科幻'], episodes: 12, rating, include: true }));
  await writeFile(join(dir, ARCHIVE_FILE), gzipSync(JSON.stringify({ version: 1, digest: '1'.repeat(64), publishedAt, rows })));
  const archive = new ArchiveIndex();
  expect(await archive.load(dir)).toBe(true);
  return archive;
}

it('只读取已知缓存，保留规范化详情、演职员和角色名，丢弃无关字段', async () => {
  const read = vi.spyOn(LegacyCache.prototype, 'read');
  const extra = '不应入库';
  await save('private-settings', { extra });
  await save('character-name-7.backup', { id: 7, name: extra });
  await save(detailCacheKey('bgm:1'), { id: 1, name: '原名', summary: '介绍', rating, extra });
  await save('credits-persons-1', [{ name: '甲', relation: '監督', extra }]);
  await save('credits-characters-1', [{ id: 7, name: '乙', relation: '主角', extra }]);
  await save('character-name-7', { id: 7, name: '乙', name_cn: '小乙', extra });
  const result = await loadResources(dir, snapshot, new ArchiveIndex(), new Map(), now);
  expect(result.skipped).toBe(0);
  expect(read.mock.calls.map(([key]) => key).sort()).toEqual(['character-name-7', 'credits-characters-1', 'credits-persons-1', detailCacheKey('bgm:1')]);
  transaction(db, () => result.write(db));
  const rows = db.prepare('SELECT * FROM resources ORDER BY kind').all();
  expect(JSON.stringify(rows)).not.toContain(extra);
  expect(rows.map(row => [row.kind, row.source_key, JSON.parse(String(row.payload_json))])).toMatchObject([
    ['character-name', '7', { name: '小乙', originalName: '乙' }],
    ['credits-characters', '1', [{ id: 7, name: '乙' }]],
    ['credits-persons', '1', [{ role: '导演', names: ['甲'] }]],
    ['detail', '1', { summary: '介绍', rating }],
  ]);
  expect(db.prepare('SELECT * FROM ratings').get()).toMatchObject({ feed: 'detail', score: 8.2, votes: 42, fetched_at: at });
});

it('按原始量尺保存外站评分，MAL 网页和 API 按时间合并，旧批次无法回退新分', async () => {
  await save(ratingCacheKey('mal', malApiUrl(42)), { ...malData, score: 6, fetchedAt: earlier }, earlier);
  const previous = await loadResources(dir, snapshot, new ArchiveIndex(), new Map(), now);
  await save(ratingCacheKey('mal', mal), malData);
  await save(ratingCacheKey('filmarks', film), { provider: 'filmarks', url: film, score: null, votes: null, status: 'unrated',
    maxScore: 5, fetchedAt: at, filmarksCountsVersion: 1 });
  await save(ratingCacheKey('anilist', 'https://graphql.anilist.co/|{"query":"{Media(id:57,type:ANIME){id type averageScore stats{scoreDistribution{score amount}}}}"}'), { provider: 'anilist',
    url: 'https://anilist.co/anime/57', score: 78, votes: 11, status: 'ready', maxScore: 100, fetchedAt: at });
  const batch = await loadResources(dir, snapshot, new ArchiveIndex(), new Map(), now);
  expect(batch.skipped).toBe(0);
  batch.write(db);
  previous.write(db);
  expect(db.prepare('SELECT * FROM ratings ORDER BY provider').all()).toMatchObject([
    { provider: 'anilist', external_key: '57', score: 78, votes: 11, status: 'ready' },
    { provider: 'filmarks', external_key: '28/31', score: null, votes: null, status: 'unrated' },
    { provider: 'mal', external_key: '42', score: 7.5, votes: 80, feed: 'mal-page', fetched_at: at },
  ]);
});

it('分别跳过损坏、身份错配、非法或未来时间的缓存，其他条目继续入库', async () => {
  await save(detailCacheKey('bgm:1'), { id: 2, name: '错配' });
  await writeFile(join(dir, 'credits-persons-1.json'), '{');
  await save('credits-characters-1', [], '2027-01-20T00:00:00Z');
  await save('character-name-1', { id: 1, name: '甲' }, '2026-02-31T00:00:00Z');
  await save('character-name-2', { id: 3, name: '错配' });
  await save(ratingCacheKey('mal', mal), { ...malData, url: 'https://myanimelist.net/anime/43' });
  await save(ratingCacheKey('mal', malApiUrl(42)), { ...malData, fetchedAt: earlier });
  await save('credits-persons-2', []);
  const result = await loadResources(dir, snapshot, new ArchiveIndex(), new Map(), now);
  expect(result.skipped).toBe(7);
  result.write(db);
  expect(db.prepare('SELECT * FROM resources').all()).toMatchObject([{ kind: 'credits-persons', source_key: '2' }]);
  expect(db.prepare('SELECT * FROM ratings').all()).toEqual([]);
});

it('仅匹配站内历史条目使用 Archive 评分，活跃作品使用放送预览，旧详情不覆盖新分', async () => {
  const archive = await archiveAt(at);
  snapshot.activeIds = ['bgm:1'];
  await save(detailCacheKey('bgm:2'), { id: 2, name: '原名', rating: { ...rating, score: 6.2 } }, earlier);
  const previews = new Map([['bgm:1', { at: Date.parse(earlier), rating: { ...rating, score: 7 } }]]);
  const batch = await loadResources(dir, snapshot, archive, previews, now);
  batch.write(db);
  expect(db.prepare('SELECT * FROM ratings ORDER BY external_key').all()).toMatchObject([
    { external_key: '1', feed: 'preview', fetched_at: earlier, score: 7 },
    { external_key: '2', feed: 'archive', fetched_at: at, score: 8.2 },
  ]);
  expect(db.prepare("SELECT source_key FROM resources WHERE kind='archive' ORDER BY source_key").all())
    .toEqual([{ source_key: '1' }, { source_key: '2' }]);
});

it('Archive 过期时即使原详情文件已被回收，也能恢复之前的在线评分', async () => {
  const archive = await archiveAt(at);
  await save(detailCacheKey('bgm:2'), { id: 2, name: '原名', rating: { ...rating, score: 6.2 } }, earlier);
  (await loadResources(dir, snapshot, archive, new Map(), now)).write(db);
  const score = () => db.prepare("SELECT feed,score FROM ratings WHERE provider='bangumi' AND external_key='2'").get();
  expect(score()).toEqual({ feed: 'archive', score: 8.2 });
  await rm(join(dir, detailCacheKey('bgm:2') + '.json'));
  const later = new Date(now.getTime() + ARCHIVE_RATING_AGE);
  (await loadResources(dir, snapshot, archive, new Map(), later)).write(db);
  expect(score()).toEqual({ feed: 'detail', score: 6.2 });
});

it('到期的 Archive 仍保留简介及真实时间，不再提供评分', async () => {
  const expired = new Date(now.getTime() - ARCHIVE_RATING_AGE).toISOString();
  const batch = await loadResources(dir, snapshot, await archiveAt(expired), new Map(), now);
  batch.write(db);
  expect(db.prepare('SELECT * FROM ratings').all()).toEqual([]);
  expect(db.prepare("SELECT fetched_at, json_extract(payload_json,'$.summary') AS summary FROM resources WHERE kind='archive'").get())
    .toEqual({ fetched_at: expired, summary: '历史简介' });
});
