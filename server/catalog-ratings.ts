import type { DatabaseSync } from 'node:sqlite';
import type { Anime, AnimeDetail } from '../shared/types.js';
import { archiveExpired, expireRatings, summarizeRatings, type CardRating, type RatingSummary } from '../shared/scores.js';
import type { MultiRatingService, BangumiRatingState } from './multi-ratings.js';
import { failedDetail, ratingTime, selectBangumiRating, type BangumiRatingSources, type RatingDetail } from './rating-policy.js';
import { SeasonRatingService } from './season-ratings.js';
import { readBangumiRatings } from './sqlite/ratings.js';
import type { Publication } from './sqlite/publication.js';
import type { ResourceValue } from './resources.js';
import { isHistorical, type Metadata } from './metadata.js';

type SavedRating = Pick<Metadata, 'rating'>;
type ArchivedRating = { date: string; rating?: Metadata['rating'] };
interface CatalogAccess {
  published(): Publication | null;
  cachedDetail(item: Anime): { data: SavedRating; fetchedAt: string } | null;
  detail(id: string, wait: boolean): Promise<AnimeDetail | null>;
}

function ratingState(detail?: RatingDetail, pending = false): BangumiRatingState {
  return {
    rating: detail?.rating ?? null, fetchedAt: detail?.detailFetchedAt ?? null,
    error: detail?.detailError ?? (pending && !detail ? '评分资料仍在读取。' : null),
    fetchFailed: detail?.detailFetchFailed, revalidating: pending,
  };
}

// A provider can finish while another request is waiting. Prefer the most recent
// observation for the same link, preserving a queue or cooldown error on a tie.
function mergeSources(known: RatingSummary, returned?: RatingSummary) {
  const sources = known.sources.map(source => {
    if (source.provider === 'bangumi') return source;
    const result = returned?.sources.find(value => value.provider === source.provider && value.url === source.url);
    if (!result) return source;
    const currentTime = Date.parse(source.fetchedAt ?? '') || 0, returnedTime = Date.parse(result.fetchedAt ?? '') || 0;
    if (currentTime !== returnedTime) return currentTime > returnedTime ? source : result;
    return result.error || !source.error ? result : source;
  });
  const hints = [known.retryAfterMs, returned?.retryAfterMs].filter((value): value is number => !!value);
  const retryAfterMs = sources.some(source => source.status === 'unavailable' || source.error) && hints.length ? Math.min(...hints) : undefined;
  return { sources, retryAfterMs };
}

// A detail can display a newer score without changing the age of its metadata.
// Keep that distinction for both seasonal jobs and individual requests.
export class CatalogRatings {
  readonly seasonRatings: SeasonRatingService;
  private readonly ratingDetails = new Map<string, RatingDetail>();
  private readonly viewRatings = new WeakMap<AnimeDetail, RatingDetail>();
  private readonly ratingMetadataPending = new Map<string, Promise<void>>();
  private readonly seasonVersions = new Map<string, number>();
  private readonly linkedTitles;

  constructor(private readonly db: DatabaseSync, private readonly ratingSources: MultiRatingService,
    private readonly now: () => Date, private readonly catalog: CatalogAccess) {
    // A provider ID can be shared across seasons. Resolve current links at completion,
    // including when the catalog changed while the request was in flight.
    this.linkedTitles = db.prepare(`SELECT a.season,p.public_id FROM external_links l
      JOIN anime a ON a.id=l.anime_id AND a.listed=1
      JOIN public_ids p ON p.anime_id=a.id AND p.main=1
      WHERE l.provider=? AND l.external_key=?`);
    this.seasonRatings = new SeasonRatingService(async id => this.localRating(id) ?? this.fetchRating(id, true), this.now, {
      initial: items => this.cachedSeasonRatings(items),
      summary: async (id, detail) => {
        const item = this.item(id); if (!item) return null;
        return this.ratingSources.get(item, ratingState(detail, detail?.revalidating === true), false, 0, true);
      },
      revision: () => this.ratingSources.revision,
    });
  }

  private item(id: string) { return this.catalog.published()?.byId.get(id); }

  cardRatingVersion(season: string) {
    return (this.seasonVersions.get(season) ?? 0) + this.ratingSources.globalObservationRevision;
  }

  private touchSeason(season: string) {
    this.seasonVersions.set(season, (this.seasonVersions.get(season) ?? 0) + 1);
  }

  externalObservation(provider: string, externalKey: string, maintenance: boolean) {
    for (const row of this.linkedTitles.iterate(provider, externalKey)) {
      this.touchSeason(String(row.season));
      // Interactive ranking jobs already track their own provider requests.
      if (maintenance) this.seasonRatings.invalidate(String(row.public_id));
    }
  }

  invalidateCatalog() {
    this.seasonVersions.clear();
    this.ratingDetails.clear();
    this.seasonRatings.invalidate();
  }

  async drain() {
    await Promise.allSettled([...this.ratingMetadataPending.values(), this.seasonRatings.drain(), this.ratingSources.drain()]);
  }

  // Search already has bulk SQLite reads. Reuse them instead of loading a detail per work.
  searchScores(items: Anime[], details: ReadonlyMap<number, BangumiRatingSources['detail']>,
      history: (item: Anime) => ArchivedRating | undefined, now: Date) {
    return this.ratingSources.searchScores(items, item => {
      const known = this.knownRating(item.id);
      if (known) return ratingState(known);
      const selected = this.selectRating(item, details.get(item.bangumiId ?? 0), history(item) ?? null, now);
      return { rating: selected?.rating ?? null, fetchedAt: null };
    });
  }

  // Provisional views may display a score. Only a real lookup has a request ID to cache under.
  applyToDetail(anime: Anime, detail: AnimeDetail, result: ResourceValue<SavedRating>, requestId?: string) {
    const selected = this.selectRating(anime, result.data && result.fetchedAt
      ? { rating: result.data.rating, at: ratingTime(result.fetchedAt) } : undefined);
    const observation = {
      ...this.ratingObservation(selected), detailError: result.error,
      detailFetchFailed: detail.detailFetchFailed, revalidating: detail.revalidating,
    };
    detail.rating = observation.rating ? { ...observation.rating } : null;
    if (requestId === undefined) return;
    this.viewRatings.set(detail, observation);
    const previous = this.knownRating(requestId);
    if (previous?.detailFetchedAt !== observation.detailFetchedAt || previous?.rating?.score !== observation.rating?.score ||
        previous?.rating?.total !== observation.rating?.total || previous?.detailError !== observation.detailError) this.touchSeason(anime.season);
    this.rememberRatingDetail(requestId, observation);
    if (result.data && !result.revalidating && !failedDetail(observation)) this.seasonRatings.invalidate(requestId, observation);
  }

  // Read the same local observations as the ranking. Never start a ranking
  // job or fetch metadata for titles the visitor has not scrolled to.
  catalogRatings(items: Anime[]) {
    const ratings: Record<string, CardRating> = {};
    let until = Infinity;
    for (const { item, id, summary } of this.cachedSeasonRatings(items)) {
      const badge = this.ratingSources.cardRating(item, summary);
      if (!badge) continue;
      ratings[id] = badge;
      if (badge.expiresAt) until = Math.min(until, badge.expiresAt);
    }
    return { ratings, until };
  }

  private cachedSeasonRatings(items: Anime[]) {
    const rows = [];
    // Collect each chunk before the next one can evict its provider keys
    // from the 256-entry cache. One title can have three external sources.
    for (let index = 0; index < items.length; index += 64) {
      const group = items.slice(index, index + 64);
      this.primeRatings(group);
      for (const item of group) {
        const detail = this.knownRating(item.id);
        const summary = this.ratingSources.peekKnown(item, ratingState(detail, !detail && !!item.bangumiId));
        rows.push({ id: item.id, item, detail, summary });
      }
    }
    return rows;
  }

  private primeRatings(items: Anime[]) {
    const cold: Anime[] = [];
    for (const item of items) {
      if (!item.bangumiId) continue;
      const cached = this.knownRating(item.id);
      if (!cached) cold.push(item);
      else {
        // Keep this batch's hits resident while inserting the misses.
        this.ratingDetails.delete(item.id);
        this.ratingDetails.set(item.id, cached);
      }
    }
    try {
      const saved = readBangumiRatings(this.db, cold.map(item => item.bangumiId!), this.now().getTime());
      for (const item of cold) {
        const row = saved.get(item.bangumiId!);
        const selected = this.selectRating(item, row?.detail, row?.archive ?? null);
        if (selected) this.rememberRatingDetail(item.id, this.ratingObservation(selected));
      }
      this.ratingSources.prime(items);
    } catch { /* The regular per-source reads still handle a failed batch. */ }
  }

  async cardRatings(ids: string[]) {
    this.primeRatings(ids.flatMap(id => this.item(id) ?? []));
    const rows = await Promise.all(ids.map(id => this.ratings(id)));
    return rows.flatMap((row, index) => row ? [{ id: ids[index]!, ...row }] : []);
  }

  async ratings(id: string, wait = false): Promise<RatingSummary | null> {
    const item = this.item(id); if (!item) return null;
    // Leave shared work running. Holding an HTTP connection cannot move a rate-limited job forward.
    const confirm = wait && this.ratingSources.confirmationDelay(item) <= 1000;
    const deadline = Date.now() + 15_000, metadata = this.ratingMetadata(id);
    let querying = true;
    let returned: RatingSummary | undefined;
    const snapshot = () => {
      const pending = this.ratingMetadataPending.has(id);
      const known = this.ratingSources.peekKnown(item, ratingState(this.knownRating(id), pending));
      const { sources, retryAfterMs } = mergeSources(known, returned);
      const revalidating = known.revalidating === true || pending || querying;
      // A pending Bangumi observation may yield the first score long before
      // the last rate-limited site starts. Don't postpone that confirmation.
      const delay = revalidating && !(pending && !known.count) ? this.ratingSources.confirmationDelay(item) : 0;
      // A saved answer may cross the expiry boundary while another site is still responding.
      return expireRatings({ ...summarizeRatings(sources, item.season), revalidating, ...(retryAfterMs ? { retryAfterMs } : {}),
        ...(delay > 0 ? { confirmAfterMs: Math.min(30_000, Math.ceil(delay) + 200) } : {}) }, this.now().getTime());
    };
    const bangumi = ratingState(this.knownRating(id), this.ratingMetadataPending.has(id));
    const scores = this.ratingSources.get(item, bangumi, confirm, Math.max(0, deadline - Date.now()))
      .then(value => { returned = value; })
      .finally(() => { querying = false; });
    const ready = confirm ? Promise.all([metadata, scores]).then(snapshot) : scores.then(snapshot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([ready, new Promise<RatingSummary>(resolve => { timer = setTimeout(() => resolve(snapshot()), Math.max(0, deadline - Date.now())); })]);
    } finally { clearTimeout(timer); }
  }

  private rememberRatingDetail(id: string, detail: RatingDetail) {
    const old = this.knownRating(id);
    const value: RatingDetail = !detail.rating && failedDetail(detail) && old?.rating
      ? { ...old, rating: { ...old.rating }, detailError: detail.detailError, detailFetchFailed: true, revalidating: detail.revalidating }
      : { rating: detail.rating ? { ...detail.rating } : null, detailFetchedAt: detail.detailFetchedAt, detailError: detail.detailError, detailFetchFailed: detail.detailFetchFailed, revalidating: detail.revalidating };
    this.ratingDetails.delete(id);
    this.ratingDetails.set(id, value);
    while (this.ratingDetails.size > 256) this.ratingDetails.delete(this.ratingDetails.keys().next().value!);
  }

  private knownRating(id: string) {
    const known = this.ratingDetails.get(id);
    if (known?.rating && archiveExpired(known.rating, this.now().getTime())) {
      this.ratingDetails.delete(id);
      return;
    }
    return known;
  }

  private selectRating(item: Anime, detail?: BangumiRatingSources['detail'],
      row: ArchivedRating | null | undefined = this.catalog.published()?.history(item), now = this.now()) {
    const publication = this.catalog.published();
    return selectBangumiRating(now.getTime(), {
      detail, preview: publication?.previews.get(item.id),
      archive: row?.rating && publication ? {
        at: publication.archiveAt, rating: row.rating,
        historical: isHistorical(item, row.date, publication.publishedAt, publication.snapshot, now),
      } : undefined,
    });
  }

  private ratingObservation(selected: ReturnType<typeof selectBangumiRating>): RatingDetail {
    const rating = selected?.feed === 'archive' && selected.rating
      ? { ...selected.rating, archiveUntil: selected.until } : selected?.rating ?? null;
    return { rating, detailFetchedAt: selected ? new Date(selected.at).toISOString() : null, detailError: null };
  }

  private async fetchRating(id: string, wait = false) {
    const detail = await this.catalog.detail(id, wait);
    return detail && (this.viewRatings.get(detail) ?? detail);
  }
  // Don't fetch full details for a fresh preview or historical score. A saved
  // detail can supersede either observation, including with an explicit null.
  private localRating(id: string) {
    const item = this.item(id);
    if (!item?.bangumiId) return;
    const other = this.selectRating(item);
    if (!other || other.until <= this.now().getTime()) return;
    const cached = this.catalog.cachedDetail(item);
    const selected = this.selectRating(item, cached ? { at: ratingTime(cached.fetchedAt), rating: cached.data.rating } : undefined);
    if (selected && selected.until > this.now().getTime()) return this.ratingObservation(selected);
  }

  private ratingMetadata(id: string): Promise<void> {
    const pending = this.ratingMetadataPending.get(id);
    if (pending) return pending;
    const known = this.knownRating(id);
    if (!this.item(id)?.bangumiId) return Promise.resolve();
    if (known && !failedDetail(known) && !known.revalidating && known.detailFetchedAt &&
        (known.rating?.archiveUntil || this.now().getTime() - Date.parse(known.detailFetchedAt) < 86_400_000)) {
      return Promise.resolve();
    }
    const task = (async () => {
      const local = this.localRating(id);
      if (local) { this.rememberRatingDetail(id, local); return; }
      let detail = await this.fetchRating(id);
      if (detail) this.rememberRatingDetail(id, detail);
      if (detail?.revalidating) {
        detail = await this.fetchRating(id, true);
        if (detail) this.rememberRatingDetail(id, detail);
      }
    })().catch(() => {
      this.rememberRatingDetail(id, { rating: null, detailFetchedAt: null, detailError: '评分资料暂不可用，可稍后重试。', detailFetchFailed: true, revalidating: false });
    }).finally(() => { this.ratingMetadataPending.delete(id); });
    this.ratingMetadataPending.set(id, task);
    return task;
  }
}
