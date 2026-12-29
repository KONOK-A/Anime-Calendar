import type { DatabaseSync } from 'node:sqlite';
import { filmarksKey, filmarksRefreshDays, filmarksUrl, filmarksValidDays, parseFilmarksUrl } from '../shared/filmarks.js';
import { ProviderRatings, type ExternalRatingKey } from './sqlite/provider-ratings.js';
import type { Anime, AnimeRating } from '../shared/types.js';
import { meanRating, expireRatings, filmarksMaxAge, singleRatingProvider, summarizeRatings, validProviderRating, type CardRating, type ProviderRating, type RatingSummary } from '../shared/scores.js';
import { UpstreamClient, UpstreamError } from './upstream.js';
import { parseAniListRating, parseFilmarksRating, parseMalRating, parseMalPageRating, type ParsedRating } from './rating-providers.js';

export type RatingItem = Pick<Anime, 'id' | 'bangumiId' | 'externalIds' | 'filmarksUrl'> &
  Partial<Pick<Anime, 'begin' | 'rule' | 'broadcastRule'>>;
export interface BangumiRatingState { rating: AnimeRating | null; fetchedAt: string | null; error?: string | null; fetchFailed?: boolean; revalidating?: boolean }
export interface MultiRatingOptions {
  db: DatabaseSync; upstream: UpstreamClient; now: () => Date; malClientId?: string; aniListEnabled?: boolean; isActive?: (id: string) => boolean;
}
interface Spec extends ExternalRatingKey { film?: RatingItem; url: string; headers?: Record<string, string>; method?: 'POST'; body?: string; parse: (raw: string) => ParsedRating }
interface State { source: ProviderRating; retryUntil: number; needsRefresh?: boolean; synced?: boolean }
type RatingRequest = 'visible' | 'season' | 'cache';
interface Queued { spec: Spec; key: string; cached: ProviderRating | null; background: boolean; resolve: (value: ProviderRating) => void; reject: (error: Error) => void }
interface SourceResult { source: ProviderRating; revalidating: boolean; retryAfterMs?: number }
const HOUR = 3_600_000, DAY = 24 * HOUR;
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const intervals = { mal: 1100, filmarks: 1500, anilist: 2100 };
const providers = ['mal', 'filmarks', 'anilist'] as const;
const MAX_PENDING = 96, SEASON_PENDING = 24;
const keyFor = (spec: Spec) => spec.provider + ':' + spec.externalKey;
export const malApiUrl = (id: number) => `https://api.myanimelist.net/v2/anime/${id}?fields=mean,num_scoring_users`;
export const aniListBody = (id: number) => JSON.stringify({ query: `{Media(id:${id},type:ANIME){id type averageScore stats{scoreDistribution{score amount}}}}` });

/** Ratings own only their bounded background queue; HTTP retries/concurrency remain with UpstreamClient. */
export class MultiRatingService {
  private readonly states = new Map<string, State>();
  private readonly pending = new Map<string, Promise<ProviderRating>>();
  private readonly missing = new Map<string, number>();
  private readonly queue: Queued[] = [];
  private readonly starts = new Map<Spec['provider'], number>();
  private readonly providerFailures = new Map<Spec['provider'], number>();
  private readonly strikes = new Map<Spec['provider'], { since: number; keys: Set<string>; denied: boolean }>();
  private filmarksBlockedUntil = 0;
  private readonly active = new Set<Spec['provider']>();
  private closed = false;
  private version = 0;
  private observations = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private readonly sqlite: ProviderRatings;
  private readonly dataVersion;
  private externalVersion;
  constructor(private readonly options: MultiRatingOptions) {
    this.sqlite = new ProviderRatings(options.db);
    this.dataVersion = options.db.prepare('PRAGMA data_version');
    this.externalVersion = this.dataVersion.get()!.data_version;
    try { this.filmarksBlockedUntil = this.sqlite.filmarksCooldown(); }
    catch { console.warn('Filmarks 冷却记录读取失败。'); }
    if (this.filmarksBlockedUntil) this.providerFailures.set('filmarks', this.filmarksBlockedUntil);
  }

  // SQLite changes data_version only for commits from another connection.
  checkImports() {
    const current = this.dataVersion.get()!.data_version;
    if (current === this.externalVersion) return false;
    this.externalVersion = current;
    for (const cache of [this.states, this.missing]) {
      for (const key of cache.keys()) if (key.startsWith('filmarks:')) cache.delete(key);
    }
    this.observations++;
    this.version++;
    return true;
  }

  /** Search is a read-only consumer. Don't fill the interactive LRU with every title. */
  searchScores(items: Anime[], bangumi: (item: Anime) => BangumiRatingState) {
    const scores = new Map<string, number | null>();
    const singleSourceVotes = new Map<string, number>();
    const byId = new Map(items.map(item => [item.id, item]));
    const remote = new Map<string, SourceResult[]>();
    const now = this.options.now().getTime();
    for (const row of this.options.db.prepare(`SELECT p.public_id,r.provider,r.score,r.votes,r.fetched_at,r.status
      FROM ratings r JOIN external_links l ON l.provider=r.provider AND l.external_key=r.external_key
      JOIN public_ids p ON p.anime_id=l.anime_id AND p.main=1
      WHERE r.provider IN ('anilist','mal','filmarks') AND r.status='ready'`).iterate()) {
      const item = byId.get(String(row.public_id));
      if (!item) continue;
      const spec = this.describe(item, row.provider as Spec['provider']);
      if (!('parse' in spec)) continue;
      const source = this.states.get(keyFor(spec))?.source ?? { provider: spec.provider, maxScore: spec.maxScore,
        url: spec.link, score: row.score, votes: row.votes, fetchedAt: row.fetched_at, status: row.status };
      if (!validProviderRating(source)) continue;
      const list = remote.get(item.id) ?? [];
      list.push({ source, revalidating: false });
      remote.set(item.id, list);
    }
    for (const item of items) {
      const sources = remote.get(item.id);
      // Match the card provider order even at a decimal rounding boundary.
      sources?.sort((a, b) => providers.indexOf(a.source.provider as Spec['provider']) - providers.indexOf(b.source.provider as Spec['provider']));
      const bgm = bangumi(item);
      const summary = sources ? expireRatings(this.combine(item, bgm, sources), now) : undefined;
      scores.set(item.id, summary ? summary.score : bgm.rating ? meanRating([bgm.rating.score]) : null);
      // People can vote on multiple sites. Only a single source has an unambiguous count.
      const votes = summary ? summary.count === 1 && summary.sources.find(row => row.status === 'ready')?.votes : bgm.rating?.total;
      if (votes) singleSourceVotes.set(item.id, votes);
    }
    return { scores, singleSourceVotes };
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
  // Queue changes and eviction matter to a sorting job, but not to HTTP validators.
  get observationRevision(): number { return this.observations; }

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
    if (!Number.isFinite(refreshAt) || !refreshAt && !summary.count) return;
    const provider = singleRatingProvider(summary);
    return { score: summary.score, refreshAt, ...(provider && { provider }), ...(Number.isFinite(expiresAt) && { expiresAt }) };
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
    const summary = summarizeRatings([checked, ...ratings], undefined, !!bangumi.revalidating || sources.some(value => value.revalidating));
    const retries = sources.flatMap(value => value.retryAfterMs === undefined ? [] : [value.retryAfterMs]);
    return retries.length ? { ...summary, retryAfterMs: Math.min(...retries) } : summary;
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
      return { provider, externalKey: String(id), maxScore: 10, url: official ? malApiUrl(id) : `https://myanimelist.net/anime/${id}`, link: `https://myanimelist.net/anime/${id}`, headers: official ? { 'X-MAL-CLIENT-ID': this.options.malClientId!.trim() } : { accept: 'text/html' }, parse: text => official ? parseMalRating(JSON.parse(text), id, 'official') : parseMalPageRating(text, id) };
    }
    if (provider === 'anilist') {
      const id = item.externalIds?.aniList;
      if (this.options.aniListEnabled === false) return { ...empty('disabled', 100, 'AniList 评分来源已在当前配置中关闭。'), url: validId(id) ? `https://anilist.co/anime/${id}` : null };
      if (!validId(id)) return empty('unlinked', 100);
      return { provider, externalKey: String(id), maxScore: 100, url: 'https://graphql.anilist.co/', method: 'POST', body: aniListBody(id), headers: { 'content-type': 'application/json' }, link: `https://anilist.co/anime/${id}`, parse: text => parseAniListRating(JSON.parse(text), id) };
    }
    const link = parseFilmarksUrl(item.filmarksUrl);
    if (!link) return empty('unlinked', 5);
    const externalKey = filmarksKey(link), url = filmarksUrl(link);
    return { provider, film: item, externalKey, maxScore: 5, url, link: url, headers: { accept: 'text/html' }, parse: text => parseFilmarksRating(text, link) };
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
    try { this.sqlite.saveFilmarksCooldown(this.options.now().getTime(), until); }
    catch { console.warn('Filmarks 冷却记录未保存，当前进程仍使用内存中的状态。'); }
  }
  private recordFailure(spec: Spec, key: string, error: unknown, received: boolean, retryMs: number) {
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
    } else if (failure === 'parse' || failure === 'oversize' || typeof failure === 'number' && failure < 500 && failure !== 429) {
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
    this.strikes.delete(provider);
    this.providerFailures.set(provider, now + retryMs);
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
    let ttl = DAY;
    if (spec.film && source.status === 'ready') {
      const days = this.filmDays(spec.film, source.fetchedAt);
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
      const index = this.queue.findIndex(entry => entry.key === key && entry.background);
      if (index >= 0) {
        const [entry] = this.queue.splice(index, 1);
        entry.background = false;
        this.schedule(entry);
      }
    }
    const fresh = this.isFresh(key, spec, cached);
    if (!task && !fresh && this.cooling(provider)) { const source = this.unavailable(spec, cached); return { source, revalidating: false, retryAfterMs: this.retryAfter(key, spec, source, false) }; }
    if (!task && !this.closed && mode !== 'cache' && !fresh && (this.states.get(key)?.retryUntil ?? 0) <= this.options.now().getTime()) {
      const limit = mode === 'season' ? SEASON_PENDING : MAX_PENDING;
      if (this.pending.size >= limit) return { source: { ...fallback, error: '评分更新任务较多，请稍后重试。' }, revalidating: false, retryAfterMs: 1000 };
      task = new Promise<ProviderRating>((resolve, reject) => {
        this.schedule({ key, spec, cached, background: mode === 'season', resolve, reject });
      }).catch(() => ({ ...fallback, error: '评分服务正在关闭。' })).finally(() => { this.pending.delete(key); this.version++; });
      this.pending.set(key, task); this.version++;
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
  private schedule(entry: Queued) {
    const firstBackground = entry.background ? -1 : this.queue.findIndex(task => task.background);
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
        this.active.delete(provider); this.version++; this.observations++; this.pump();
      });
    }
    if (Number.isFinite(next)) this.wake = setTimeout(() => this.pump(), Math.max(1, next - Date.now()));
  }
  // An import can commit while a request is queued or awaiting the response,
  // even when no further HTTP request has checked the SQLite data version.
  private syncedRating(key: string, spec: Spec) {
    if (!spec.film || this.closed) return;
    let row;
    try { row = this.sqlite.read(spec); } catch { return; }
    if (!row?.synced || !row.source.fetchedAt) return;
    const age = this.options.now().getTime() - Date.parse(row.source.fetchedAt);
    if (age >= this.filmDays(spec.film, row.source.fetchedAt) * DAY) return;
    this.remember(key, { ...row, retryUntil: 0 });
    return row.source;
  }
  private async load({ key, spec, cached }: Queued): Promise<ProviderRating> {
    const queued = this.syncedRating(key, spec);
    if (queued) return queued;
    const needsRefresh = this.states.get(key)?.needsRefresh;
    let received = false;
    try {
      const response = await this.options.upstream.request(spec.url, {
        background: true, maxBytes: 2 * 1024 * 1024,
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
      const floor = spec.provider === 'filmarks' && error instanceof UpstreamError && error.failure === 403 ? HOUR : 60_000;
      const retry = error instanceof UpstreamError && error.retryAt ? Math.max(floor, error.retryAt - Date.now()) : floor;
      this.recordFailure(spec, key, error, received, retry);
      const recent = this.syncedRating(key, spec);
      if (recent) return recent;
      this.remember(key, { source, retryUntil: this.options.now().getTime() + retry, needsRefresh }); return source;
    }
  }
  close() { this.closed = true; clearTimeout(this.wake); for (const entry of this.queue.splice(0)) entry.reject(new Error('评分服务正在关闭。')); }
  async drain() {
    while (this.pending.size) await Promise.allSettled([...this.pending.values()]);
  }
}
