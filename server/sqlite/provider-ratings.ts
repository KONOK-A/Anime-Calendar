import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { filmarksKey, parseFilmarksUrl } from '../../shared/filmarks.js';
import type { Anime } from '../../shared/types.js';
import { validProviderRating, type ProviderRating, type RatingProvider } from '../../shared/scores.js';

// Import and online refresh use the same ordering. Timestamps are canonical UTC strings.
export function ratingWriter(db: DatabaseSync) {
  return db.prepare(`INSERT INTO ratings(provider,external_key,score,votes,status,fetched_at,feed) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(provider,external_key) DO UPDATE SET score=excluded.score,votes=excluded.votes,status=excluded.status,
      fetched_at=excluded.fetched_at,feed=excluded.feed WHERE excluded.fetched_at>ratings.fetched_at
      OR (excluded.fetched_at=ratings.fetched_at AND (
        (excluded.provider='bangumi' AND excluded.feed<>ratings.feed) OR
        (excluded.feed='mal-api' AND ratings.feed='mal-page') OR
        (excluded.feed='filmarks' AND ratings.feed='filmarks-legacy')))`);
}

export interface ExternalRatingKey {
  provider: Exclude<RatingProvider, 'bangumi'>;
  externalKey: string;
  link: string;
  maxScore: ProviderRating['maxScore'];
}

type LinkedItem = Pick<Anime, 'bangumiId' | 'externalIds' | 'filmarksUrl'>;
export interface RatingRow { idx: number; external_key: string; score: number | null; votes: number | null; fetched_at: string; feed: string }

// Older AniList requests did not include meanScore. Only negative entries with votes need an early retry.
export function needsAniListMean(row: Pick<RatingRow, 'feed' | 'votes' | 'score'>) {
  return row.feed === 'anilist' && row.score === null && (row.votes ?? 0) > 0;
}

function externalKey(item: LinkedItem, provider: RatingProvider) {
  if (provider === 'bangumi') return item.bangumiId?.toString();
  if (provider === 'filmarks') {
    const link = parseFilmarksUrl(item.filmarksUrl);
    return link && filmarksKey(link);
  }
  return item.externalIds?.[provider === 'mal' ? 'mal' : 'aniList']?.toString();
}

export class ProviderRatings {
  private readonly lookup;
  private readonly batch;
  private readonly scores;
  private readonly save;

  constructor(private readonly db: DatabaseSync) {
    this.lookup = db.prepare('SELECT score,votes,status,fetched_at,feed FROM ratings WHERE provider=? AND external_key=?');
    // Drive indexed lookups from the requested keys, never scan the catalog.
    this.batch = db.prepare(`SELECT k.key AS idx,r.score,r.votes,r.status,r.fetched_at,r.feed
      FROM json_each(?) k CROSS JOIN ratings r
      WHERE r.provider=json_extract(k.value,'$[0]') AND r.external_key=json_extract(k.value,'$[1]')`);
    this.scores = db.prepare(`SELECT k.key AS idx,r.external_key,r.score,r.votes,r.fetched_at,r.feed FROM json_each(?) k
      CROSS JOIN ratings r WHERE r.provider=? AND r.external_key=k.value`);
    this.save = ratingWriter(db);
  }

  cooldown(provider: ExternalRatingKey['provider']) {
    const row = this.db.prepare("SELECT context_json FROM sync_state WHERE source=? AND scope='cooldown'").get(provider);
    const until = Number(row?.context_json);
    return Number.isSafeInteger(until) && until > 0 ? until : 0;
  }

  saveCooldown(provider: ExternalRatingKey['provider'], now: number, until: number, status: number) {
    if (!until) {
      this.db.prepare("DELETE FROM sync_state WHERE source=? AND scope='cooldown'").run(provider);
      return;
    }
    this.db.prepare(`INSERT OR REPLACE INTO sync_state(source,scope,checked_at,accepted_count,last_error,context_json)
      VALUES(?,'cooldown',?,0,?,?)`).run(provider, new Date(now).toISOString(), 'HTTP ' + status, String(until));
  }

  read(key: ExternalRatingKey) {
    return this.decode(key, this.lookup.get(key.provider, key.externalKey));
  }

  // Published item keys drive indexed reads. NULL scores represent verified unrated works.
  observations(provider: RatingProvider, items: readonly LinkedItem[]) {
    const keys = items.map(item => externalKey(item, provider));
    return this.scores.iterate(JSON.stringify(keys), provider) as Iterable<RatingRow>;
  }

  readMany(keys: ExternalRatingKey[]) {
    const rows = this.batch.all(JSON.stringify(keys.map(key => [key.provider, key.externalKey])));
    const found = new Map(rows.map(row => [Number(row.idx), row]));
    return keys.map((key, index) => this.decode(key, found.get(index)));
  }

  private decode({ provider, link, maxScore }: ExternalRatingKey, row?: Record<string, SQLOutputValue>) {
    if (!row) return null;
    const source = { provider, maxScore, url: link, score: row.score, votes: row.votes, fetchedAt: row.fetched_at, status: row.status };
    if (!validProviderRating(source)) return null;
    return { source, needsRefresh: provider === 'anilist'
      ? needsAniListMean({ feed: String(row.feed), ...source }) : provider === 'filmarks' && row.feed === 'filmarks-legacy',
      synced: provider === 'filmarks' && row.feed === 'filmarks-sync' };
  }

  write(spec: ExternalRatingKey & { url: string }, source: ProviderRating) {
    const { provider, externalKey } = spec;
    const feed = provider === 'mal' ? (spec.url === spec.link ? 'mal-page' : 'mal-api')
      : provider === 'anilist' ? 'anilist-v2' : provider;
    const result = this.save.run(provider, externalKey, source.score, source.votes, source.status, source.fetchedAt, feed);
    if (!result.changes) return this.read(spec)?.source ?? source;
    return source;
  }
}
