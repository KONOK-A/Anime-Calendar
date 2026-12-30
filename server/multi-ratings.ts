import type { SearchRatingInfo } from '../shared/discovery.js';
import type { DatabaseSync } from 'node:sqlite';
import { filmarksKey, filmarksRefreshDays, filmarksUrl, filmarksValidDays, parseFilmarksUrl } from '../shared/filmarks.js';
import { ProviderRatings, type ExternalRatingKey } from './sqlite/provider-ratings.js';
import type { Anime, AnimeRating } from '../shared/types.js';
import { archiveExpired, aggregateRatings, type ScoreInput, expireRatings, filmarksMaxAge, singleRatingProvider, summarizeRatings, validProviderRating, type CardRating, type ProviderRating, type RatingSummary } from '../shared/scores.js';
import { planRatingUpdates, ratingRefreshAt, type ManagedProvider } from './rating-maintenance.js';
import { UpstreamClient, UpstreamError } from './upstream.js';
import { parseAniListRating, parseFilmarksRating, parseMalRating, parseMalPageRating, type ParsedRating } from './rating-providers.js';

export type RatingItem = Pick<Anime, 'id' | 'bangumiId' | 'externalIds' | 'filmarksUrl'> &
  Partial<Pick<Anime, 'begin' | 'type' | 'season' | 'rule' | 'broadcastRule'>>;
export interface BangumiRatingState { rating: AnimeRating | null; fetchedAt: string | null; error?: string | null; fetchFailed?: boolean; revalidating?: boolean }
export interface MultiRatingOptions {
  onObservation?: (provider: ExternalRatingKey['provider'], externalKey: string, maintenance: boolean) => void;
  db: DatabaseSync; upstream: UpstreamClient; now: () => Date; malClientId?: string; aniListEnabled?: boolean; isActive?: (id: string) => boolean;
}
interface Spec extends ExternalRatingKey { item: RatingItem; url: string; headers?: Record<string, string>; method?: 'POST'; body?: string; parse: (raw: string) => ParsedRating }
interface State { source: ProviderRating; retryUntil: number; needsRefresh?: boolean; synced?: boolean }
type RatingRequest = 'visible' | 'season' | 'cache';
type QueueMode = 'visible' | 'season' | 'maintenance';
interface Queued { spec: Spec; key: string; cached: ProviderRating | null; mode: QueueMode; resolve: (value: ProviderRating) => void; reject: (error: Error) => void }
interface SourceResult { source: ProviderRating; revalidating: boolean; retryAfterMs?: number }
const HOUR = 3_600_000, DAY = 24 * HOUR;
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const intervals = { mal: 1100, filmarks: 1500, anilist: 2100 };
const providers = ['mal', 'filmarks', 'anilist'] as const;
const MAX_PENDING = 96, SEASON_PENDING = 24;
const keyFor = (spec: Spec) => spec.provider + ':' + spec.externalKey;
export const malApiUrl = (id: number) => `https://api.myanimelist.net/v2/anime/${id}?fields=mean,num_scoring_users`;
export const aniListBody = (id: number) => JSON.stringify({ query: `{Media(id:${id},type:ANIME){id type averageScore meanScore stats{scoreDistribution{score amount}}}}` });

/** Ratings own only their bounded background queue; HTTP retries/concurrency remain with UpstreamClient. */
export class MultiRatingService {
  private readonly states = new Map<string, State>();
  private readonly pending = new Map<string, Promise<ProviderRating>>();
  private readonly missing = new Map<string, number>();
  private readonly queue: Queued[] = [];
  private readonly starts = new Map<Spec['provider'], number>();
  private readonly providerFailures = new Map<Spec['provider'], number>();
  private readonly strikes = new Map<Spec['provider'], { since: number; keys: Set<string>; denied: boolean }>();
  private plan?: Awaited<ReturnType<typeof planRatingUpdates>>;
  private maintenance?: Promise<void>;
  private nextProvider: ManagedProvider = 'mal';
  private filmarksBlockedUntil = 0;
  private readonly active = new Set<Spec['provider']>();
  private closed = false;
  private version = 0;
  private globalRevision = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private readonly sqlite: ProviderRatings;
  private readonly dataVersion;
  private externalVersion;
  constructor(private readonly options: MultiRatingOptions) {
    this.sqlite = new ProviderRatings(options.db);
    this.dataVersion = options.db.prepare('PRAGMA data_version');
    this.externalVersion = this.dataVersion.get()!.data_version;
    for (const provider of providers) {
      try {
        const until = this.sqlite.cooldown(provider);
        if (provider === 'filmarks') this.filmarksBlockedUntil = until;
        if (until) this.providerFailures.set(provider, until);
      } catch { console.warn('评分冷却记录读取失败。'); }
    }
  }

  async maintain(catalog: () => readonly RatingItem[] | undefined) {
    if (this.maintenance || this.closed) return;
    this.maintenance = this.refreshOne(catalog).finally(() => { this.maintenance = undefined; });
    return this.maintenance;
  }

  private async refreshOne(catalog: () => readonly RatingItem[] | undefined) {
    const items = catalog();
    const busy = () => {
      const { active, queued } = this.options.upstream.stats();
      return this.pending.size || active || queued;
    };
    if (!items?.length || busy()) return;
    const now = this.options.now().getTime();
    if (this.plan?.items !== items || this.plan.until <= now) {
      this.plan = await planRatingUpdates(this.sqlite, items, now, this.options.isActive ?? (() => false),
        this.options.aniListEnabled !== false, () => this.closed || catalog() !== items);
      if (!this.plan || this.closed || catalog() !== items || busy()) return;
    }
    for (const provider of [this.nextProvider, this.nextProvider === 'mal' ? 'anilist' : 'mal'] as const) {
      if (this.cooling(provider) || (this.starts.get(provider) ?? 0) + intervals[provider] > Date.now()) continue;
      const item = this.plan[provider].pop();
      if (!item) continue;
      const spec = this.describe(item, provider);
      if (!('parse' in spec)) continue;
      // A visitor may have filled this key since the scan.
      const key = keyFor(spec), cached = this.cached(key, spec);
      if (this.isFresh(key, spec, cached) || (this.states.get(key)?.retryUntil ?? 0) > now) continue;
      this.nextProvider = provider === 'mal' ? 'anilist' : 'mal';
      const source = await this.enqueue(key, spec, cached, 'maintenance');
      if (source.error && this.cooling(provider)) this.plan[provider].unshift(item);
      return;
    }
  }

  // SQLite changes data_version only for commits from another connection.
  checkImports() {
    const current = this.dataVersion.get()!.data_version;
    if (current === this.externalVersion) return false;
    this.externalVersion = current;
    for (const cache of [this.states, this.missing]) {
      for (const key of cache.keys()) if (key.startsWith('filmarks:')) cache.delete(key);
    }
    this.globalRevision++;
    this.version++;
    return true;
  }

  /** Search is a read-only consumer. Don't fill the interactive LRU with every title. */
  searchScores(items: Anime[], bangumi: (item: Anime) => BangumiRatingState) {
    const scores = new Map<string, number | null>();
    const ratingInfo = new Map<string, SearchRatingInfo>();
    const now = this.options.now().getTime();
    const rows = items.map((item): ScoreInput[] => {
      const { rating } = bangumi(item);
      return rating && !archiveExpired(rating, now)
        ? [{ provider: 'bangumi', score: rating.score, votes: rating.total }] : [];
    });
    // Match the card order even on rounding boundaries. Use published keys directly:
    // searching a handful of titles must not scan every rating or construct HTTP requests.
    for (const provider of providers) {
      if (provider === 'anilist' && this.options.aniListEnabled === false) continue;
      for (const row of this.sqlite.observations(provider, items)) {
        if (row.score === null) continue;
        const index = row.idx, item = items[index];
        const known = this.states.get(provider + ':' + row.external_key)?.source;
        if (known && known.status !== 'ready') continue;
        const at = known?.fetchedAt ?? row.fetched_at;
        if (!Number.isFinite(Date.parse(at))) continue;
        if (provider === 'filmarks' && now - Date.parse(at) >= filmarksMaxAge({ validDays: this.filmDays(item, at) })) continue;
        rows[index].push({ provider, score: known?.score ?? row.score, votes: known ? known.votes : row.votes });
      }
    }
    rows.forEach((sources, index) => {
      const { id, season } = items[index];
      const result = aggregateRatings(sources, season);
      scores.set(id, result.score);
      if (result.insufficient) ratingInfo.set(id, { insufficient: true });
      if (result.count === 1) {
        const single = sources.find(row => row.votes)!;
        ratingInfo.set(id, { provider: single.provider, singleSourceVotes: single.votes! });
      }
    });
    return { scores, ratingInfo };
  }

  /** Populate cold keys only. Reads never schedule remote work or reset an in-flight retry. */
  prime(items: readonly RatingItem[]) {
    const cold = new Map<string, Spec>(), now = this.options.now().getTime();
    for (const item of items) for (const provider of providers) {
      const spec = this.describe(item, provider);
      if (!('parse' in spec)) continue;
      const key = keyFor(spec);
      const known = this.states.get(key);
      if (known) this.remember(key, known);
      else if (!this.pending.has(key) && (this.missing.get(key) ?? 0) <= now) cold.set(key, spec);
    }
    if (!cold.size) return;
    const rows = this.sqlite.readMany([...cold.values()]);
    let index = 0;
    for (const key of cold.keys()) {
      const row = rows[index++];
      if (row) this.remember(key, { ...row, retryUntil: 0 });
      else this.rememberMissing(key);
    }
  }
  private rememberMissing(key: string) {
    this.missing.set(key, this.options.now().getTime() + 60_000);
    while (this.missing.size > 256) this.missing.delete(this.missing.keys().next().value!);
  }

  get revision(): number { return this.version; }
  // Imports and provider-wide cooldowns can change badges in any season.
  get globalObservationRevision(): number { return this.globalRevision; }

  cardRating(item: RatingItem, summary: RatingSummary): CardRating | undefined {
    let refreshAt = Infinity, expiresAt = Infinity;
    for (const source of summary.sources) {
      if (source.status === 'unlinked' || source.status === 'disabled') continue;
      const at = source.fetchedAt ? Date.parse(source.fetchedAt) : 0;
      let due = at && !source.error ? at + DAY : 0;
      if (source.provider === 'bangumi') {
        if (source.archiveUntil && source.status === 'ready') {
          due = source.archiveUntil;
          expiresAt = Math.min(expiresAt, due);
        }
      } else {
        if (source.provider !== 'filmarks' && at && !source.error) due = this.refreshAt(item, at);
        if (source.provider === 'filmarks' && at && source.status === 'ready') {
          expiresAt = Math.min(expiresAt, at + filmarksMaxAge(source));
          if (!source.error) due = at + filmarksRefreshDays[source.validDays ?? 7] * DAY;
        }
        const spec = this.describe(item, source.provider);
        const state = 'parse' in spec ? this.states.get(keyFor(spec)) : undefined;
        // An unavailable provider must not suppress a different site's refresh.
        if (state?.synced && at) due = at + filmarksMaxAge(source);
        due = Math.max(state?.needsRefresh ? 0 : due, state?.retryUntil ?? 0, this.providerFailures.get(source.provider) ?? 0);
      }
      refreshAt = Math.min(refreshAt, due);
    }
    if (!Number.isFinite(refreshAt) || !refreshAt && !summary.count && !summary.insufficient) return;
    const provider = singleRatingProvider(summary);
    return { score: summary.score, insufficient: summary.insufficient, refreshAt, ...(provider && { provider }), ...(Number.isFinite(expiresAt) && { expiresAt }) };
  }
  /** Earliest time all queued sources of this title can have started, ignoring network latency. */
  confirmationDelay(item: RatingItem): number {
    if (!this.queue.length) return 0;
    const now = Date.now();
    let delay = 0;
    for (const provider of providers) {
      if (this.cooling(provider)) continue;
      const spec = this.describe(item, provider);
      if (!('parse' in spec)) continue;
      const step = intervals[provider];
      const last = this.starts.get(provider) ?? (this.active.has(provider) ? now : -Infinity);
      let start = Math.max(now, last + step);
      for (const entry of this.queue) {
        if (entry.spec.provider !== provider) continue;
        if (entry.spec.link === spec.link) { delay = Math.max(delay, start - now); break; }
        start += step;
      }
    }
    return delay;
  }
  async get(item: RatingItem, bangumi: BangumiRatingState, wait = false, budgetMs = 15_000, background = false): Promise<RatingSummary> {
    const deadline = Date.now() + (Number.isFinite(budgetMs) ? Math.max(0, Math.min(15_000, budgetMs)) : 15_000);
    const summary = await this.summary(item, bangumi, wait, background ? 'season' : 'visible', deadline);
    return expireRatings(summary, this.options.now().getTime());
  }
  async peek(item: RatingItem, bangumi: BangumiRatingState) {
    return expireRatings(await this.summary(item, bangumi, false, 'cache', 0), this.options.now().getTime());
  }
  peekKnown(item: RatingItem, bangumi: BangumiRatingState): RatingSummary {
    const sources = providers.map(provider => {
      const spec = this.describe(item, provider);
      if (!('parse' in spec)) return { source: spec, revalidating: false };
      const key = keyFor(spec);
      const source: ProviderRating = this.states.get(key)?.source ?? { provider, score: null, maxScore: spec.maxScore, votes: null, url: spec.link, fetchedAt: null, status: 'unavailable' };
      const revalidating = this.pending.has(key);
      return { source, revalidating, retryAfterMs: this.retryAfter(key, spec, source, revalidating) };
    });
    return expireRatings(this.combine(item, bangumi, sources), this.options.now().getTime());
  }
  private async summary(item: RatingItem, bangumi: BangumiRatingState, wait: boolean, mode: RatingRequest, deadline: number): Promise<RatingSummary> {
    const sources = await Promise.all(providers.map(provider => this.source(item, provider, wait, mode, deadline)));
    return this.combine(item, bangumi, sources);
  }
  private combine(item: RatingItem, bangumi: BangumiRatingState, sources: SourceResult[]): RatingSummary {
    const { rating, fetchedAt, error } = bangumi;
    const url = validId(item.bangumiId) ? `https://bgm.tv/subject/${item.bangumiId}` : null;
    const original: ProviderRating = {
      provider: 'bangumi', score: rating?.score ?? null, maxScore: 10, votes: rating?.total ?? null, url, fetchedAt,
      status: rating ? 'ready' : !url ? 'unlinked' : (bangumi.fetchFailed ?? !!error) ? 'unavailable' : 'unrated',
      ...(rating?.archiveUntil && { archiveUntil: rating.archiveUntil }), ...(error && { error }),
    };
    const checked: ProviderRating = validProviderRating(original) ? original : { provider: 'bangumi', score: null, maxScore: 10, votes: null, url: null, fetchedAt: null, status: 'unavailable', error: 'Bangumi 评分数据无效。' };
    const ratings = sources.map(({ source }) => {
      if (source.provider !== 'filmarks' || !source.fetchedAt) return source;
      const validDays = this.filmDays(item, source.fetchedAt);
      return validDays === 7 ? source : { ...source, validDays };
    });
    const summary = summarizeRatings([checked, ...ratings], item.season, !!bangumi.revalidating || sources.some(value => value.revalidating));
    const retries = sources.flatMap(value => value.retryAfterMs === undefined ? [] : [value.retryAfterMs]);
    return retries.length ? { ...summary, retryAfterMs: Math.min(...retries) } : summary;
  }
  private refreshAt(item: RatingItem, at: number) {
    return ratingRefreshAt(item, !!this.options.isActive?.(item.id), at);
  }
  private filmDays(item: RatingItem, fetchedAt: string) {
    return filmarksValidDays(Date.parse(fetchedAt), !!this.options.isActive?.(item.id), item.begin, item.rule?.end, item.broadcastRule?.end);
  }
  private describe(item: RatingItem, provider: Spec['provider']): Spec | ProviderRating {
    const empty = (status: ProviderRating['status'], maxScore: ProviderRating['maxScore'], error?: string): ProviderRating => ({ provider, score: null, maxScore, votes: null, url: null, fetchedAt: null, status, ...(error ? { error } : {}) });
    if (provider === 'mal') {
      const id = item.externalIds?.mal;
      if (!validId(id)) return empty('unlinked', 10);
      const official = !!this.options.malClientId?.trim();
      return { provider, item, externalKey: String(id), maxScore: 10, url: official ? malApiUrl(id) : `https://myanimelist.net/anime/${id}`, link: `https://myanimelist.net/anime/${id}`, headers: official ? { 'X-MAL-CLIENT-ID': this.options.malClientId!.trim() } : { accept: 'text/html' }, parse: text => official ? parseMalRating(JSON.parse(text), id, 'official') : parseMalPageRating(text, id) };
    }
    if (provider === 'anilist') {
      const id = item.externalIds?.aniList;
      if (this.options.aniListEnabled === false) return { ...empty('disabled', 100, 'AniList 评分来源已在当前配置中关闭。'), url: validId(id) ? `https://anilist.co/anime/${id}` : null };
      if (!validId(id)) return empty('unlinked', 100);
      return { provider, item, externalKey: String(id), maxScore: 100, url: 'https://graphql.anilist.co/', method: 'POST', body: aniListBody(id), headers: { 'content-type': 'application/json' }, link: `https://anilist.co/anime/${id}`, parse: text => parseAniListRating(JSON.parse(text), id) };
    }
    const link = parseFilmarksUrl(item.filmarksUrl);
    if (!link) return empty('unlinked', 5);
    const externalKey = filmarksKey(link), url = filmarksUrl(link);
    return { provider, item, externalKey, maxScore: 5, url, link: url, headers: { accept: 'text/html' }, parse: text => parseFilmarksRating(text, link) };
  }
  private remember(key: string, state: State) {
    const previous = this.states.get(key);
    if (previous !== state && (!previous || JSON.stringify(previous.source) !== JSON.stringify(state.source))) this.version++;
    this.missing.delete(key);
    this.states.delete(key); this.states.set(key, state);
    while (this.states.size > 256) { this.states.delete(this.states.keys().next().value!); this.version++; }
  }
  private cooling(provider: Spec['provider']): boolean { return (this.providerFailures.get(provider) ?? 0) > this.options.now().getTime(); }
  private setFilmarksCooldown(until: number) {
    this.filmarksBlockedUntil = until;
    this.persistCooldown('filmarks', until, 403);
  }
  private persistCooldown(provider: Spec['provider'], until: number, status: number) {
    try { this.sqlite.saveCooldown(provider, this.options.now().getTime(), until, status); }
    catch { console.warn('评分冷却记录未保存，当前进程仍使用内存中的状态。'); }
  }
  private recordFailure(spec: Spec, key: string, error: unknown, received: boolean, retryMs: number, maintenance: boolean) {
    const { provider } = spec, now = this.options.now().getTime();
    const failure = received ? 'parse' : error instanceof UpstreamError ? error.failure : 'network';
    if (failure === 'queue' || failure === 'closed' || failure === 404 || failure === 410) return;
    if (failure === 'parse') this.options.upstream.ratingIssue(spec.url, 'rating_parse_error');
    // A single bad mapping or response must not block unrelated titles. Only
    // repeated failures across distinct resources indicate a provider problem.
    const denied = provider === 'filmarks' && failure === 403;
    if (denied && this.filmarksBlockedUntil) {
      // The first normal request after a block was rejected again. Release the rest of the queue.
      retryMs = Math.max(retryMs, DAY);
    } else if (failure === 'parse' || failure === 'oversize' || typeof failure === 'number' && failure < 500 && failure !== 429
      || maintenance && (failure === 'timeout' || failure === 'network')) {
      let streak = this.strikes.get(provider);
      if (!streak || streak.denied !== denied || now - streak.since >= 60_000) {
        streak = { since: now, keys: new Set(), denied };
        this.strikes.set(provider, streak);
      }
      streak.keys.add(key);
      if (streak.keys.size < 3) return;
      if (denied) retryMs = Math.max(retryMs, 6 * HOUR);
    }
    if (denied) this.setFilmarksCooldown(now + retryMs);
    if (provider !== 'filmarks' && (failure === 429 || failure === 403 || failure === 503)) {
      this.persistCooldown(provider, now + retryMs, failure);
    }
    this.strikes.delete(provider);
    this.providerFailures.set(provider, now + retryMs);
    this.globalRevision++;
    // Release waiters immediately, even when another provider is next in line.
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const entry = this.queue[i];
      if (entry.spec.provider !== provider) continue;
      this.queue.splice(i, 1);
      entry.resolve(this.unavailable(entry.spec, entry.cached));
    }
    this.options.upstream.ratingIssue(spec.url, 'rating_cooldown', retryMs);
  }
  private retryAfter(key: string, spec: Spec, source: ProviderRating, revalidating: boolean): number | undefined {
    if (this.closed || revalidating || source.status === 'unrated' && !source.error) return;
    const now = this.options.now().getTime();
    if (this.isFresh(key, spec, source) && !source.error) return;
    const until = Math.max(this.states.get(key)?.retryUntil ?? 0, this.providerFailures.get(spec.provider) ?? 0);
    const remaining = Math.ceil(until - now);
    if (Number.isSafeInteger(remaining) && remaining > 0) return remaining;
    // A full rating queue did not create a task for this resource. Keep that
    // distinct from revalidating, while allowing a bounded caller to try later.
    if (source.status === 'unavailable' && this.pending.size >= MAX_PENDING) return 1000;
  }
  private unavailable(spec: Spec, cached: ProviderRating | null): ProviderRating {
    return { ...(cached ?? { provider: spec.provider, score: null, maxScore: spec.maxScore, votes: null, url: spec.link, fetchedAt: null, status: 'unavailable' }), error: '评分更新失败，可稍后重试。' };
  }
  private cached(key: string, spec: Spec): ProviderRating | null {
    const known = this.states.get(key);
    if (known) { this.remember(key, known); return known.source; }
    if (this.pending.has(key) || (this.missing.get(key) ?? 0) > this.options.now().getTime()) return null;
    this.missing.delete(key);
    let result;
    try { result = this.sqlite.read(spec); }
    catch { result = { source: { ...this.unavailable(spec, null), error: '本地评分读取失败。' }, needsRefresh: true }; }
    if (!result) { this.rememberMissing(key); return null; }
    this.remember(key, { ...result, retryUntil: 0 });
    return result.source;
  }
  private isFresh(key: string, spec: Spec, source: ProviderRating | null) {
    const state = this.states.get(key);
    if (state?.needsRefresh || !source?.fetchedAt) return false;
    if (spec.provider !== 'filmarks') return this.options.now().getTime() < this.refreshAt(spec.item, Date.parse(source.fetchedAt));
    let ttl = DAY;
    if (source.status === 'ready') {
      const days = this.filmDays(spec.item, source.fetchedAt);
      // Windows refreshes imported scores. Avoid racing it with direct page requests.
      ttl = (state?.synced ? days : filmarksRefreshDays[days]) * DAY;
    }
    return this.options.now().getTime() - Date.parse(source.fetchedAt) < ttl;
  }
  private async source(item: RatingItem, provider: Spec['provider'], wait: boolean, mode: RatingRequest, deadline: number): Promise<SourceResult> {
    const described = this.describe(item, provider);
    if (!('parse' in described)) return { source: described, revalidating: false };
    const spec = described, key = keyFor(spec);
    const cached = this.cached(key, spec);
    const fallback: ProviderRating = cached ?? { provider, score: null, maxScore: spec.maxScore, votes: null, url: spec.link, fetchedAt: null, status: 'unavailable' };
    let task = this.pending.get(key);
    if (task && mode === 'visible') {
      // A visible card can take over a season job. Keep FIFO within each priority.
      const index = this.queue.findIndex(entry => entry.key === key && entry.mode !== 'visible');
      if (index >= 0) {
        const [entry] = this.queue.splice(index, 1);
        entry.mode = 'visible';
        this.schedule(entry);
      }
    }
    const fresh = this.isFresh(key, spec, cached);
    if (!task && !fresh && this.cooling(provider)) { const source = this.unavailable(spec, cached); return { source, revalidating: false, retryAfterMs: this.retryAfter(key, spec, source, false) }; }
    if (!task && !this.closed && mode !== 'cache' && !fresh && (this.states.get(key)?.retryUntil ?? 0) <= this.options.now().getTime()) {
      const limit = mode === 'season' ? SEASON_PENDING : MAX_PENDING;
      if (this.pending.size >= limit) return { source: { ...fallback, error: '评分更新任务较多，请稍后重试。' }, revalidating: false, retryAfterMs: 1000 };
      task = this.enqueue(key, spec, cached, mode);
    }
    if (task && wait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remaining = Math.max(0, deadline - Date.now());
      if (!remaining) return { source: fallback, revalidating: true };
      const timeout = new Promise<SourceResult>(resolve => { timer = setTimeout(() => resolve({ source: fallback, revalidating: true }), remaining); });
      try { return await Promise.race([task.then(source => ({ source, revalidating: false, retryAfterMs: this.retryAfter(key, spec, source, false) })), timeout]); }
      finally { clearTimeout(timer); }
    }
    return { source: fallback, revalidating: !!task, retryAfterMs: this.retryAfter(key, spec, fallback, !!task) };
  }
  private enqueue(key: string, spec: Spec, cached: ProviderRating | null, mode: QueueMode) {
    const task = new Promise<ProviderRating>((resolve, reject) => {
      this.schedule({ key, spec, cached, mode, resolve, reject });
    }).catch(() => ({ ...this.unavailable(spec, cached), error: '评分服务正在关闭。' }))
      .finally(() => { this.pending.delete(key); this.version++; });
    this.pending.set(key, task); this.version++;
    return task;
  }
  private schedule(entry: Queued) {
    const firstBackground = entry.mode === 'visible' ? this.queue.findIndex(task => task.mode !== 'visible') : -1;
    if (firstBackground < 0) this.queue.push(entry);
    else this.queue.splice(firstBackground, 0, entry);
    this.pump();
  }
  private pump() {
    clearTimeout(this.wake); this.wake = undefined;
    if (this.closed || !this.queue.length) return;
    const now = Date.now();
    let next = Infinity;
    for (const provider of providers) {
      if (this.active.has(provider)) continue;
      const index = this.queue.findIndex(entry => entry.spec.provider === provider);
      if (index < 0) continue;
      const allowedAt = (this.starts.get(provider) ?? -Infinity) + intervals[provider];
      if (allowedAt > now) { next = Math.min(next, allowedAt); continue; }
      const [entry] = this.queue.splice(index, 1);
      this.active.add(provider);
      this.starts.delete(provider);
      void this.load(entry).then(entry.resolve, entry.reject).finally(() => {
        this.active.delete(provider); this.version++;
        if (!this.closed) {
          try { this.options.onObservation?.(provider, entry.spec.externalKey, entry.mode === 'maintenance'); }
          catch { this.globalRevision++; } // Fall back to revalidation if the link lookup failed.
        }
        this.pump();
      });
    }
    if (Number.isFinite(next)) this.wake = setTimeout(() => this.pump(), Math.max(1, next - Date.now()));
  }
  // An import can commit while a request is queued or awaiting the response,
  // even when no further HTTP request has checked the SQLite data version.
  private syncedRating(key: string, spec: Spec) {
    if (spec.provider !== 'filmarks' || this.closed) return;
    let row;
    try { row = this.sqlite.read(spec); } catch { return; }
    if (!row?.synced || !row.source.fetchedAt) return;
    const age = this.options.now().getTime() - Date.parse(row.source.fetchedAt);
    if (age >= this.filmDays(spec.item, row.source.fetchedAt) * DAY) return;
    this.remember(key, { ...row, retryUntil: 0 });
    return row.source;
  }
  private async load({ key, spec, cached, mode }: Queued): Promise<ProviderRating> {
    const queued = this.syncedRating(key, spec);
    if (queued) return queued;
    const needsRefresh = this.states.get(key)?.needsRefresh;
    let received = false;
    try {
      const response = await this.options.upstream.request(spec.url, {
        background: true, maxBytes: 2 * 1024 * 1024,
        ...(mode === 'maintenance' && { retry: false, timeoutMs: 6000 }),
        rating: { intervalMs: intervals[spec.provider], onStart: at => this.starts.set(spec.provider, at) },
        ...(spec.headers ? { headers: spec.headers } : {}),
        ...(spec.method ? { method: spec.method, body: spec.body } : {}),
      });
      received = true;
      const recent = this.syncedRating(key, spec);
      if (recent) return recent;
      const value = spec.parse(response.bytes.toString('utf8')), fetchedAt = this.options.now().toISOString();
      let source: ProviderRating = { provider: spec.provider, ...value, maxScore: spec.maxScore, url: spec.link, fetchedAt, status: value.score === null ? 'unrated' : 'ready' };
      if (!validProviderRating(source)) throw new Error('评分来源响应无效');
      try { source = this.sqlite.write(spec, source); }
      catch { source.error = '评分已更新，但缓存未保存。'; }
      if (spec.provider === 'filmarks' && this.filmarksBlockedUntil) this.setFilmarksCooldown(0);
      this.providerFailures.delete(spec.provider); this.strikes.delete(spec.provider);
      this.remember(key, { source, retryUntil: 0 }); return source;
    } catch (error) {
      // Never surface upstream HTML/JSON (or credentials) in error messages.
      const source = this.unavailable(spec, cached);
      const floor = error instanceof UpstreamError && error.failure === 403 ? HOUR : 60_000;
      const retry = error instanceof UpstreamError && error.retryAt ? Math.max(floor, error.retryAt - Date.now()) : floor;
      this.recordFailure(spec, key, error, received, retry, mode === 'maintenance');
      const recent = this.syncedRating(key, spec);
      if (recent) return recent;
      this.remember(key, { source, retryUntil: this.options.now().getTime() + retry, needsRefresh }); return source;
    }
  }
  close() { this.closed = true; clearTimeout(this.wake); for (const entry of this.queue.splice(0)) entry.reject(new Error('评分服务正在关闭。')); }
  async drain() {
    if (this.maintenance) await Promise.allSettled([this.maintenance]);
    while (this.pending.size) await Promise.allSettled([...this.pending.values()]);
  }
}
