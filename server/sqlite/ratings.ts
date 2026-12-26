import type { DatabaseSync } from 'node:sqlite';
import { validRating } from '../../shared/ratings.js';
import { ratingTime, type BangumiRatingSources } from '../rating-policy.js';
import type { AnimeRating } from '../../shared/types.js';

// Calendar observations are already in memory. Keep the two disk observations
// separate: an Archive entry can expire before a detail, or be ineligible.
export function readBangumiRatings(db: DatabaseSync, ids: number[], now: number) {
  type Observation = { detail?: BangumiRatingSources['detail']; archive?: { date: string; rating: AnimeRating } };
  const result = new Map<number, Observation>();
  if (!ids.length) return result;
  const rows = db.prepare(`SELECT source_key, kind, fetched_at, json_extract(payload_json,'$.rating') AS rating,
      json_type(payload_json,'$.rating') AS rating_type, json_extract(payload_json,'$.date') AS date
    FROM resources WHERE kind IN ('detail','archive') AND source_key IN (SELECT value FROM json_each(?))`);
  for (const row of rows.iterate(JSON.stringify(ids.map(String)))) {
    if (row.rating_type !== 'object' && row.rating_type !== 'null') continue;
    const id = Number(row.source_key), observation = result.get(id) ?? {};
    const rating: unknown = JSON.parse(String(row.rating));
    if (row.kind === 'detail') {
      const at = ratingTime(String(row.fetched_at));
      if (Number.isFinite(at) && at <= now && (rating === null || validRating(rating))) observation.detail = { at, rating };
    } else if (typeof row.date === 'string' && validRating(rating)) observation.archive = { date: row.date, rating };
    result.set(id, observation);
  }
  return result;
}
