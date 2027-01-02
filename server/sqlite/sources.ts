import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBase, CatalogSnapshot } from '../../shared/types.js';
import { calendarDay } from '../catalog-supplement.js';
import { instant } from '../normalize.js';
import { normalizeStreamingData, streamingPageShrank } from '../streaming-sources.js';
import type { ArchiveIndex } from '../archive.js';
import type { RatingMap } from '../rating-map.js';
import type { LocalCatalog } from './catalog.js';

export function revision(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function seriesCount(base: CatalogBase) {
  return base.items.filter(a => a.type === 'tv' || a.type === 'web').length;
}

// Compare filtered, deduplicated bangumi-data before either cache or SQLite publication.
export function checkCatalogSize(db: DatabaseSync, next: CatalogBase, current?: CatalogBase | null) {
  const series = seriesCount(next);
  const saved = db.prepare(`SELECT c.accepted_count, json_extract(p.context_json, '$.baseSeriesCount') AS series
    FROM sync_state c LEFT JOIN sync_state p ON p.source='projection' AND p.scope='all'
    WHERE c.source='catalog' AND c.scope='all'`).get();
  // Older checkpoints have no series count. Only base titles can lack a Bangumi link.
  const priorSeries = saved && (saved.series ?? db.prepare(`SELECT count(*) AS n FROM anime a
    LEFT JOIN external_links l ON l.anime_id=a.id AND l.provider='bangumi'
    WHERE a.listed=1 AND a.type IN ('tv','web') AND (l.origin IS NULL OR l.origin='bangumi-data')`).get()!.n);
  const previous = Math.max(current?.items.length ?? 0, Number(saved?.accepted_count ?? 0));
  const previousSeries = Math.max(current ? seriesCount(current) : 0, Number(priorSeries ?? 0));
  if (series < previousSeries * 0.9) {
    throw new Error(`基础目录的 TV / WEB 从 ${previousSeries} 部异常减少至 ${series} 部，已保留原目录。`);
  }
  if (next.items.length < previous * 0.9) {
    throw new Error(`基础目录从 ${previous} 部异常减少至 ${next.items.length} 部，已保留原目录。`);
  }
  return series;
}

export function readRatingMap(db: DatabaseSync): RatingMap | undefined {
  const data = db.prepare("SELECT context_json FROM sync_state WHERE source='rating-map' AND scope='all'").get()?.context_json;
  return data ? JSON.parse(String(data)) : undefined;
}

export function checkpoints(db: DatabaseSync, editorial: ReadonlyMap<string, string>) {
  const state = db.prepare("SELECT * FROM sync_state WHERE source=? AND scope='all'");
  const projection = state.get('projection')?.context_json;
  if (!projection) return null; // Earlier offline imports have no resumable source data.
  const prior = db.prepare("SELECT scope,revision FROM sync_state WHERE source='editorial'").all();
  const calendar = state.get('calendar'), supplement = state.get('annict');
  const pages = db.prepare("SELECT * FROM sync_state WHERE source='streaming' AND context_json IS NOT NULL").all()
    .map(row => ({
      ...normalizeStreamingData({ season: row.scope, records: JSON.parse(String(row.context_json)) }),
      fetchedAt: String(row.accepted_at),
    }));
  return {
    ratingMap: readRatingMap(db),
    pages, rawRevision: JSON.parse(String(projection)).rawRevision as string | undefined,
    archive: state.get('archive')?.revision, discovery: state.get('discovery')?.revision,
    editorialChanged: prior.length !== editorial.size || prior.some(row => editorial.get(String(row.scope)) !== row.revision),
    calendar: calendar?.context_json ? JSON.parse(String(calendar.context_json)) as unknown : undefined,
    supplement: supplement?.context_json ? { data: JSON.parse(String(supplement.context_json)) as unknown, at: String(supplement.accepted_at) } : undefined,
  };
}

export async function loadArchiveSource(directory: string, archive: ArchiveIndex, db: DatabaseSync) {
  const old = db.prepare("SELECT accepted_at,accepted_count,revision FROM sync_state WHERE source='archive'").get();
  const accepted = old ? { at: String(old.accepted_at), count: Number(old.accepted_count) } : undefined;
  if (await archive.load(directory, accepted)) return true;
  if (!old || archive.publishedAt) return false;
  const rows = db.prepare("SELECT payload_json FROM resources WHERE kind='archive' ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.payload_json)));
  if (!rows.length || !rows.every(row => row.id)) return false;
  const key = String(old.revision);
  const parts = /^(\d+):(.+)$/.exec(key);
  archive.restore({ version: parts ? Number(parts[1]) : 1, publishedAt: String(old.accepted_at), digest: parts?.[2] ?? key, rows });
  return true;
}

export function writeSources(db: DatabaseSync, local: LocalCatalog, snapshot: CatalogSnapshot, checkedAt: string) {
  const previous = db.prepare('SELECT * FROM sync_state WHERE source=? AND scope=?');
  const save = db.prepare(`INSERT OR REPLACE INTO sync_state
    (source,scope,accepted_at,checked_at,revision,accepted_count,last_error,context_json)
    VALUES (?,?,?,?,?,?,NULL,?)`);
  function source(name: string, at: string | null, count: number, digest: string, context?: unknown, scope = 'all') {
    const old = previous.get(name, scope);
    if (at !== null && (!calendarDay(at.slice(0, 10)) || !instant(at) || Date.parse(at) > Date.parse(checkedAt))) {
      throw new Error(`来源 ${name} 的时间无效或晚于导入时间。`);
    }
    if (old?.accepted_at && (!at || Date.parse(at) < Date.parse(String(old.accepted_at)))) {
      throw new Error(`来源 ${name} 缺失或早于数据库中的版本，已停止导入。`);
    }
    // A mass loss of dates must still fail the shrinkage check even when individual titles can be held.
    const fresh = name === 'projection' ? count - local.archive.heldReleases.size : count;
    if (old && (name === 'archive' || name === 'projection') && fresh < Number(old.accepted_count) * 0.9) {
      throw new Error('目录条目异常减少，已保留数据库原有数据。');
    }
    if (at) save.run(name, scope, at, checkedAt, digest, count, context ? JSON.stringify(context) : null);
  }

  // Preserve ordering and unmatched active IDs, and keep editorial exceptions separate from the materialized rows.
  const { items, overrides: { events, ...overrides }, ...context } = snapshot;
  const baseSeriesCount = checkCatalogSize(db, local.base);
  const base = revision(local.base.items);
  const structure = revision([items, snapshot.overrides, snapshot.activeIds, base, local.annict, [...local.editorial], [...local.autoLinks]]);
  const prior = previous.get('projection', 'all');
  const archive = previous.get('archive', 'all');
  source('catalog', snapshot.fetchedAt.catalog, local.base.items.length, base, { ...context, overrides });
  source('calendar', snapshot.fetchedAt.calendar, snapshot.activeIds.length, revision(snapshot.activeIds), local.calendar);
  // A restored subset can enrich the current catalog, never reset the full source baseline.
  if (!local.archive.partial) source('archive', local.archive.publishedAt || null, local.archive.size, local.archive.revision);
  source('annict', local.annictAt, local.annict.additions.length, revision(local.annict), local.annict);
  if (local.ratingMap) {
    const map = local.ratingMap;
    source('rating-map', map.at, map.rows.length, revision(map.rows), map);
  }
  source('projection', checkedAt, items.length, structure, { warnings: local.catalogWarnings, rawRevision: local.rawRevision, baseSeriesCount });
  for (const row of db.prepare("SELECT scope FROM sync_state WHERE source='editorial'").all()) {
    if (!local.editorial.has(String(row.scope))) throw new Error('缺少上次导入的人工核实文件，已停止导入。');
  }
  for (const [name, digest] of local.editorial) source('editorial', checkedAt, 1, digest, undefined, name);
  for (const row of db.prepare("SELECT scope FROM sync_state WHERE source='streaming'").all()) {
    if (!local.streaming.has(String(row.scope))) {
      db.prepare("DELETE FROM sync_state WHERE source='streaming' AND scope=?").run(row.scope);
    }
  }
  for (const [season, { fetchedAt, records, page }] of local.streaming) {
    const old = previous.get('streaming', season)?.context_json;
    if (old && page.length && streamingPageShrank(JSON.parse(String(old)), page)) throw new Error('官方网络排期异常减少。');
    source('streaming', fetchedAt, records.length, revision(records), page, season);
  }

  db.exec("DELETE FROM review_issues WHERE source IN ('annict','catalog')");
  const issue = db.prepare('INSERT INTO review_issues(source,scope,source_key,reason,evidence_json) VALUES(?,?,?,?,?)');
  if (!local.archive.partial) {
    db.exec("DELETE FROM review_issues WHERE source='archive' AND reason IN ('same-title','missing-release-date')");
    for (const [id, row] of local.archive.heldReleases) {
      issue.run('archive', 'all', String(id), 'missing-release-date', JSON.stringify({ type: row.type, date: row.date }));
    }
    for (const id of local.archive.titleConflicts) {
      issue.run('archive', 'all', String(id), 'same-title', JSON.stringify({ bangumiId: id }));
    }
  }
  for (const [id, skipped] of local.duplicates) {
    issue.run('catalog', 'all', id, 'duplicate-id', JSON.stringify({ skipped }));
  }
  const workSeasons = new Map(Object.entries(local.annict.batches).flatMap(([season, batch]) =>
    batch.works.map(w => [w.id, season] as const)));
  for (const row of local.annict.review) {
    issue.run('annict', workSeasons.get(row.id) ?? 'unknown', String(row.id), row.issue, JSON.stringify({ bangumiId: row.bangumiId }));
  }
  return {
    sameCatalog: prior?.revision === structure,
    sameArchive: archive?.revision === local.archive.revision && archive?.accepted_at === local.archive.publishedAt,
  };
}
