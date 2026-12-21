import type { DatabaseSync } from 'node:sqlite';
import { ratingProviders, scales, summarizeRatings, validProviderRating, type ProviderRating, type RatingProvider, type RatingSummary } from '../../shared/scores.js';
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

const pages: Record<RatingProvider, string> = {
  bangumi: 'https://bgm.tv/subject/', mal: 'https://myanimelist.net/anime/',
  filmarks: 'https://filmarks.com/animes/', anilist: 'https://anilist.co/anime/',
};

// Read the published rating projection in a single pass. A shared provider entry
// belongs to every linked season; unlinked, unobserved and unrated remain distinct.
export function readRatingSummaries(db: DatabaseSync) {
  const rows = db.prepare(`SELECT p.public_id,l.provider,l.external_key,r.score,r.votes,r.status,r.fetched_at
    FROM anime a JOIN public_ids p ON a.id=p.anime_id AND p.main=1
    LEFT JOIN external_links l ON a.id=l.anime_id AND l.provider IN ('bangumi','mal','anilist','filmarks')
    LEFT JOIN ratings r ON r.provider=l.provider AND r.external_key=l.external_key
    WHERE a.listed=1 ORDER BY a.id`);
  const result = new Map<string, RatingSummary>();
  const current = new Map<string, ProviderRating>();
  let id = '';
  function finish() {
    if (!id) return;
    result.set(id, summarizeRatings(ratingProviders.map(provider => current.get(provider) ?? {
      provider, maxScore: scales[provider], score: null, votes: null, fetchedAt: null, url: null, status: 'unlinked',
    })));
    current.clear();
  }
  for (const row of rows.iterate()) {
    if (id !== row.public_id) { finish(); id = String(row.public_id); }
    if (!row.provider) continue;
    const provider = row.provider as RatingProvider;
    const source = { provider, url: pages[provider] + row.external_key, maxScore: scales[provider],
      score: row.score, votes: row.votes, status: row.status ?? 'unavailable', fetchedAt: row.fetched_at };
    if (!validProviderRating(source)) throw new Error('SQLite 评分来源或分值异常。');
    current.set(provider, source);
  }
  finish();
  return result;
}
