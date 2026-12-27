import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { applyRatingMap } from '../rating-map.js';
import { readRatingMap } from './sources.js';
import { prepareDiscovery } from './discovery.js';
import { writePublication } from './publication.js';
import { AnimeService } from '../service.js';
import { readCatalog, registerAlias } from './catalog.js';
import { checkDatabase, databasePath, openDatabase, transaction } from './database.js';
import { loadResources } from './resources.js';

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
  const local = await AnimeService.readLocalCatalog(directory, overridesPath, at);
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
