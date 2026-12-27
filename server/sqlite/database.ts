import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const databaseName = 'anime-calendar.sqlite';
const applicationId = 0x414e494d; // ANIM
const schemaVersion = 2;

const animeTable = (name: 'anime' | 'anime_v2') => `
CREATE TABLE ${name} (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL, original_title TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('tv','web','movie','ova')),
  season TEXT NOT NULL, begin_raw TEXT NOT NULL, official_site TEXT, source_url TEXT NOT NULL,
  sort_order INTEGER NOT NULL, listed INTEGER NOT NULL CHECK(listed IN (0,1)),
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  aliases_json TEXT NOT NULL CHECK(json_type(aliases_json)='array'),
  platforms_json TEXT NOT NULL CHECK(json_type(platforms_json)='array'),
  reviewed INTEGER NOT NULL CHECK(reviewed IN (0,1)),
  episodes INTEGER CHECK(episodes IS NULL OR (episodes>0 AND reviewed=1)),
  extra_json TEXT NOT NULL CHECK(json_type(extra_json)='object')
) STRICT;`;
const seasonIndex = 'CREATE INDEX by_season ON anime(season,sort_order) WHERE listed=1;';
const schema = `${animeTable('anime')}${seasonIndex}

CREATE TABLE public_ids (
  public_id TEXT PRIMARY KEY, anime_id INTEGER NOT NULL REFERENCES anime(id),
  main INTEGER NOT NULL CHECK(main IN (0,1))
) STRICT;
CREATE UNIQUE INDEX main_per_anime ON public_ids(anime_id) WHERE main=1;

CREATE TABLE external_links (
  anime_id INTEGER NOT NULL REFERENCES anime(id), provider TEXT NOT NULL,
  external_key TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(anime_id,provider)
) STRICT;
CREATE INDEX lookup_provider ON external_links(provider,external_key);
CREATE UNIQUE INDEX one_bangumi_link ON external_links(external_key) WHERE provider='bangumi';

CREATE TABLE airing_rules (
  anime_id INTEGER NOT NULL REFERENCES anime(id),
  channel TEXT NOT NULL CHECK(channel IN ('broadcast','network')),
  anchor TEXT, frequency TEXT NOT NULL, raw TEXT NOT NULL, ends_at TEXT,
  network_json TEXT CHECK(json_type(network_json)='object'), PRIMARY KEY(anime_id,channel)
) STRICT;
CREATE TABLE airing_events (
  seq INTEGER PRIMARY KEY, anime_id INTEGER NOT NULL REFERENCES anime(id),
  at TEXT NOT NULL, original_at TEXT, status TEXT NOT NULL CHECK(status IN ('scheduled','cancelled')),
  source_url TEXT NOT NULL, extra_json TEXT NOT NULL CHECK(json_type(extra_json)='object')
) STRICT;
CREATE INDEX events_by_anime ON airing_events(anime_id,at);

CREATE TABLE ratings (
  provider TEXT NOT NULL CHECK(provider IN ('bangumi','mal','anilist','filmarks')),
  external_key TEXT NOT NULL, score REAL, votes INTEGER CHECK(votes>=0),
  status TEXT NOT NULL CHECK(status IN ('ready','unrated')), fetched_at TEXT NOT NULL, feed TEXT NOT NULL,
  CHECK((status='ready' AND score IS NOT NULL AND score>0 AND
    score<=CASE provider WHEN 'anilist' THEN 100 WHEN 'filmarks' THEN 5 ELSE 10 END)
    OR (status='unrated' AND score IS NULL)), PRIMARY KEY(provider,external_key)
) STRICT;
CREATE TABLE resources (
  kind TEXT NOT NULL, source_key TEXT NOT NULL, fetched_at TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), PRIMARY KEY(kind,source_key)
) STRICT;
CREATE TABLE sync_state (
  source TEXT NOT NULL, scope TEXT NOT NULL, accepted_at TEXT, checked_at TEXT NOT NULL,
  revision TEXT, accepted_count INTEGER NOT NULL CHECK(accepted_count>=0), last_error TEXT,
  context_json TEXT CHECK(json_valid(context_json)), PRIMARY KEY(source,scope)
) STRICT;
CREATE TABLE review_issues (
  source TEXT NOT NULL, scope TEXT NOT NULL, source_key TEXT NOT NULL, reason TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)), PRIMARY KEY(source,scope,source_key,reason)
) STRICT;
`;

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// SQLite cannot widen a CHECK constraint in place. Keep all child references
// pointing at "anime" while replacing the parent inside a single transaction.
function migrateCatalog(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    transaction(db, () => {
      db.exec(`${animeTable('anime_v2')}
        INSERT INTO anime_v2 SELECT * FROM anime;
        DROP TABLE anime;
        ALTER TABLE anime_v2 RENAME TO anime;
        ${seasonIndex}`);
      checkDatabase(db);
      db.exec(`PRAGMA user_version=${schemaVersion}`);
    });
  } finally { db.exec('PRAGMA foreign_keys=ON'); }
}

export function openDatabase(path: string, options: { readOnly?: boolean } = {}): DatabaseSync {
  const readOnly = options.readOnly ?? false;
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000, readOnly });
  try {
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    const owner = db.prepare('PRAGMA application_id').get()!.application_id;
    if (!readOnly && version === 0 && owner === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      transaction(db, () => db.exec(schema + `PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion};`));
    } else if (owner === applicationId && version === 1) {
      if (!readOnly) migrateCatalog(db);
    } else if (owner !== applicationId || version !== schemaVersion) {
      throw new Error('数据库标识或版本不匹配，已停止操作。');
    }
    if (!readOnly) db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function checkDatabase(db: DatabaseSync) {
  if (db.prepare('PRAGMA foreign_key_check').get() ||
      db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('SELECT 1 FROM anime a WHERE NOT EXISTS (SELECT 1 FROM public_ids WHERE anime_id=a.id AND main=1) LIMIT 1').get()) {
    throw new Error('数据库完整性或作品身份校验失败。');
  }
}

export async function databasePath(directory: string, create = false) {
  if (create) await mkdir(directory, { recursive: true });
  const path = join(directory, databaseName);
  if (!(await lstat(directory)).isDirectory()) throw new Error('需要真实的本地缓存目录。');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = await lstat(path + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('数据库位置异常，已停止导入。');
  }
  return path;
}
