import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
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

export class ProviderRatings {
  private readonly lookup;
  private readonly batch;
  private readonly save;

  constructor(private readonly db: DatabaseSync) {
    this.lookup = db.prepare('SELECT score,votes,status,fetched_at,feed FROM ratings WHERE provider=? AND external_key=?');
    // Drive indexed lookups from the requested keys, never scan the catalog.
    this.batch = db.prepare(`SELECT k.key AS idx,r.score,r.votes,r.status,r.fetched_at,r.feed
      FROM json_each(?) k CROSS JOIN ratings r
      WHERE r.provider=json_extract(k.value,'$[0]') AND r.external_key=json_extract(k.value,'$[1]')`);
    this.save = ratingWriter(db);
  }

  filmarksCooldown() {
    const row = this.db.prepare("SELECT context_json FROM sync_state WHERE source='filmarks' AND scope='cooldown'").get();
    const until = Number(row?.context_json);
    return Number.isSafeInteger(until) && until > 0 ? until : 0;
  }

  saveFilmarksCooldown(now: number, until: number) {
    if (!until) {
      this.db.prepare("DELETE FROM sync_state WHERE source='filmarks' AND scope='cooldown'").run();
      return;
    }
    this.db.prepare(`INSERT OR REPLACE INTO sync_state(source,scope,checked_at,accepted_count,last_error,context_json)
      VALUES('filmarks','cooldown',?,0,'HTTP 403',?)`).run(new Date(now).toISOString(), String(until));
  }

  read(key: ExternalRatingKey) {
    return this.decode(key, this.lookup.get(key.provider, key.externalKey));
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
    return { source, needsRefresh: provider === 'filmarks' && row.feed === 'filmarks-legacy',
      synced: provider === 'filmarks' && row.feed === 'filmarks-sync' };
  }

  write(spec: ExternalRatingKey & { url: string }, source: ProviderRating) {
    const { provider, externalKey } = spec;
    const feed = provider === 'mal' ? (spec.url === spec.link ? 'mal-page' : 'mal-api') : provider;
    const result = this.save.run(provider, externalKey, source.score, source.votes, source.status, source.fetchedAt, feed);
    if (!result.changes) return this.read(spec)?.source ?? source;
    return source;
  }
}
