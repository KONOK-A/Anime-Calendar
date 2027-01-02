import type { DatabaseSync } from 'node:sqlite';
import { linkedCredits, seasonDiscovery } from './discovery-links.js';
import { searchDiscovery } from './discovery.js';
import type { DiscoveryQuery } from '../shared/discovery.js';
import { databasePath, openDatabase, transaction, checkDatabase } from './sqlite/database.js';
import { readPublication, timedCatalog, writePublication, type Publication } from './sqlite/publication.js';
import { loadResources } from './sqlite/resources.js';
import { CatalogRatings } from './catalog-ratings.js';
import { checkCatalogSize, checkpoints, loadArchiveSource, revision } from './sqlite/sources.js';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Anime, AnimeCredits, AnimeDetail, AppStatus, CatalogBase, CatalogSnapshot, CharacterNames, Overrides } from '../shared/types.js';
import { CacheStore, type Validators } from './cache.js';
import { AnnictCatalog } from './annict.js';
import { bangumiPreview, trustedCover, type BangumiPreview } from './bangumi-preview.js';
import { discoveryRevision, prepareDiscovery, searchDetails } from './sqlite/discovery.js';
import { ArchiveIndex, type ListedReleases } from './archive.js';
import { ratingTime } from './rating-policy.js';
import { readAdditions, supplementCatalog, type Addition } from './catalog-supplement.js';
import { isRecord, normalizeCalendar, normalizeCatalog, type DuplicateEntries } from './normalize.js';
import { StreamingCache } from './streaming-cache.js';
import { mergeStaff, normalizeCast, normalizeCharacterName, normalizeStaff } from './credits.js';
import { UpstreamClient } from './upstream.js';
import { ResourceCache, type ResourceValue } from './resources.js';
import { PosterError, PosterStore } from './posters.js';
import type { SeasonRatingService } from './season-ratings.js';
import { adaptationFromTags } from '../shared/adaptation.js';
import { MultiRatingService } from './multi-ratings.js';
import { applyCatalogOverrides, readOverrides } from './catalog-overrides.js';
import { normalizeCatalogFacts } from './catalog-facts.js';
import { applyRatingMap, fetchRatingMap, type RatingMap } from './rating-map.js';
import { normalizeRatingLinks, type RatingLink } from './rating-links.js';
import { STREAMING_ACCESS_POLICY } from '../shared/airing-policy.js';
import { applyStreamingSchedules } from './streaming-sources.js';

import { isHistorical, metadata, type Metadata } from './metadata.js';

// A newer tag set that cannot classify the original work takes precedence
// over older Archive tags, just as it does in the detail panel.
function localAdaptation(value: Anime['adaptation'], hasTags: boolean, archived?: string[]) {
  return value ?? (hasTags ? null : adaptationFromTags(archived ?? []));
}

interface Options { directory: string; now?: () => Date; fetcher?: (url: string, init?: RequestInit) => Promise<Response>; overridesPath?: string; observe?: (event: Record<string, unknown>) => void; ratings?: { malClientId?: string; aniListEnabled?: boolean }; annictAccess?: string; ratingMapping?: boolean }
const sourceNames = ['catalog', 'calendar'] as const;
type SourceName = typeof sourceNames[number];
interface SourceInput {
  raw?: unknown;
  validators?: Validators;
  retry?: { at: number; failures: number };
}

const CATALOG_URL = 'https://raw.githubusercontent.com/bangumi-data/bangumi-data/master/dist/data.json';
const CALENDAR_URL = 'https://api.bgm.tv/calendar';
const HOUR = 3_600_000;
const emptyOverrides = (): Overrides => ({ version: 1, active: [], events: [], rules: [] });

// ResourceCache shares upstream I/O. Here only callers with the same wait
// policy can also share the assembled response.
function shareRead<T>(pending: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const existing = pending.get(key);
  if (existing) return existing;
  const task = read().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export class AnimeService {
  private readonly store: CacheStore;
  private readonly annict: AnnictCatalog;
  private readonly archive = new ArchiveIndex();
  private previousReleases?: ListedReleases;
  private supplementTask?: Promise<void>;
  private ratingMap?: RatingMap;
  private retryRatingMapAt = 0;
  private additions: Addition[] = [];
  private readonly now: () => Date;
  readonly upstream: UpstreamClient;
  private readonly resources: ResourceCache;
  readonly posters: PosterStore;
  readonly seasonRatings: SeasonRatingService;
  private readonly ratingSources: MultiRatingService;
  private readonly scores: CatalogRatings;
  private readonly previews = new Map<string, BangumiPreview & { at: number; imageAt: number }>();
  private readonly detailImages = new Map<string, { at: number; images: BangumiPreview['images'] }>();
  private catalogFacts: ReturnType<typeof normalizeCatalogFacts> = new Map();
  private readonly ratingLinks = new Map<string, RatingLink>();
  private readonly streaming: StreamingCache;
  private base: CatalogBase | null = null;
  private activeIds: string[] = [];
  private overrides = emptyOverrides();
  private readonly issues = new Map<string, string>();
  private readonly sources: AppStatus['sources'] = { catalog: { fetchedAt: null, error: null }, calendar: { fetchedAt: null, error: null } };
  private refreshPromise: Promise<void> | null = null;
  private maintenancePromise: Promise<void> | null = null;
  private readonly details = new Map<string, Promise<AnimeDetail | null>>();
  private readonly creditRequests = new Map<string, Promise<AnimeCredits | null>>();
  private readonly characterRequests = new Map<string, Promise<CharacterNames | null>>();
  private statusVersion = 0;
  private readonly inputs: Record<SourceName, SourceInput> = { catalog: {}, calendar: {} };

  private readonly editorial = new Map<string, string>();
  private duplicates: DuplicateEntries = new Map();
  private published: Publication | null = null;
  private view?: ReturnType<typeof timedCatalog>;
  private retryPublicationAt = 0;
  private rawRevision?: string;

  static async open(options: Options) {
    const db = openDatabase(await databasePath(options.directory, true));
    let service: AnimeService | undefined;
    try {
      service = new AnimeService(options, db);
      await service.initialize();
      return service;
    } catch (error) {
      if (service) service.close();
      else db.close();
      throw error;
    }
  }

  private constructor(private readonly options: Options, private readonly db: DatabaseSync) {
    this.store = new CacheStore(options.directory); this.now = options.now ?? (() => new Date()); this.upstream = new UpstreamClient(options.fetcher, options.observe);
    this.resources = new ResourceCache(db, this.upstream, this.now);
    this.streaming = new StreamingCache(this.store, this.upstream, this.now, this.issues);
    this.annict = new AnnictCatalog(options.annictAccess, this.store, this.upstream);
    this.ratingSources = new MultiRatingService({
      db, upstream: this.upstream, now: this.now, ...options.ratings,
      isActive: id => this.published?.active.has(id) ?? false,
      onObservation: (provider, key, maintenance) => this.scores.externalObservation(provider, key, maintenance),
    });
    this.scores = new CatalogRatings(db, this.ratingSources, this.now, {
      published: () => this.published,
      cachedDetail: item => this.cachedDetail(item),
      detail: (id, wait) => this.detail(id, wait),
    });
    this.seasonRatings = this.scores.seasonRatings;
    this.posters = new PosterStore(join(options.directory, 'media'), this.upstream, async (id, size) => {
      const detail = await this.detail(id);
      return trustedCover(detail?.imageVariants?.[size]) ?? trustedCover(detail?.image) ?? null;
    }, (id, size) => {
      if (!this.catalog()) throw new PosterError('目录正在初始化。', 503);
      if (!this.item(id)) throw new PosterError('当前目录未收录该作品。', 404);
      const recent = this.detailImages.get(id), preview = this.preview(id);
      if (recent && recent.at >= (preview?.imageAt ?? 0) && this.now().getTime() - recent.at < 24 * HOUR) return recent.images[size];
      return preview?.images[size] ?? undefined;
    });
  }
  private preview(id: string) {
    return this.published?.previews.get(this.published.byId.get(id)?.id ?? id);
  }
  private history(item: Anime) {
    return this.published?.history(item);
  }
  private get archiveDate() { return this.published?.publishedAt ?? ''; }

  private indexPreviews() {
    this.previews.clear();
    const now = this.now().getTime();
    const include = (id: string, at: number, preview?: BangumiPreview) => {
      if (!preview || !Number.isSafeInteger(at) || at < 0 || at > now) return;
      const old = this.previews.get(id);
      // Calendar and monthly lists can each omit either field.
      const useRating = !old?.rating || !!preview.rating && at >= old.at;
      const useImage = !old?.images.card || !!preview.images.card && at >= old.imageAt;
      this.previews.set(id, {
        at: useRating ? at : old.at, rating: useRating ? preview.rating : old.rating,
        imageAt: useImage ? at : old.imageAt, images: useImage ? preview.images : old.images,
      });
    };
    for (const row of this.annict.previews()) include(row.id, row.at, row.preview);
    const calendar = this.inputs.calendar.raw;
    const at = ratingTime(this.sources.calendar.fetchedAt ?? '');
    if (Array.isArray(calendar)) for (const group of calendar) {
      for (const item of group.items) {
        if (isRecord(item) && item.type === 2 && Number.isSafeInteger(item.id)) include('bgm:' + item.id, at, bangumiPreview(item));
      }
    }
  }
  private async initialize(): Promise<void> {
    await this.loadEditorial();
    this.published = readPublication(this.db);
    const saved = this.published && checkpoints(this.db, this.editorial);
    if (!saved || !this.published) {
      // Only a fresh database or an early import without checkpoints needs legacy files.
      await this.loadInputs();
      if (this.base || this.published) await this.publish(true);
    } else {
      this.sources.catalog.fetchedAt = this.published.snapshot.fetchedAt.catalog;
      this.sources.calendar.fetchedAt = this.published.snapshot.fetchedAt.calendar;
      this.rawRevision = saved.rawRevision;
      this.ratingMap = saved.ratingMap;
      if (saved.calendar) {
        this.activeIds = normalizeCalendar(saved.calendar);
        this.inputs.calendar.raw = saved.calendar;
      }
      if (saved.supplement) this.annict.restore(saved.supplement.data, saved.supplement.at);
      this.streaming.restore(saved.pages);
      this.indexPreviews();
      const changed = await this.streaming.load(this.streamingContext());
      await this.loadArchive();
      const discovery = discoveryRevision(this.archive, this.published.snapshot);
      if (changed || saved.editorialChanged || (discovery && discovery !== saved.discovery) || (this.archive.digest && this.archive.revision !== saved.archive)) {
        await this.loadBase();
        await this.publish();
      } else this.archive.discovery = undefined;
    }
    await this.store.maintain().catch(() => this.issues.set('cache-maintenance', '缓存容量整理暂未完成，已有资料仍可使用。'));
  }

  // The importer must see the same projection as the website without running cache maintenance or fetching data.
  static async readLocalCatalog(directory: string, overridesPath: string, at: Date, previousReleases?: ListedReleases) {
    const service = new AnimeService({ directory, overridesPath, now: () => at,
      fetcher: async () => { throw new Error('离线导入不能访问上游。'); } }, openDatabase(':memory:'));
    try {
      await service.loadEditorial();
      await service.loadInputs();
      if (service.base && (service.issues.size || service.store.warnings.length)) throw new Error('本地来源或修正文件读取异常，请核对缓存后重新导入。');
      service.previousReleases = previousReleases;
      return service.localCatalog();
    } finally { service.close(); }
  }

  private localCatalog() {
    if (!this.base) throw new Error('缺少有效的基础目录，请先在本机完成目录更新。');
    const records = this.streaming.records;
    const { snapshot, catalogWarnings } = this.project(this.base, records);
    const autoLinks = applyRatingMap(snapshot.items, this.ratingMap?.rows ?? [], this.ratingLinks);
    const raw = this.inputs.calendar.raw;
    const calendar = Array.isArray(raw) ? [{ items: raw.flatMap(group => group.items)
      .filter(item => isRecord(item) && item.type === 2 && Number.isSafeInteger(item.id) && Number(item.id) > 0)
      .map(item => ({ id: item.id, type: 2, ...bangumiPreview(item) })) }] : undefined;
    return {
      snapshot, base: this.base, archive: this.archive, previews: this.previews, calendar, rawRevision: this.rawRevision,
      additions: this.additions, annict: this.annict.snapshot, annictAt: this.annict.fetchedAt,
      ratingLinks: this.ratingLinks, ratingMap: this.ratingMap, autoLinks, catalogWarnings, editorial: this.editorial,
      duplicates: this.duplicates, streaming: this.streaming.snapshot(records),
    };
  }

  private publishing?: Promise<boolean>;
  private async publish(migrate = false): Promise<boolean> {
    while (this.publishing) await this.publishing;
    this.publishing = this.publishCatalog(migrate);
    try { return await this.publishing; }
    finally { this.publishing = undefined; }
  }

  private async publishCatalog(migrate: boolean) {
    const db = this.db;
    let discovery: Awaited<ReturnType<typeof prepareDiscovery>>;
    try {
      const at = this.now(), local = this.localCatalog();
      if (['overrides', 'additions', 'facts', 'rating-links', 'streaming'].some(key => this.issues.has(key))) throw new Error('人工资料不完整。');
      discovery = await prepareDiscovery(db, local.archive, local.snapshot);
      const resources = await loadResources(migrate ? this.options.directory : null, local.snapshot, local.archive, local.previews, at);
      const next = transaction(db, () => {
        const { sameCatalog } = writePublication(db, local, at, resources, discovery, !migrate);
        if (migrate) checkDatabase(db);
        return readPublication(db, sameCatalog ? this.published ?? undefined : undefined)!;
      });
      this.published = next;
      this.archive.discovery = undefined;
      this.view = undefined;
      this.scores.invalidateCatalog();
      this.adaptations.clear();
      this.issues.delete('sqlite');
      if (resources.skipped) this.issues.set('migration', '部分旧缓存无效，访问作品时将重新获取。');
      this.retryPublicationAt = 0;
      this.statusVersion++;
      return true;
    } catch {
      this.retryPublicationAt = this.now().getTime() + 15 * 60_000;
      this.issues.set('sqlite', '目录未保存到 SQLite 缓存，请核对来源和存储后重试。');
      this.statusVersion++;
      return false;
    } finally { discovery?.dispose(); }
  }

  private async loadEditorial() {
    const overridesPath = this.options.overridesPath ?? join(dirname(this.options.directory), 'data', 'overrides.json');
    const read = async (name: string) => {
      const path = name === 'overrides.json' ? overridesPath : join(dirname(overridesPath), name);
      const text = await readFile(path, 'utf8');
      this.editorial.set(name, createHash('sha256').update(text).digest('hex'));
      return JSON.parse(text) as unknown;
    };
    try { this.overrides = readOverrides(await read('overrides.json')); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('overrides', `人工修正未加载：${error instanceof Error ? error.message : '未知错误'}`); }
    try {
      this.additions = readAdditions(await read('catalog-additions.json'));
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('additions', '已核实的补充目录无法读取。'); }
    try {
      this.catalogFacts = normalizeCatalogFacts(await read('catalog-facts.json'));
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('facts', '部分作品的核对资料无法读取。'); }
    try {
      const links = normalizeRatingLinks(await read('rating-links.json'));
      this.ratingLinks.clear(); for (const [id, link] of links) this.ratingLinks.set(id, link);
    } catch (error) { this.ratingLinks.clear(); if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('rating-links', '部分外站评分关联无法读取。'); }
    try { this.streaming.loadSeed(await read('streaming-schedules.json')); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('streaming', '官方网络排期补充暂不可用。'); }
  }
  private async loadBase() {
    const duplicates: DuplicateEntries = new Map();
    const catalog = await this.store.read('catalog', raw => normalizeCatalog(raw, this.overrides.rules, duplicates, this.catalogFacts));
    if (!catalog || this.rawRevision && this.published && catalog.fetchedAt !== this.published.snapshot.fetchedAt.catalog) return;
    const digest = revision(catalog.raw);
    if (this.rawRevision && digest !== this.rawRevision) return;
    this.rawRevision = digest;
    this.duplicates = duplicates;
    this.base = catalog.data;
    this.sources.catalog.fetchedAt = catalog.fetchedAt;
    this.inputs.catalog = { raw: catalog.raw, validators: catalog.validators };
  }
  private async loadCalendar() {
    const calendar = await this.store.read('calendar', normalizeCalendar);
    if (!calendar) return;
    this.activeIds = calendar.data;
    this.sources.calendar.fetchedAt = calendar.fetchedAt;
    this.inputs.calendar = { raw: calendar.raw, validators: calendar.validators };
  }
  private async loadInputs() {
    await Promise.all([this.loadBase(), this.loadCalendar(), this.annict.initialize(), this.loadArchive()]);
    this.indexPreviews();
    await this.streaming.load(this.streamingContext());
  }
  private async loadArchive() {
    if (await loadArchiveSource(this.options.directory, this.archive, this.db)) {
      this.statusVersion++;
    }
    if (this.archive.warning) this.issues.set('archive', this.archive.warning);
    else this.issues.delete('archive');
  }
  private supplementedBase(base: CatalogBase) {
    const previous = this.published?.byId ?? this.previousReleases;
    this.archive.retainUndatedReleases(previous, this.catalogFacts);
    const other = [...this.additions, ...this.annict.additions.filter(item =>
      this.archive.accepts(item, this.catalogFacts.get('bgm:' + item.bangumiId)))];
    // Keep the base row's platform and rating IDs when an editorial release confirms it despite an Archive conflict.
    const matched = { ...base, items: base.items.filter(item =>
      this.archive.accepts(item, this.catalogFacts.get(item.id)) || this.additions.some(a =>
        a.bangumiId === item.bangumiId && a.type === item.type && a.title === item.originalTitle)) };
    const historical = this.archive.additions(matched, other, this.catalogFacts, previous);
    const added = new Set(historical.map(a => a.bangumiId));
    const result = supplementCatalog(matched, [...other, ...historical], this.ratingLinks, this.catalogFacts);
    if (this.archive.publishedAt) {
      result.items = result.items.map(a => this.archive.enrich(a, !!a.bangumiId && added.has(a.bangumiId)));
    }
    return result;
  }
  status(catalog: CatalogSnapshot | null = this.catalog()): AppStatus {
    const sources = structuredClone(this.sources);
    for (const name of sourceNames) sources[name].fetchedAt = this.published?.snapshot.fetchedAt[name] ?? null;
    if (this.issues.has('sqlite')) sources.catalog.error = this.issues.get('sqlite')!;
    return { appId: 'anime-calendar', version: '1.0.0', refreshing: this.refreshPromise !== null, hasCatalog: !!this.published, sources, warnings: [...new Set([...this.issues.values(), ...this.store.warnings, ...this.posters.warnings, ...(catalog?.warnings ?? [])])] };
  }
  catalog(): CatalogSnapshot | null {
    if (!this.published) return null;
    const now = this.now().getTime();
    if (!this.view || now < this.view.at || now >= this.view.boundary) {
      this.view = timedCatalog(this.published.snapshot, this.published.warnings, now);
    }
    return this.view.snapshot;
  }
  private project(base: CatalogBase, records = this.streaming.records) {
    const at = this.now().getTime();
    const streamingBase = applyStreamingSchedules(this.supplementedBase(base), records, this.overrides.rules);
    const items = applyCatalogOverrides(streamingBase.items, this.overrides, this.catalogFacts);
    const catalogWarnings = streamingBase.warnings;
    const view = timedCatalog({ schemaVersion: 1, schedulePolicy: 'streaming', streamingAccessPolicy: STREAMING_ACCESS_POLICY,
      items, warnings: catalogWarnings, activeIds: this.activeIds, overrides: this.overrides,
      fetchedAt: { catalog: this.sources.catalog.fetchedAt, calendar: this.sources.calendar.fetchedAt } }, catalogWarnings, at);
    return { snapshot: view.snapshot, catalogWarnings };
  }
  seasonDiscovery(season: string) {
    const snapshot = this.catalog();
    return snapshot ? seasonDiscovery(this.db, snapshot, season) : null;
  }
  searchDiscovery(query: DiscoveryQuery) {
    const snapshot = this.catalog();
    if (!snapshot) return null;
    const now = this.now();
    return searchDiscovery(this.db, snapshot, query, now.toISOString(), (items, score) => {
      const episodes = query.filters.episodes ? new Map<string, number | null>() : undefined;
      const adaptations = query.filters.adaptation ? this.adaptations : undefined;
      // Reuse the season filter's classifications, invalidated on publication
      // and updated when a detail is refreshed. Only read missing facts.
      const need = score || episodes ? items : items.filter(item => !this.adaptations.has(item.id) && item.adaptation === undefined);
      const details = searchDetails(this.db, need.map(item => item.bangumiId).filter((id): id is number => id !== null), now.getTime());
      const current = this.published?.archiveRevision === this.archive.revision;
      const history = (item: Anime) => current ? this.archive.get(item) : this.history(item);
      if (episodes || adaptations) for (const item of items) {
        if (!episodes && adaptations?.has(item.id)) continue;
        const row = history(item), detail = details.get(item.bangumiId ?? 0);
        episodes?.set(item.id, item.reviewedEpisodes !== undefined ? item.reviewedEpisodes :
          detail?.episodes ?? item.releaseEpisodes ?? (row && this.isHistorical(item, row.date, now) ? row.episodes : null));
        if (adaptations && !adaptations.has(item.id)) adaptations.set(item.id, item.adaptation !== undefined
          ? item.adaptation : localAdaptation(detail?.adaptation, !!detail?.hasTags, row?.tags));
      }
      const ratingFacts = score ? this.scores.searchScores(items, details, history, now) : undefined;
      return { episodes, adaptations, ...ratingFacts };
    });
  }
  item(id: string): Anime | undefined { return this.published?.byId.get(id); }
  epoch(): string { this.catalog(); return [this.statusVersion, this.streaming.revision, this.store.revision, this.posters.revision, this.view?.at ?? -Infinity].join(':'); }
  async drain(): Promise<void> {
    do {
      await Promise.allSettled([
        this.refreshPromise, this.maintenancePromise, ...this.details.values(), ...this.creditRequests.values(),
        ...this.characterRequests.values(), this.scores.drain(), this.resources.drain(), this.posters.drain(),
      ]);
      await this.supplementTask;
      await this.resources.drain();
      await this.store.drain();
      await this.upstream.idle();
    } while (this.refreshPromise || this.maintenancePromise || this.details.size || this.creditRequests.size || this.characterRequests.size);
  }
  close(): void { this.seasonRatings.close(); this.ratingSources.close(); this.upstream.close(); if (this.db.isOpen) this.db.close(); }
  refresh(mode: 'all' | 'stale' = 'all'): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    this.statusVersion++;
    this.refreshPromise = this.performRefresh(mode).finally(() => { this.refreshPromise = null; this.statusVersion++; });
    return this.refreshPromise;
  }
  private normalizeCatalogUpdate(raw: unknown): CatalogBase {
    const duplicates: DuplicateEntries = new Map();
    const next = normalizeCatalog(raw, this.overrides.rules, duplicates, this.catalogFacts);
    checkCatalogSize(this.db, next, this.base);
    this.duplicates = duplicates;
    return next;
  }
  private sourceIsDue(source: SourceName) {
    const { fetchedAt } = this.sources[source];
    const now = this.now().getTime();
    return (!fetchedAt || now - Date.parse(fetchedAt) >= 6 * HOUR) && (this.inputs[source].retry?.at ?? 0) <= now;
  }

  // Each upstream keeps its own validators and retry budget. Reject a bad
  // response before replacing either the raw cache or the accepted input.
  private async refreshSource(source: SourceName, background: boolean) {
    const input = this.inputs[source];
    const previous = input.validators;
    const headers: Record<string, string> = {};
    if (previous?.etag) headers['if-none-match'] = previous.etag;
    if (previous?.lastModified) headers['if-modified-since'] = previous.lastModified;
    try {
      const response = await this.upstream.request(source === 'catalog' ? CATALOG_URL : CALENDAR_URL, {
        timeoutMs: 60_000, maxBytes: (source === 'catalog' ? 16 : 4) * 1024 * 1024, background, headers,
      });
      const unchanged = response.status === 304;
      const raw: unknown = unchanged ? input.raw : JSON.parse(response.bytes.toString('utf8'));
      const update = source === 'catalog'
        ? { base: unchanged && this.base ? this.base : this.normalizeCatalogUpdate(raw) }
        : { activeIds: normalizeCalendar(raw) };
      const at = this.now().toISOString();
      const validators = {
        etag: response.headers.get('etag') ?? previous?.etag,
        lastModified: response.headers.get('last-modified') ?? previous?.lastModified,
      };
      try {
        await this.store.write(source, raw, at, validators);
        this.issues.delete(`source-${source}`);
      } catch {
        this.issues.set(`source-${source}`, `来源 ${source} 已更新，但缓存未保存。`);
      }
      if (update.base) {
        this.base = update.base;
        if (!unchanged) this.rawRevision = revision(raw);
      } else this.activeIds = update.activeIds;
      this.inputs[source] = { raw, validators };
      this.sources[source] = { fetchedAt: at, error: null };
      if (source === 'calendar') this.indexPreviews();
    } catch (error) {
      this.sources[source].error = error instanceof Error ? error.message : '获取失败';
      const failures = (input.retry?.failures ?? 0) + 1;
      const delay = Math.min(60, 15 * 2 ** (failures - 1)) * 60_000;
      this.inputs[source].retry = { at: this.now().getTime() + delay, failures };
    }
    this.statusVersion++;
  }

  private async performRefresh(mode: 'all' | 'stale'): Promise<void> {
    if (this.published && !this.base) await this.loadBase();
    await this.loadArchive();
    const started = Date.now();
    const selected = sourceNames.filter(source => mode === 'all' || this.sourceIsDue(source) || source === 'catalog' && !this.base);
    await Promise.all(selected.map(source => this.refreshSource(source, mode === 'stale')));
    await this.streaming.load(this.streamingContext(), mode);
    const saved = !!this.base && await this.publish(!this.published);
    // Keep the optional cross-check off the page's refresh/polling path.
    if (saved && !this.supplementTask && this.base && this.supplementsDue()) {
      this.supplementTask = this.syncSupplements().finally(() => { this.supplementTask = undefined; });
    }
    this.options.observe?.({ event: 'refresh', mode, durationMs: Date.now() - started,
      results: selected.map(source => ({ source, ok: saved && !this.sources[source].error,
        fetchedAt: this.published?.snapshot.fetchedAt[source] ?? null })) });
  }
  private ratingMapDue() {
    const now = this.now().getTime();
    return this.options.ratingMapping && now >= this.retryRatingMapAt &&
      (!this.ratingMap || now - Date.parse(this.ratingMap.at) >= 7 * 24 * HOUR);
  }
  private supplementsDue() { return this.ratingMapDue() || this.annict.dueNow(this.now()); }
  private async syncSupplements() {
    if (this.annict.dueNow(this.now())) await this.syncAnnict();
    if (!this.ratingMapDue()) return;
    try {
      // Recheck the unaugmented catalog so prior matches never become evidence.
      const result = await fetchRatingMap(this.upstream, () => this.project(this.base!).snapshot.items, this.ratingMap);
      if (this.refreshPromise) await this.refreshPromise;
      const previous = this.ratingMap;
      this.ratingMap = { at: this.now().toISOString(), ...result };
      if (!await this.publish()) {
        this.ratingMap = previous;
        throw new Error('评分关联未保存。');
      }
      this.issues.delete('rating-map');
    } catch {
      this.retryRatingMapAt = this.now().getTime() + 6 * HOUR;
      this.issues.set('rating-map', '外站评分关联暂未更新，继续使用已有资料。');
    }
    this.statusVersion++;
  }
  private async syncAnnict() {
    try {
      const fixed = new Set(this.base!.items.map(a => a.id));
      for (const row of this.additions) fixed.add('bgm:' + row.bangumiId);
      // Auto-filled IDs are only for scoring, never evidence for catalog additions.
      const catalog = this.ratingMap ? this.project(this.base!).snapshot : this.catalog()!;
      const result = await this.annict.refresh(this.now(), catalog.items.filter(item => fixed.has(item.id)));
      if (!result) return;
      this.indexPreviews();
      if (result.failed) this.issues.set('annict', '部分补充资料暂未更新，已保留原有目录。');
      else this.issues.delete('annict');
      // A second manual refresh can still be collecting its sources.
      if (this.refreshPromise) await this.refreshPromise;
      await this.publish();
      this.options.observe?.({ event: 'catalog_supplement', ...result });
    } catch { this.issues.set('annict', '补充目录缓存未保存，已保留原有目录。'); }
    this.statusVersion++;
  }
  private streamingContext() {
    return { items: this.base?.items ?? this.published?.snapshot.items ?? [], activeIds: this.activeIds, overrides: this.overrides };
  }
  needsRefresh(): boolean {
    return sourceNames.some(source => this.sourceIsDue(source))
      || this.streaming.needsRefresh(this.streamingContext())
      || this.retryPublicationAt > 0 && this.retryPublicationAt <= this.now().getTime()
      || !!(this.base || this.published) && !this.supplementTask && this.supplementsDue();
  }
  checkRatingImports() {
    if (this.ratingSources.checkImports()) this.seasonRatings.invalidate();
  }
  cardRatingVersion(season: string) { return this.scores.cardRatingVersion(season); }
  currentCardRatings(season: string, version: number, until: number) {
    return version === this.cardRatingVersion(season) && this.now().getTime() < until;
  }

  catalogRatings(items: Anime[]) { return this.scores.catalogRatings(items); }
  cardRatings(ids: string[]) { return this.scores.cardRatings(ids); }
  ratings(id: string, wait = false) { return this.scores.ratings(id, wait); }

  private isHistorical(item: Anime, date: string, now = this.now()) {
    return !!this.published && isHistorical(item, date, this.archiveDate, this.published.snapshot, now);
  }
  private detailKey(item: Anime) {
    return 'detail-' + item.bangumiId;
  }
  private cachedDetail(item: Anime) {
    return this.resources.read<Metadata>(this.detailKey(item));
  }
  // Only use local metadata for season filters. Never trigger a full season of detail fetches.
  private readonly adaptations = new Map<string, Anime['adaptation']>();
  private readonly adaptationVersions = new Map<string, number>();
  adaptationVersion(season: string) { return this.adaptationVersions.get(season) ?? 0; }

  withAdaptations(items: Anime[]): Anime[] {
    return items.map(item => {
      if (item.adaptation !== undefined || !item.bangumiId) return item;
      if (!this.adaptations.has(item.id)) {
        const cached = this.cachedDetail(item);
        this.adaptations.set(item.id, localAdaptation(cached?.data.adaptation, !!cached?.data.tags.length, this.history(item)?.tags));
      }
      const adaptation = this.adaptations.get(item.id);
      return adaptation ? { ...item, adaptation } : item;
    });
  }

  detail(id: string, wait = false): Promise<AnimeDetail | null> {
    return shareRead(this.details, `${id}:${wait}`, () => this.loadDetail(id, wait));
  }
  async detailForView(id: string, wait: boolean): Promise<AnimeDetail | null> {
    const task = this.detail(id, wait);
    const anime = this.item(id);
    if (wait || !anime?.bangumiId || !(this.history(anime)?.summary || this.preview(id)?.images.card)) return task;
    // A slow cold lookup can continue behind an immediately usable local view.
    // The existing wait=1 confirmation joins the same ResourceCache operation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([task, new Promise<AnimeDetail>(resolve => {
        timer = setTimeout(() => resolve(this.composeDetail(anime, {
          data: null, fetchedAt: null, error: null, revalidating: true,
        })), 500);
      })]);
    } finally { clearTimeout(timer); }
  }
  private async loadDetail(id: string, wait: boolean): Promise<AnimeDetail | null> {
    const anime = this.item(id); if (!anime) return null;
    if (!anime.bangumiId) return this.composeDetail(anime, {
      data: null, fetchedAt: null, error: '缺少 Bangumi 关联，仍可查看基础信息。', revalidating: false,
    });
    const key = this.detailKey(anime);
    const result = await this.resources.get(key, `https://api.bgm.tv/v0/subjects/${anime.bangumiId}`, raw => metadata(raw, anime.bangumiId!), wait);
    if (result.data?.imageVariants && result.fetchedAt) {
      const images = bangumiPreview({ images: result.data.imageVariants })?.images;
      if (images?.card) {
        this.detailImages.delete(id);
        this.detailImages.set(id, { at: Date.parse(result.fetchedAt), images });
        if (this.detailImages.size > 256) this.detailImages.delete(this.detailImages.keys().next().value!);
      }
    }
    return this.composeDetail(anime, result, id);
  }
  private composeDetail(anime: Anime, result: ResourceValue<Metadata>, requestId?: string): AnimeDetail {
    const id = anime.id;
    const detail: AnimeDetail = {
      ...anime, summary: '', image: null, episodes: null, tags: [], staff: [], rating: null,
      ...result.data, detailFetchedAt: result.fetchedAt, detailError: result.error,
      detailFetchFailed: result.errorSource === 'upstream' || result.errorSource === 'persistence', ...(result.revalidating ? { revalidating: true } : {}),
    };
    const row = this.history(anime);
    const fact = this.catalogFacts.get(id);
    if (fact?.specials?.length) detail.specials = fact.specials;
    if (fact?.mainlandRelease && anime.type === 'movie') detail.mainlandRelease = fact.mainlandRelease;
    const duration = fact?.duration ?? row?.duration;
    if (duration && anime.type === 'movie') detail.duration = duration;
    if (row) {
      if (!detail.summary.trim()) detail.summary = row.summary;
      if (!detail.tags.length) detail.tags = row.tags;
      detail.adaptation = localAdaptation(detail.adaptation, !!result.data?.tags.length, row.tags);
      if (!result.data) detail.detailFetchedAt = this.archiveDate;
      if (this.isHistorical(anime, row.date)) detail.episodes ??= row.episodes;
    }
    const preview = this.preview(id);
    if (preview && !result.data) {
      detail.imageVariants = preview.images;
      detail.image = preview.images.hero ?? preview.images.card ?? null;
    }
    this.scores.applyToDetail(anime, detail, result, requestId);
    detail.episodes ??= anime.releaseEpisodes ?? null;
    if (anime.reviewedEpisodes !== undefined) detail.episodes = anime.reviewedEpisodes;
    if (anime.type === 'movie') detail.episodes = null;
    if (anime.adaptation !== undefined) {
      detail.adaptation = anime.adaptation;
      detail.tags = detail.tags.filter(tag => {
        const label = adaptationFromTags([tag]);
        return !label || label === anime.adaptation;
      });
    } else if (result.data && this.adaptations.get(id) !== detail.adaptation) {
      this.adaptations.set(id, detail.adaptation);
      this.adaptationVersions.set(anime.season, this.adaptationVersion(anime.season) + 1);
    }
    return detail;
  }
  credits(id: string, wait = false): Promise<AnimeCredits | null> {
    return shareRead(this.creditRequests, `${id}:${wait}`, () => this.loadCredits(id, wait));
  }
  private async loadCredits(id: string, wait: boolean): Promise<AnimeCredits | null> {
    const anime = this.item(id); if (!anime) return null;
    if (!anime.bangumiId) {
      const source = { fetchedAt: null, error: '缺少 Bangumi 关联，暂时无法获取制作与配音资料。' };
      return { staff: [], cast: [], sources: { staff: source, cast: source } };
    }
    const [detail, staff, cast] = await Promise.all([this.detail(id, wait), this.creditSource(anime.bangumiId, 'persons', normalizeStaff, wait), this.creditSource(anime.bangumiId, 'characters', normalizeCast, wait)]);
    return linkedCredits(this.db, anime.bangumiId, {
      staff: mergeStaff(staff.data, detail?.staff ?? []), cast: cast.data, sources: { staff: staff.source, cast: cast.source },
      ...(detail?.revalidating || staff.source.revalidating || cast.source.revalidating ? { revalidating: true } : {}),
    });
  }
  private async creditSource<T>(id: number, kind: 'persons' | 'characters', normalize: (value: unknown) => T[], wait = false): Promise<{ data: T[]; source: { fetchedAt: string | null; error: string | null; revalidating?: boolean } }> {
    const result = await this.resources.get(`credits-${kind}-${id}`, `https://api.bgm.tv/v0/subjects/${id}/${kind}`, normalize, wait);
    return { data: result.data ?? [], source: { fetchedAt: result.fetchedAt, error: result.error, ...(result.revalidating ? { revalidating: true } : {}) } };
  }
  characterNames(id: string, offset = 0, wait = false): Promise<CharacterNames | null> {
    return shareRead(this.characterRequests, `${id}:${offset}:${wait}`, () => this.loadCharacterNames(id, offset, wait));
  }
  private async loadCharacterNames(id: string, offset: number, wait: boolean): Promise<CharacterNames | null> {
    const anime = this.item(id); if (!anime) return null;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('角色分页位置无效');
    if (!anime.bangumiId) return { names: [], error: '缺少关联，无法补充中文角色名。' };
    const cast = await this.creditSource(anime.bangumiId, 'characters', normalizeCast, wait), visible = cast.data.slice(offset, offset + 8);
    const results = await Promise.all(visible.map(character => this.resources.get(`character-name-${character.id}`, `https://api.bgm.tv/v0/characters/${character.id}`, raw => normalizeCharacterName(raw, character.id), wait)));
    return { names: results.map((result, index) => result.data ?? { id: visible[index].id, name: visible[index].name, originalName: visible[index].name }), error: cast.source.error || (results.some(result => result.error) ? '部分中文角色名未能获取，已保留缓存或原名，可重试。' : null), ...(cast.source.revalidating || results.some(result => result.revalidating) ? { revalidating: true } : {}) };
  }
  maintainRatings() {
    return this.ratingSources.maintain(() =>
      this.refreshPromise || this.supplementTask ? undefined : this.published?.snapshot.items);
  }

  private maintenanceAt = 0;
  maintain(): Promise<void> {
    if (this.maintenancePromise) return this.maintenancePromise;
    if (Date.now() - this.maintenanceAt < 3_600_000) return Promise.resolve();
    this.maintenanceAt = Date.now();
    return this.maintenancePromise = Promise.all([this.store.maintain(), this.posters.maintain()]).then(() => { this.issues.delete('cache-maintenance'); }).finally(() => { this.maintenancePromise = null; });
  }
}
