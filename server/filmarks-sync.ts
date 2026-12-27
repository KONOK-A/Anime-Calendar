import type { DatabaseSync } from 'node:sqlite';
import { acceptsFilmarksPage, filmarksKey, filmarksUrlFromKey, parseFilmarksUrl } from '../shared/filmarks.js';
import { FILMARKS_MAX_AGE } from '../shared/scores.js';
import { isRecord } from './normalize.js';
import { transaction } from './sqlite/database.js';
import { ratingWriter } from './sqlite/provider-ratings.js';

const DAY = 86_400_000;
export interface FilmarksTarget { id: string; key: string }
export interface FilmarksObservation extends FilmarksTarget { score: number; votes: number; fetchedAt: string }

export function isFilmarksTarget(value: unknown): value is FilmarksTarget {
  if (!isRecord(value) || typeof value.id !== 'string' || !/^bgm:[1-9]\d*$/.test(value.id) || typeof value.key !== 'string') return false;
  const link = parseFilmarksUrl(filmarksUrlFromKey(value.key));
  return !!link && filmarksKey(link) === value.key;
}

function linked(db: DatabaseSync) {
  const rows = db.prepare(`SELECT p.public_id AS id,l.external_key AS key,a.type,a.active,a.begin_raw,r.fetched_at,
    json_extract(a.extra_json,'$.edition') AS edition,
    count(*) OVER (PARTITION BY l.external_key) AS owners
    FROM external_links l JOIN anime a ON a.id=l.anime_id JOIN public_ids p ON p.anime_id=a.id AND p.main=1
    LEFT JOIN ratings r ON r.provider=l.provider AND r.external_key=l.external_key
    WHERE l.provider='filmarks' AND a.listed=1 ORDER BY r.fetched_at, a.begin_raw DESC`).all();
  return rows.filter(row => row.owners === 1 && isFilmarksTarget(row) &&
    acceptsFilmarksPage(row.key.startsWith('movies/'), row.type, row.edition));
}

export function planFilmarks(db: DatabaseSync, now: number): FilmarksTarget[] {
  // Only recently fetched details indicate demand. Archive and calendar imports do not.
  const recent = db.prepare("SELECT source_key FROM resources WHERE kind='detail' AND fetched_at BETWEEN ? AND ?")
    .all(new Date(now - 7 * DAY).toISOString(), new Date(now).toISOString());
  const requested = new Set(recent.map(row => 'bgm:' + row.source_key));
  const daily: FilmarksTarget[] = [], details: FilmarksTarget[] = [];
  const history: FilmarksTarget[] = [];
  for (const row of linked(db)) {
    const target = { id: String(row.id), key: String(row.key) };
    const start = Date.parse(String(row.begin_raw));
    if (start > now) continue;
    const period = row.active || start >= now - 120 * DAY ? DAY : 5 * DAY;
    if (row.fetched_at && Date.parse(String(row.fetched_at)) > now - period) continue;
    if (period === DAY) daily.push(target);
    else if (requested.has(target.id)) details.push(target);
    else history.push(target);
  }
  // Reserve some progress for both film and series backlogs while serving
  // priority titles. Then resume the global oldest-first order from SQLite.
  const priority = daily.concat(details), batch = 10;
  const films = history.filter(item => item.key.startsWith('movies/'));
  const other = history.filter(item => !item.key.startsWith('movies/'));
  const targets: FilmarksTarget[] = [];
  for (let i = 0; i * batch < priority.length; i++) {
    targets.push(...priority.slice(i * batch, (i + 1) * batch));
    if (films[i]) targets.push(films[i]);
    if (other[i]) targets.push(other[i]);
  }
  const scheduled = new Set(targets);
  return targets.concat(history.filter(row => !scheduled.has(row)));
}

export function isObservation(row: unknown): row is FilmarksObservation {
  if (!isRecord(row) || !isFilmarksTarget(row)) return false;
  const { score, votes, fetchedAt } = row;
  return typeof score === 'number' && score >= 1 && score <= 5 &&
    typeof votes === 'number' && Number.isSafeInteger(votes) && votes > 0 &&
    typeof fetchedAt === 'string' && Number.isFinite(Date.parse(fetchedAt)) && new Date(fetchedAt).toISOString() === fetchedAt;
}

export function importFilmarks(db: DatabaseSync, rows: unknown, now: number) {
  if (!Array.isArray(rows) || rows.length > 1000 || !rows.every(isObservation) ||
      rows.some(row => Date.parse(row.fetchedAt) > now)) throw new Error('Filmarks 同步数据无效。');
  return transaction(db, () => {
    const current = new Map(linked(db).map(row => [row.id, row.key]));
    const save = ratingWriter(db);
    let updated = 0;
    for (const row of rows) {
      if (current.get(row.id) !== row.key || now - Date.parse(row.fetchedAt) >= FILMARKS_MAX_AGE) continue;
      updated += Number(save.run('filmarks', row.key, row.score, row.votes, 'ready', row.fetchedAt, 'filmarks-sync').changes);
    }
    return { updated, skipped: rows.length - updated };
  });
}
