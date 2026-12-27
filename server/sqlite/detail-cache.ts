import type { DatabaseSync } from 'node:sqlite';
import { validRating } from '../../shared/ratings.js';
import { bangumiRating, coverVariants, trustedCover } from '../bangumi-preview.js';
import { normalizeCast } from '../credits.js';
import { isRecord } from '../normalize.js';
import { ratingTime } from '../rating-policy.js';
import { transaction } from './database.js';

function identity(key: string) {
  const match = /^(detail|credits-persons|credits-characters|character-name)-([1-9]\d*)$/.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('资料键无效');
  return { kind: match[1], id: match[2] };
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function staff(value: unknown) {
  if (!Array.isArray(value)) throw new Error('职员资料无效');
  return value.map(entry => {
    if (!isRecord(entry) || typeof entry.role !== 'string' || !strings(entry.names)) throw new Error('职员资料无效');
    const { role, names, personIds } = entry;
    if (personIds === undefined) return { role, names };
    if (!Array.isArray(personIds) || personIds.length !== names.length ||
      !personIds.every(id => id === null || Number.isSafeInteger(id) && id > 0)) throw new Error('职员身份无效');
    return { role, names, personIds };
  });
}

// The database stores the normalized shape, not the upstream response. In particular,
// do not allow fields in a cached detail to override the catalog identity.
function payload(kind: string, id: string, value: unknown) {
  if (kind === 'credits-persons') return staff(value);
  if (kind === 'credits-characters') return normalizeCast(value);
  if (!isRecord(value)) throw new Error('资料无效');
  if (kind === 'character-name') {
    if (value.id !== Number(id) || typeof value.name !== 'string' || typeof value.originalName !== 'string') throw new Error('角色名无效');
    return { id: value.id, name: value.name, originalName: value.originalName };
  }
  const { summary, episodes, rating, tags, adaptation, imageVariants: images } = value;
  if (typeof summary !== 'string' || !strings(tags) || !isRecord(images)
      || episodes !== null && (!Number.isSafeInteger(episodes) || Number(episodes) <= 0)
      || rating !== null && !validRating(rating)
      || adaptation !== null && adaptation !== '原创' && adaptation !== '漫改' && adaptation !== '小说改' && adaptation !== '游戏改') {
    throw new Error('详情资料无效');
  }
  return { summary, episodes, tags, adaptation, staff: staff(value.staff), rating: bangumiRating(rating),
    image: trustedCover(value.image) ?? null, imageVariants: coverVariants(images) };
}

export interface CachedResource<T> { data: T; fetchedAt: string }

export function readResource<T>(db: DatabaseSync, key: string, now: number): CachedResource<T> | null {
  const { kind, id } = identity(key);
  const row = db.prepare('SELECT fetched_at,payload_json FROM resources WHERE kind=? AND source_key=?').get(kind, id);
  if (!row) return null;
  const fetchedAt = String(row.fetched_at), at = ratingTime(fetchedAt);
  if (!Number.isFinite(at) || at > now) return null;
  try {
    const data = payload(kind, id, JSON.parse(String(row.payload_json))) as T;
    return { data, fetchedAt };
  } catch { return null; } // An incompatible cache entry can be refreshed on demand.
}

export function writeResource<T>(db: DatabaseSync, key: string, data: T, fetchedAt: string): T {
  const { kind, id } = identity(key);
  const value = payload(kind, id, data);
  transaction(db, () => {
    const result = db.prepare(`INSERT INTO resources(kind,source_key,fetched_at,payload_json) VALUES(?,?,?,?)
      ON CONFLICT(kind,source_key) DO UPDATE SET fetched_at=excluded.fetched_at,payload_json=excluded.payload_json
      WHERE excluded.fetched_at>=resources.fetched_at`).run(kind, id, fetchedAt, JSON.stringify(value));
    if (!result.changes) throw new Error('已有较新的资料');
    if ('rating' in value) {
      const rating = value.rating;
      // A detail wins a tie against both the calendar and Archive, including an explicit null.
      db.prepare(`INSERT INTO ratings(provider,external_key,score,votes,status,fetched_at,feed)
        VALUES('bangumi',?,?,?,?,?,'detail') ON CONFLICT(provider,external_key) DO UPDATE SET
        score=excluded.score,votes=excluded.votes,status=excluded.status,fetched_at=excluded.fetched_at,feed=excluded.feed
        WHERE excluded.fetched_at>=ratings.fetched_at`).run(id, rating?.score ?? null, rating?.total ?? null,
        rating ? 'ready' : 'unrated', fetchedAt);
    }
  });
  return value as T;
}
