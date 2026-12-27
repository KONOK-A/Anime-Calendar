import { setImmediate } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { AnimeRating, CatalogSnapshot } from '../../shared/types.js';
import type { Adaptation } from '../../shared/adaptation.js';
import { validRating } from '../../shared/ratings.js';
import { normalizeSearchTitle } from '../../shared/catalog-search.js';
import type { DiscoveryArchive, EntityRow } from '../discovery-archive.js';
import type { ArchiveIndex } from '../archive.js';
import { transaction } from './database.js';
import { revision } from './sources.js';

// This projection uses Bangumi IDs only. Results always resolve through the
// currently listed public catalog. The term key supports exact/prefix lookup.
const columns = {
  entity: 'kind TEXT, id INTEGER, name TEXT NOT NULL, original TEXT NOT NULL, names TEXT NOT NULL, PRIMARY KEY(kind,id)',
  term: 'word TEXT, kind TEXT, id INTEGER, PRIMARY KEY(word,kind,id)',
  staff: 'subject_id INTEGER, person_id INTEGER, position INTEGER, PRIMARY KEY(subject_id,person_id,position)',
  cast: 'subject_id INTEGER, character_id INTEGER, person_id INTEGER, role INTEGER, voice_type INTEGER, PRIMARY KEY(subject_id,character_id,person_id,voice_type)',
  tag: 'subject_id INTEGER, tag TEXT, votes INTEGER, PRIMARY KEY(subject_id,tag)',
  related: 'subject_id INTEGER, related_id INTEGER, relation INTEGER, PRIMARY KEY(subject_id,related_id,relation)',
};
const indexes = `
  CREATE INDEX IF NOT EXISTS staff_by_person ON discovery_staff(person_id,position,subject_id);
  CREATE INDEX IF NOT EXISTS cast_by_person ON discovery_cast(person_id,subject_id);
  CREATE INDEX IF NOT EXISTS cast_by_character ON discovery_cast(character_id,subject_id);
  CREATE INDEX IF NOT EXISTS works_by_tag ON discovery_tag(tag,subject_id);
  CREATE INDEX IF NOT EXISTS reverse_relation ON discovery_related(related_id,subject_id);`;
const tables = Object.entries(columns);

export function discoveryRevision(archive: ArchiveIndex, snapshot: CatalogSnapshot) {
  if (!archive.discoveryVersion || archive.partial) return;
  return revision(['terms', archive.revision, archive.discoveryVersion, snapshot.items.map(item => item.bangumiId).filter(Boolean).sort()]);
}

// TEMP belongs to this connection. Yield between batches without holding a
// transaction on the live tables. Only the final delta runs inside publication.
export async function prepareDiscovery(db: DatabaseSync, archive: ArchiveIndex, snapshot: CatalogSnapshot) {
  const key = discoveryRevision(archive, snapshot);
  if (!key) return;
  const saved = db.prepare("SELECT revision FROM sync_state WHERE source='discovery'").get();
  if (saved?.revision === key) return;
  const data = await archive.discoveryForPublication();
  if (!data) return;
  function dispose() {
    for (const [name] of tables) db.exec(`DROP TABLE IF EXISTS temp.stage_${name};
      DROP TABLE IF EXISTS temp.removed_${name}; DROP TABLE IF EXISTS temp.added_${name};`);
  }
  const publishedAt = archive.publishedAt;
  try {
    for (const [name, definition] of tables) db.exec(`CREATE TEMP TABLE stage_${name} (${definition}) WITHOUT ROWID`);
    await writeDiscovery(db, data, snapshot);
    // Weekly changes usually touch only a few works. Diff outside the write
    // transaction, then apply changed primary keys, leaving unchanged rows alone.
    const changes: string[] = [];
    for (const [name, definition] of tables) {
      const table = 'discovery_' + name;
      const primary = db.prepare(`PRAGMA table_info(${table})`).all().filter(row => row.pk);
      if (!primary.length) {
        const create = `CREATE TABLE ${table} (${definition}) WITHOUT ROWID;
          INSERT INTO ${table} SELECT * FROM temp.stage_${name};`;
        // On first install nothing can read this projection until its sync_state
        // marker commits with the catalog. Yield between the large initial copies.
        if (saved) changes.push(create);
        else {
          transaction(db, () => db.exec(create));
          await setImmediate();
        }
        continue;
      }
      const keys = primary.map(row => row.name).join(',');
      db.exec(`CREATE TEMP TABLE removed_${name} AS SELECT * FROM ${table} EXCEPT SELECT * FROM temp.stage_${name}`);
      await setImmediate();
      db.exec(`CREATE TEMP TABLE added_${name} AS SELECT * FROM temp.stage_${name} EXCEPT SELECT * FROM ${table}`);
      await setImmediate();
      changes.push(`DELETE FROM ${table} WHERE (${keys}) IN (SELECT ${keys} FROM temp.removed_${name});
        INSERT INTO ${table} SELECT * FROM temp.added_${name};`);
    }
    if (!saved) {
      db.exec(indexes);
      await setImmediate();
    }
    return {
      publish(at: string) {
        db.exec(changes.join('\n'));
        if (saved) db.exec(indexes);
        db.prepare(`INSERT OR REPLACE INTO sync_state(source,scope,accepted_at,checked_at,revision,accepted_count)
          VALUES('discovery','all',?,?,?,?)`).run(publishedAt, at, key, snapshot.items.length);
      },
      dispose,
    };
  } catch (error) { dispose(); throw error; }
}

async function writeDiscovery(db: DatabaseSync, archive: DiscoveryArchive, snapshot: CatalogSnapshot) {
  const subjects = new Set(snapshot.items.map(item => item.bangumiId));
  const people = new Set<number>(), characters = new Set<number>();
  const staff = db.prepare('INSERT OR IGNORE INTO stage_staff VALUES(?,?,?)');
  const cast = db.prepare('INSERT OR IGNORE INTO stage_cast VALUES(?,?,?,?,?)');
  const tag = db.prepare('INSERT OR IGNORE INTO stage_tag VALUES(?,?,?)');
  const related = db.prepare('INSERT OR IGNORE INTO stage_related VALUES(?,?,?)');
  const entity = db.prepare('INSERT INTO stage_entity VALUES(?,?,?,?,?)');
  const term = db.prepare('INSERT INTO stage_term VALUES(?,?,?)');

  let count = 0;
  for (const row of archive.staff) if (subjects.has(row[0])) {
    staff.run(...row);
    people.add(row[1]);
    if (++count % 2000 === 0) await setImmediate();
  }
  for (const row of archive.cast) if (subjects.has(row[0])) {
    cast.run(...row);
    characters.add(row[1]);
    if (row[2]) people.add(row[2]);
    if (++count % 2000 === 0) await setImmediate();
  }
  for (const row of archive.tags) if (subjects.has(row[0])) tag.run(...row);
  for (const row of archive.related) if (subjects.has(row[0]) && subjects.has(row[1])) related.run(...row);

  async function saveNames(kind: string, rows: EntityRow[], wanted: Set<number>) {
    for (const [id, name, original, aliases] of rows) {
      if (!wanted.has(id)) continue;
      const keys = new Set([name, original, ...aliases].map(normalizeSearchTitle).filter(Boolean));
      entity.run(kind, id, name, original, '\n' + [...keys].join('\n') + '\n');
      for (const key of keys) term.run(key, kind, id);
      if (++count % 500 === 0) await setImmediate();
    }
  }
  await saveNames('person', archive.people, people);
  await saveNames('character', archive.characters, characters);
}

// Read a compact projection only for relevant titles. Do not fill or evict the
// small interactive detail cache while sorting thousands of archived works.
export function searchDetails(db: DatabaseSync, ids: number[], now: number) {
  const details = new Map<number, { at: number; rating: AnimeRating | null; episodes: number | null; adaptation: Adaptation | null; hasTags: boolean }>();
  if (!ids.length) return details;
  const rows = db.prepare(`SELECT source_key, fetched_at, json_extract(payload_json, '$.episodes') AS episodes,
    json_extract(payload_json, '$.adaptation') AS adaptation, json_array_length(payload_json, '$.tags') AS tag_count,
    json_extract(payload_json, '$.rating') AS rating
    FROM resources WHERE kind='detail' AND json_type(payload_json, '$.rating') IN ('null', 'object')
    AND source_key IN (SELECT value FROM json_each(?))`);
  for (const row of rows.iterate(JSON.stringify(ids.map(String)))) {
    const at = Date.parse(String(row.fetched_at));
    const rating = JSON.parse(String(row.rating));
    if (!Number.isFinite(at) || at > now || rating !== null && !validRating(rating)) continue;
    const count = Number(row.episodes);
    details.set(Number(row.source_key), { at, rating, episodes: Number.isSafeInteger(count) && count > 0 ? count : null,
      adaptation: row.adaptation as Adaptation | null, hasTags: Number(row.tag_count) > 0 });
  }
  return details;
}
