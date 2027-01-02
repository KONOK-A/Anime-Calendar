import type { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ListedReleases } from '../archive.js';
import { applyRatingMap } from '../rating-map.js';
import { readRatingMap } from './sources.js';
import { prepareDiscovery } from './discovery.js';
import { writePublication } from './publication.js';
import { AnimeService } from '../service.js';
import { readCatalog, registerAlias } from './catalog.js';
import { checkDatabase, databasePath, openDatabase, transaction } from './database.js';
import { loadResources } from './resources.js';

// Include aliases just like the live publication. A failed input check must not create or migrate the target database.
function listedReleases(path: string): ListedReleases | undefined {
  if (!statSync(path, { throwIfNoEntry: false })?.size) return;
  const db = openDatabase(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT p.public_id, a.type, a.original_title, a.begin_raw FROM anime a
      JOIN public_ids p ON p.anime_id=a.id WHERE a.listed=1 AND a.type IN ('movie','ova')`).all();
    return new Map(rows.map(row => [String(row.public_id), {
      type: row.type as 'movie' | 'ova', originalTitle: String(row.original_title), begin: String(row.begin_raw),
    }]));
  } finally { db.close(); }
}

function totals(db: DatabaseSync) {
  const count = (table: string) => Number(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n);
  return {
    listed: count('anime WHERE listed=1'), retained: count('anime WHERE listed=0'), ids: count('public_ids'),
    links: count('external_links'), rules: count('airing_rules'), events: count('airing_events'),
    ratings: count('ratings'), resources: count('resources'), issues: count('review_issues'),
  };
}

export async function importLocalCatalog(directory: string, overridesPath: string, options: {
  now?: Date; confirmedAliases?: ReadonlyMap<string, string>;
} = {}) {
  const at = options.now ?? new Date();
  const path = await databasePath(directory);
  const local = await AnimeService.readLocalCatalog(directory, overridesPath, at, listedReleases(path));
  const db = openDatabase(path);
  try {
    local.ratingMap = readRatingMap(db);
    if (local.ratingMap) local.autoLinks = applyRatingMap(local.snapshot.items, local.ratingMap.rows, local.ratingLinks);
    const cached = await loadResources(directory, local.snapshot, local.archive, local.previews, at);
    const discovery = await prepareDiscovery(db, local.archive, local.snapshot);
    return transaction(db, () => {
      for (const [alias, primary] of options.confirmedAliases ?? []) registerAlias(db, primary, alias);
      const { expected } = writePublication(db, local, at, cached, discovery);
      checkDatabase(db);
      const actual = readCatalog(db);
      if (!isDeepStrictEqual(actual, JSON.parse(JSON.stringify(expected)))) {
        throw new Error('SQLite 回读结果与原目录不一致，已回滚。');
      }
      return { ...totals(db), skippedCaches: cached.skipped };
    });
  } finally { db.close(); }
}
