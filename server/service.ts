import type { DatabaseSync } from 'node:sqlite';
import { linkedCredits, seasonDiscovery } from './discovery-links.js';
import { searchDiscovery } from './discovery.js';
import type { DiscoveryQuery } from '../shared/discovery.js';
import { databasePath, openDatabase, transaction, checkDatabase } from './sqlite/database.js';
import { readPublication, timedCatalog, writePublication, type Publication } from './sqlite/publication.js';
import { loadResources } from './sqlite/resources.js';
import { readBangumiRatings } from './sqlite/ratings.js';
import { checkpoints, loadArchiveSource, revision } from './sqlite/sources.js';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Anime, AnimeCredits, AnimeDetail, AppStatus, CatalogBase, CatalogSnapshot, CharacterName, CharacterNames, Overrides } from '../shared/types.js';
import { CacheStore } from './cache.js';
import { AnnictCatalog } from './annict.js';
import { bangumiPreview, trustedCover, type BangumiPreview } from './bangumi-preview.js';
import { discoveryRevision, prepareDiscovery, searchDetails } from './sqlite/discovery.js';
import { ArchiveIndex, type ArchiveRow } from './archive.js';
import { ratingTime, selectBangumiRating, type BangumiRatingSources } from './rating-policy.js';
import { readAdditions, supplementCatalog, type Addition } from './catalog-supplement.js';
import { instant, isRecord, normalizeCalendar, normalizeCatalog, parseNetworkRule, parseRule, safeUrl, type DuplicateEntries } from './normalize.js';
import { dateKey, seasonFrom, seasonLabel } from '../shared/schedule.js';
import { mergeStaff, normalizeCast, normalizeCharacterName, normalizeStaff } from './credits.js';
import { UpstreamClient } from './upstream.js';
import { ResourceCache, type ResourceValue } from './resources.js';
import { PosterError, PosterStore } from './posters.js';
import { SeasonRatingService } from './season-ratings.js';
import { adaptationFromTags } from '../shared/adaptation.js';
import { MultiRatingService, type BangumiRatingState } from './multi-ratings.js';
import { expireFilmarks, summarizeRatings, type CardRating, type RatingSummary } from '../shared/scores.js';
import { applyCatalogFact, catalogSeason, normalizeCatalogFacts } from './catalog-facts.js';
import { applyRatingMap, fetchRatingMap, type RatingMap } from './rating-map.js';
import { normalizeRatingLinks, type RatingLink } from './rating-links.js';
import { isEligibleNetwork, isMemberAdvance, STREAMING_ACCESS_POLICY } from '../shared/airing-policy.js';
import { isRelease } from '../shared/work-format.js';
import { applyStreamingSchedules, mergeStreamingRecords, normalizeStreamingData, normalizeStreamingSchedulePage, streamingPageShrank, type StreamingScheduleRecord } from './streaming-sources.js';

import { isHistorical, metadata, type Metadata } from './metadata.js';

// A newer tag set that cannot classify the original work takes precedence
// over older Archive tags, just as it does in the detail panel.
function localAdaptation(value: Anime['adaptation'], hasTags: boolean, archived?: string[]) {
  return value ?? (hasTags ? null : adaptationFromTags(archived ?? []));
}

interface Options { directory: string; now?: () => Date; fetcher?: (url: string, init?: RequestInit) => Promise<Response>; overridesPath?: string; observe?: (event: Record<string, unknown>) => void; ratings?: { malClientId?: string; aniListEnabled?: boolean }; annictAccess?: string; ratingMapping?: boolean }
const CATALOG_URL = 'https://raw.githubusercontent.com/bangumi-data/bangumi-data/master/dist/data.json';
const CALENDAR_URL = 'https://api.bgm.tv/calendar';
const HOUR = 3_600_000;
const emptyOverrides = (): Overrides => ({ version: 1, active: [], events: [], rules: [] });
type RatingDetail = Pick<AnimeDetail, 'rating' | 'detailFetchedAt' | 'detailError' | 'detailFetchFailed' | 'revalidating'> & { archiveUntil?: number };
const failedDetail = (detail: RatingDetail) => detail.detailFetchFailed ?? !!detail.detailError;
const ratingState = (detail?: RatingDetail, pending = false): BangumiRatingState => ({ rating: detail?.rating ?? null, fetchedAt: detail?.detailFetchedAt ?? null, error: detail?.detailError ?? (pending && !detail ? '评分资料仍在读取。' : null), fetchFailed: detail?.detailFetchFailed, revalidating: pending });

function readOverrides(input: unknown): Overrides {
  if (!isRecord(input) || input.version !== 1 || !Array.isArray(input.active) || !Array.isArray(input.events) || (input.rules !== undefined && !Array.isArray(input.rules))) throw new Error('人工修正格式无效');
  for (const entry of input.active) if (!isRecord(entry) || typeof entry.animeId !== 'string' || typeof entry.active !== 'boolean' || !safeUrl(entry.sourceUrl)) throw new Error('在播修正缺少作品ID、状态或来源');
  if (input.platforms !== undefined && (!Array.isArray(input.platforms) || !input.platforms.every(entry =>
    isRecord(entry) && typeof entry.animeId === 'string' && typeof entry.name === 'string' && entry.name.trim() &&
    safeUrl(entry.url) && Array.isArray(entry.regions) && entry.regions.every(region => typeof region === 'string')))) throw new Error('播放平台修正格式无效');
  for (const entry of input.events) {
    if (!isRecord(entry) || typeof entry.animeId !== 'string' || !instant(entry.at) || !['scheduled', 'cancelled'].includes(String(entry.status)) || !safeUrl(entry.sourceUrl) || (entry.originalAt !== undefined && !instant(entry.originalAt))) throw new Error('单次排期修正缺少有效时间或来源');
    if (entry.basis !== undefined && (entry.basis !== 'estimated' || entry.status !== 'scheduled')) throw new Error('单次排期依据无效');
    if (entry.releaseKind !== undefined && entry.releaseKind !== 'regular' && entry.releaseKind !== 'member-advance') throw new Error('单次排期配信类别无效');
  }
  for (const entry of (input.rules ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry.animeId !== 'string' || !safeUrl(entry.sourceUrl) || typeof entry.note !== 'string' || !(typeof entry.broadcast === 'string' || entry.dateOnly === true || entry.kind === 'broadcast' || Array.isArray(entry.candidateExclusions) && entry.candidateExclusions.length > 0)) throw new Error('周期修正缺少规则或来源');
    if (entry.kind !== undefined && !['network', 'broadcast'].includes(String(entry.kind))) throw new Error('不支持的排期修正类型');
    if (entry.releaseKind !== undefined && entry.releaseKind !== 'regular' && entry.releaseKind !== 'member-advance') throw new Error('网络配信类别无效');
    if (entry.candidateExclusions !== undefined && (!Array.isArray(entry.candidateExclusions) || !entry.candidateExclusions.length || entry.candidateExclusions.length > 32 || !entry.candidateExclusions.every(value => isRecord(value) && safeUrl(value.sourceUrl) && (value.broadcast === undefined || typeof value.broadcast === 'string' && value.broadcast.startsWith('R/') && instant(value.broadcast.split('/')[1]))))) throw new Error('网络候选排除记录无效');
    if (entry.kind === 'network' && (entry.broadcast !== undefined || !Array.isArray(entry.candidateExclusions)) && (typeof entry.broadcast !== 'string' || !instant(entry.broadcast.split('/')[1]) || typeof entry.platform !== 'string' || !entry.platform.trim())) throw new Error('网络排期修正缺少周期或平台');
    if (entry.regions !== undefined && (!Array.isArray(entry.regions) || !entry.regions.every(x => typeof x === 'string'))) throw new Error('网络地区格式无效');
    if (entry.broadcasts !== undefined && (!Array.isArray(entry.broadcasts) || entry.broadcasts.length > 14 || !entry.broadcasts.every(value => typeof value === 'string' && instant(value.split('/')[1])))) throw new Error('补充网络周期无效');
    if (entry.begin !== undefined && entry.begin !== '' && !instant(entry.begin) && !(typeof entry.begin === 'string' && /^\d{4}-\d\d-\d\d$/.test(entry.begin))) throw new Error('网络首发日期无效');
    if (entry.end !== undefined && !instant(entry.end)) throw new Error('排期结束时间格式无效');
    if (entry.catalogBegin !== undefined && !instant(entry.catalogBegin)) throw new Error('原首播时间无效');
    if (entry.resumeDate !== undefined) {
      if (!instant(entry.end)) throw new Error('暂停前必须提供本段截止时间');
      if (entry.resumeDate !== null) {
        const date = String(entry.resumeDate);
        const day = date.length === 7 ? date + '-01' : date;
        if (typeof entry.resumeDate !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))
          || !new Date(day).toISOString().startsWith(day) || date <= dateKey(String(entry.end), 'Asia/Tokyo').slice(0, date.length))
          throw new Error('复播日期须晚于本段排期结束日期');
      }
    }
    if (entry.resumeAt !== undefined && (!instant(entry.resumeAt) || dateKey(String(entry.resumeAt), 'Asia/Tokyo') !== entry.resumeDate
      || entry.kind !== 'network' || typeof entry.broadcast !== 'string' || !entry.broadcast.endsWith('/P7D') || entry.broadcasts))
      throw new Error('复播分钟必须对应已确认的周播复播日');
  }
  return input as unknown as Overrides;
}

export class AnimeService {
  private readonly store: CacheStore;
  private readonly annict: AnnictCatalog;
  private readonly archive = new ArchiveIndex();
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
  private readonly ratingDetails = new Map<string, RatingDetail>();
  private detailRatingVersion = 0;
  // A detail view may display a newer score without changing the age of its metadata.
  private readonly viewRatings = new WeakMap<AnimeDetail, RatingDetail>();
  private readonly previews = new Map<string, BangumiPreview & { at: number; imageAt: number }>();
  private readonly detailImages = new Map<string, { at: number; images: BangumiPreview['images'] }>();
  private readonly ratingMetadataPending = new Map<string, Promise<void>>();
  private catalogFacts: ReturnType<typeof normalizeCatalogFacts> = new Map();
  private readonly ratingLinks = new Map<string, RatingLink>();
  private streamingSeed: StreamingScheduleRecord[] = [];
  private readonly streamingPages = new Map<string, StreamingScheduleRecord[]>();
  private readonly streamingFetchedAt = new Map<string, string>();
  private readonly streamingRetryAt = new Map<string, number>();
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
  private readonly sourceRaw = new Map<string, unknown>();
  private readonly validators = new Map<string, { etag?: string; lastModified?: string }>();
  private readonly retries = new Map<string, { at: number; failures: number }>();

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
    this.annict = new AnnictCatalog(options.annictAccess, this.store, this.upstream);
    this.ratingSources = new MultiRatingService({
      db, upstream: this.upstream, now: this.now, ...options.ratings,
      isActive: id => this.published?.active.has(id) ?? false,
    });
    this.seasonRatings = new SeasonRatingService(async id => this.localRating(id) ?? this.fetchRating(id, true), this.now, {
      initial: items => this.cachedSeasonRatings(items),
      summary: async (id, detail) => {
        const item = this.item(id); if (!item) return null;
        return this.ratingSources.get(item, ratingState(detail, detail?.revalidating === true), false, 0, true);
      },
      revision: () => this.ratingSources.revision,
    });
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
    const calendar = this.sourceRaw.get('calendar');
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
        this.sourceRaw.set('calendar', saved.calendar);
      }
      if (saved.supplement) this.annict.restore(saved.supplement.data, saved.supplement.at);
      for (const page of saved.pages) {
        this.streamingPages.set(page.season, page.records);
        this.streamingFetchedAt.set(page.season, page.fetchedAt);
      }
      this.indexPreviews();
      const { changed } = await this.loadStreamingCaches();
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
  static async readLocalCatalog(directory: string, overridesPath: string, at: Date) {
    const service = new AnimeService({ directory, overridesPath, now: () => at,
      fetcher: async () => { throw new Error('离线导入不能访问上游。'); } }, openDatabase(':memory:'));
    try {
      await service.loadEditorial();
      await service.loadInputs();
      if (service.base && (service.issues.size || service.store.warnings.length)) throw new Error('本地来源或修正文件读取异常，请核对缓存后重新导入。');
      return service.localCatalog();
    } finally { service.close(); }
  }

  private localCatalog() {
    if (!this.base) throw new Error('缺少有效的基础目录，请先在本机完成目录更新。');
    const { snapshot, catalogWarnings } = this.project(this.base);
    const autoLinks = applyRatingMap(snapshot.items, this.ratingMap?.rows ?? [], this.ratingLinks);
    const raw = this.sourceRaw.get('calendar');
    const calendar = Array.isArray(raw) ? [{ items: raw.flatMap(group => group.items)
      .filter(item => isRecord(item) && item.type === 2 && Number.isSafeInteger(item.id) && Number(item.id) > 0)
      .map(item => ({ id: item.id, type: 2, ...bangumiPreview(item) })) }] : undefined;
    return {
      snapshot, base: this.base, archive: this.archive, previews: this.previews, calendar, rawRevision: this.rawRevision,
      additions: this.additions, annict: this.annict.snapshot, annictAt: this.annict.fetchedAt,
      ratingLinks: this.ratingLinks, ratingMap: this.ratingMap, autoLinks, catalogWarnings, editorial: this.editorial,
      duplicates: this.duplicates, streamingSeasons: new Set(this.streamingPages.keys()),
      streamingPages: this.streamingPages, streamingFetchedAt: this.streamingFetchedAt, streamingRecords: this.streamingRecords,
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
      this.ratingDetails.clear();
      this.adaptations.clear();
      this.seasonRatings.invalidate();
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
    try { this.streamingSeed = normalizeStreamingData(await read('streaming-schedules.json')).records; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.issues.set('streaming', '官方网络排期补充暂不可用。'); }
  }
  private async loadBase() {
    const duplicates: DuplicateEntries = new Map();
    const catalog = await this.store.read('catalog', raw => normalizeCatalog(raw, this.overrides.rules, duplicates));
    if (!catalog || this.rawRevision && this.published && catalog.fetchedAt !== this.published.snapshot.fetchedAt.catalog) return;
    const digest = revision(catalog.raw);
    if (this.rawRevision && digest !== this.rawRevision) return;
    this.rawRevision = digest;
    this.duplicates = duplicates;
    this.base = catalog.data;
    this.sources.catalog.fetchedAt = catalog.fetchedAt;
    this.sourceRaw.set('catalog', catalog.raw);
    if (catalog.validators) this.validators.set('catalog', catalog.validators);
  }
  private async loadCalendar() {
    const calendar = await this.store.read('calendar', normalizeCalendar);
    if (!calendar) return;
    this.activeIds = calendar.data;
    this.sources.calendar.fetchedAt = calendar.fetchedAt;
    this.sourceRaw.set('calendar', calendar.raw);
    if (calendar.validators) this.validators.set('calendar', calendar.validators);
  }
  private async loadInputs() {
    await Promise.all([this.loadBase(), this.loadCalendar(), this.annict.initialize(), this.loadArchive()]);
    this.indexPreviews();
    await this.loadStreamingCaches();
  }
  private async loadArchive() {
    if (await loadArchiveSource(this.options.directory, this.archive, this.db)) {
      this.statusVersion++;
    }
    if (this.archive.warning) this.issues.set('archive', this.archive.warning);
    else this.issues.delete('archive');
  }
  private supplementedBase(base: CatalogBase) {
    const other = [...this.additions, ...this.annict.additions.filter(item =>
      this.archive.accepts(item, this.catalogFacts.get('bgm:' + item.bangumiId)))];
    const matched = { ...base, items: base.items.filter(item => this.archive.accepts(item, this.catalogFacts.get(item.id))) };
    const historical = this.archive.additions(matched, other, this.catalogFacts, this.published?.byId);
    const added = new Set(historical.map(a => a.bangumiId));
    const result = supplementCatalog(matched, [...other, ...historical], this.ratingLinks, this.catalogFacts);
    if (this.archive.publishedAt) {
      result.items = result.items.map(a => this.archive.enrich(a, !!a.bangumiId && added.has(a.bangumiId)));
    }
    return result;
  }
  status(catalog: CatalogSnapshot | null = this.catalog()): AppStatus {
    const sources = structuredClone(this.sources);
    for (const name of ['catalog', 'calendar'] as const) sources[name].fetchedAt = this.published?.snapshot.fetchedAt[name] ?? null;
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
  private project(base: CatalogBase) {
    const at = this.now().getTime();
    const rules = new Map(this.overrides.rules?.map(rule => [rule.animeId, rule]));
    const platforms = new Map<string, Anime['platforms']>();
    for (const { animeId, ...link } of this.overrides.platforms ?? []) {
      const links = platforms.get(animeId) ?? [];
      links.push(link);
      platforms.set(animeId, links);
    }
    const streamingBase = applyStreamingSchedules(this.supplementedBase(base), this.streamingRecords, this.overrides.rules);
    const scheduled = streamingBase.items.map(anime => {
      // Announcements are evidence for a timetable, never substitutes for a series link.
      const additions = platforms.get(anime.id)?.filter(link => !anime.platforms.some(existing => existing.url === link.url ||
        existing.name === link.name && existing.regions.join() === link.regions.join()));
      if (additions?.length) anime = { ...anime, platforms: [...additions, ...anime.platforms] };
      anime = applyCatalogFact(anime, this.catalogFacts.get(anime.id));
      if (isRelease(anime)) {
        // A disc, film or standalone special does not inherit a regular
        // series slot. Keep the actual URLs and apply verified events below.
        anime = { ...anime, rule: parseRule('', '', '') };
        delete anime.networkAiring;
      }
      const override = rules.get(anime.id);
      if (!override || isMemberAdvance(override) || !override.broadcast && !override.dateOnly && override.kind !== 'broadcast') return anime;
      const item: Anime = { ...anime, rule: { ...anime.rule }, broadcastRule: { ...anime.broadcastRule }, scheduleNote: override.note, scheduleSource: override.sourceUrl };
      if (override.catalogBegin) {
        item.begin = override.catalogBegin;
        item.season = seasonFrom(item.begin);
        const original = item.broadcastRule;
        const period = original.raw.split('/')[2];
        item.broadcastRule = parseRule(period ? 'R/' + item.begin + '/' + period : '', item.begin, original.end ?? '');
      }
      if (override.resumeDate !== undefined) item.resumeDate = override.resumeDate;
      if (override.kind === 'broadcast') { item.rule = { anchor: null, frequency: 'unknown', raw: '', end: instant(override.end) }; delete item.networkAiring; }
      if (typeof override.broadcast === 'string') {
        if (override.kind === 'network') {
          // A calibration anchor without a verified premiere is not a release delay.
          item.rule = override.begin !== undefined && !instant(override.begin)
            ? parseRule(override.broadcast, '', override.end ?? '')
            : parseNetworkRule(override.broadcast, override.begin ?? override.broadcast.split('/')[1], override.end ?? '', item.begin, item.broadcastRule);
        }
        else { item.broadcastRule = parseRule(override.broadcast, item.begin, override.end ?? item.broadcastRule.end ?? ''); item.rule = { anchor: null, frequency: 'unknown', raw: '', end: null }; delete item.networkAiring; }
      }
      if (override.kind === 'network') {
        const extra = override.broadcasts?.filter(raw => raw !== override.broadcast).map(raw => parseNetworkRule(raw, raw.split('/')[1], override.end ?? '', item.begin, item.broadcastRule)) ?? [];
        if (override.resumeAt) {
          item.resumeAt = override.resumeAt;
          extra.push(parseRule('R/' + override.resumeAt + '/P7D', '', ''));
        }
        // A single announced premiere must not displace a subsequently published weekly schedule.
        if (item.rule.frequency === 'once' && !override.end && !extra.length && anime.networkAiring
          && (anime.rule.frequency === 'weekly' || anime.rule.frequency === 'daily')) {
          return { ...anime, networkAiring: { ...anime.networkAiring, begin: item.rule.anchor!, rules: [item.rule, ...(anime.networkAiring.rules ?? [anime.rule])] }, scheduleNote: override.note, scheduleSource: override.sourceUrl };
        }
        const primary = item.rule, original = [primary, ...(extra ?? [])], eligible = original.filter(rule => isEligibleNetwork(anime.id, { rule, sourceUrl: override.sourceUrl, releaseKind: override.releaseKind }, this.overrides.rules));
        if (!eligible.length) return anime;
        item.rule = eligible[0]!;
        const rules = extra.length ? eligible : undefined;
        const knownPremiere = !!override.begin && eligible.some(rule => rule.frequency === 'once' && Date.parse(rule.anchor ?? '') === Date.parse(override.begin!));
        const declaredStart = instant(override.begin);
        const removedStart = declaredStart !== null && (original.some(rule => rule.anchor === declaredStart && !eligible.includes(rule)) || !isEligibleNetwork(anime.id, { sourceUrl: override.sourceUrl, releaseKind: override.releaseKind, rule: { anchor: declaredStart, frequency: 'once', raw: `R/${declaredStart}/P0D`, end: null } }, this.overrides.rules));
        const begin = (item.rule !== primary || removedStart) && !knownPremiere ? '' : override.begin ?? (rules ?? [item.rule]).flatMap(rule => rule.anchor ? [rule.anchor] : []).sort()[0] ?? '';
        item.networkAiring = { platform: override.platform!, regions: override.regions ?? [], begin, rule: item.rule, sourceUrl: override.sourceUrl, ...(override.releaseKind ? { releaseKind: override.releaseKind } : {}), ...(rules ? { rules } : {}) };
      }
      if (override.dateOnly) { if (instant(item.begin)) item.begin = dateKey(item.begin, 'Asia/Tokyo'); item.rule = { ...item.rule, anchor: null, frequency: 'unknown', raw: '', end: instant(override.end) ?? item.rule.end }; delete item.networkAiring; }
      return item;
    });
    const items = scheduled.map(item => {
      const season = catalogSeason(item, this.catalogFacts.get(item.id));
      return season === item.season ? item : { ...item, season };
    });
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
      const ratingFacts = score ? this.ratingSources.searchScores(items, item => {
        const known = this.knownRating(item.id);
        if (known) return ratingState(known);
        const selected = this.selectRating(item, details.get(item.bangumiId ?? 0), history(item) ?? null, now);
        return { rating: selected?.rating ?? null, fetchedAt: null };
      }) : undefined;
      return { episodes, adaptations, ...ratingFacts };
    });
  }
  item(id: string): Anime | undefined { return this.published?.byId.get(id); }
  epoch(): string { this.catalog(); return [this.statusVersion, this.store.revision, this.posters.revision, this.view?.at ?? -Infinity].join(':'); }
  async drain(): Promise<void> {
    do {
      await Promise.allSettled([this.refreshPromise, this.maintenancePromise, ...this.details.values(), ...this.ratingMetadataPending.values(), ...this.creditRequests.values(), ...this.characterRequests.values(), this.seasonRatings.drain(), this.ratingSources.drain(), this.resources.drain(), this.posters.drain()]);
      await this.supplementTask; await this.resources.drain(); await this.store.drain(); await this.upstream.idle();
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
    const next = normalizeCatalog(raw, this.overrides.rules, duplicates);
    // Compare the same source after filtering and deduplication, without supplements.
    const previous = this.base?.items.length ?? Number(this.db.prepare("SELECT accepted_count FROM sync_state WHERE source='catalog'").get()?.accepted_count);
    const seriesCount = (list: Anime[]) => list.filter(a => a.type === 'tv' || a.type === 'web').length;
    const priorSeries = this.base && seriesCount(this.base.items);
    if (priorSeries && seriesCount(next.items) < priorSeries * 0.9) {
      throw new Error(`基础目录的 TV / WEB 从 ${priorSeries} 部异常减少至 ${seriesCount(next.items)} 部，已保留原目录。`);
    }
    if (previous && next.items.length < previous * 0.9) {
      throw new Error(`基础目录从 ${previous} 部异常减少至 ${next.items.length} 部，已保留原目录。`);
    }
    this.duplicates = duplicates;
    return next;
  }
  private async performRefresh(mode: 'all' | 'stale'): Promise<void> {
    if (this.published && !this.base) await this.loadBase();
    await this.loadArchive();
    const started = Date.now(), selected = (['catalog', 'calendar'] as const).filter(source => mode === 'all' || this.sourceIsDue(source) || source === 'catalog' && !this.base);
    await Promise.all(selected.map(async source => {
      try {
        const previous = this.validators.get(source), headers: Record<string, string> = {};
        if (previous?.etag) headers['if-none-match'] = previous.etag;
        if (previous?.lastModified) headers['if-modified-since'] = previous.lastModified;
        const response = await this.upstream.request(source === 'catalog' ? CATALOG_URL : CALENDAR_URL, { timeoutMs: 60_000, maxBytes: source === 'catalog' ? 16 * 1024 * 1024 : 4 * 1024 * 1024, background: mode === 'stale', headers });
        const raw = response.status === 304 ? this.sourceRaw.get(source) : JSON.parse(response.bytes.toString('utf8')) as unknown;
        const normalized = source === 'catalog'
          ? response.status === 304 && this.base ? this.base : this.normalizeCatalogUpdate(raw)
          : normalizeCalendar(raw);
        const at = this.now().toISOString(), validators = { etag: response.headers.get('etag') ?? previous?.etag, lastModified: response.headers.get('last-modified') ?? previous?.lastModified };
        try { await this.store.write(source, raw, at, validators); this.issues.delete(`source-${source}`); } catch { this.issues.set(`source-${source}`, `来源 ${source} 已更新，但缓存未保存。`); }
        if (source === 'catalog') {
          this.base = normalized as CatalogBase;
          if (response.status !== 304) this.rawRevision = revision(raw);
        } else this.activeIds = normalized as string[];
        this.sourceRaw.set(source, raw); this.validators.set(source, validators); this.retries.delete(source);
        this.sources[source] = { fetchedAt: at, error: null };
        if (source === 'calendar') this.indexPreviews();
        this.statusVersion++;
      } catch (error) {
        this.sources[source].error = error instanceof Error ? error.message : '获取失败';
        const failures = (this.retries.get(source)?.failures ?? 0) + 1;
        this.retries.set(source, { at: this.now().getTime() + Math.min(60, 15 * 2 ** (failures - 1)) * 60_000, failures }); this.statusVersion++;
      }
    }));
    const { refresh: seasons } = await this.loadStreamingCaches();
    for (const season of seasons) await this.refreshStreaming(season, mode === 'all' && season === seasons[0]);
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
  private get streamingRecords() {
    const pages = [...this.streamingPages.keys()].sort().map(season => this.streamingPages.get(season)!);
    return mergeStreamingRecords(this.streamingSeed, ...pages);
  }
  private streamingSeasons() {
    const now = this.now(), current = seasonFrom(now.toISOString());
    const [year, quarter] = current.split('-').map(Number);
    const previous = quarter === 1 ? `${year - 1}-4` : `${year}-${quarter - 1}`;
    // During the final four weeks include not-yet-active titles in the next catalog.
    const next = seasonFrom(new Date(now.getTime() + 28 * 24 * HOUR).toISOString());
    const refresh = new Set([current]), activeSeasons = new Set<string>(), active = new Set(this.activeIds);
    for (const entry of this.overrides.active) entry.active ? active.add(entry.animeId) : active.delete(entry.animeId);
    for (const item of this.base?.items ?? this.published?.snapshot.items ?? []) {
      const airing = active.has(item.id);
      if ((item.season === next && !airing) || (item.season === previous && airing)) refresh.add(item.season);
      if (airing) activeSeasons.add(item.season);
    }
    const required = new Set([...refresh, ...activeSeasons].filter(season => /^20\d{2}-[1-4]$/.test(season)));
    return { refresh: [...refresh], required };
  }
  private async loadStreamingCaches() {
    const { refresh, required } = this.streamingSeasons();
    let changed = false;
    this.store.retainStreamingSeasons(required);
    for (const season of this.streamingPages.keys()) {
      if (required.has(season)) continue;
      this.streamingPages.delete(season);
      this.streamingFetchedAt.delete(season);
      this.streamingRetryAt.delete(season);
      this.issues.delete('streaming-' + season);
      changed = true; this.statusVersion++;
    }
    await Promise.all([...required].filter(season => !this.streamingPages.has(season)).map(async season => {
      const stored = await this.store.read(`streaming-${season}`, raw => {
        const page = normalizeStreamingData(raw);
        if (page.season !== season) throw new Error('官方网络缓存季度不符');
        return page;
      });
      if (stored && streamingPageShrank(this.streamingSeed, stored.data.records)) {
        this.issues.set('streaming-' + season, '官方网络排期缓存条目异常减少，当前保留已有参考。');
        this.streamingPages.set(season, []);
        return;
      }
      this.streamingPages.set(season, stored?.data.records ?? []);
      if (!stored) return;
      this.streamingFetchedAt.set(season, stored.fetchedAt);
      changed = true; this.statusVersion++;
    }));
    return { refresh, changed };
  }
  private hasStreamingSource(season: string) {
    return !!(this.base ?? this.published?.snapshot)?.items.some(item => item.season === season && item.platforms.some(platform => /^https:\/\/(?:www\.)?video\.unext\.jp\/title\/SID\d+/.test(platform.url)));
  }
  private streamingDue(season: string) {
    const fetchedAt = this.streamingFetchedAt.get(season);
    return this.hasStreamingSource(season) && (this.streamingRetryAt.get(season) ?? 0) <= this.now().getTime() && (!fetchedAt || this.now().getTime() - Date.parse(fetchedAt) >= 24 * HOUR);
  }
  private async refreshStreaming(season: string, force: boolean) {
    const [year, quarter] = season.split('-').map(Number);
    const issue = 'streaming-' + season;
    if (force ? !this.hasStreamingSource(season) : !this.streamingDue(season)) return;
    const url = `https://www.video.unext.jp/season_anime/${['winter', 'spring', 'summer', 'autumn'][quarter - 1]}`;
    const reportFailure = (reason: string) => {
      this.streamingRetryAt.set(season, this.now().getTime() + HOUR);
      this.issues.set(issue, `U-NEXT ${seasonLabel(season)}排期${reason}，保留已有参考。`);
    };
    let problem = '暂时无法获取';
    try {
      const response = await this.upstream.request(url, { background: true, headers: { accept: 'text/html' } });
      problem = '解析失败';
      const page = normalizeStreamingSchedulePage(response.bytes.toString('utf8'), url, season);
      if (page.records === null) {
        const now = this.now(), current = seasonFrom(now.toISOString());
        const waiting = season > current && page.season === `${year - 1}-${quarter}` && !this.streamingFetchedAt.has(season);
        if (season < current || waiting) {
          // A prerelease check must not postpone the first check of the new quarter in Beijing.
          const start = Date.UTC(year, (quarter - 1) * 3, 1) - 8 * HOUR;
          const tomorrow = now.getTime() + 24 * HOUR;
          this.streamingRetryAt.set(season, waiting ? Math.min(tomorrow, start) : tomorrow);
          this.issues.delete(issue);
          return;
        }
        return reportFailure(`未更新，官网显示的是 ${seasonLabel(page.season)}`);
      }
      if (streamingPageShrank(this.streamingRecords, page.records)) return reportFailure('条目异常减少');
      const at = this.now().toISOString();
      const records = mergeStreamingRecords(this.streamingPages.get(season) ?? [], page.records);
      problem = '未能保存';
      await this.store.write(issue, { season, records }, at);
      this.streamingPages.set(season, records);
      this.streamingFetchedAt.set(season, at); this.streamingRetryAt.delete(season);
      this.issues.delete(issue);
      this.statusVersion++;
    } catch { reportFailure(problem); }
  }
  private sourceIsDue(source: 'catalog' | 'calendar') { const value = this.sources[source]; return (!value.fetchedAt || this.now().getTime() - Date.parse(value.fetchedAt) >= 6 * HOUR) && (this.retries.get(source)?.at ?? 0) <= this.now().getTime(); }
  needsRefresh(): boolean {
    const { refresh, required } = this.streamingSeasons();
    return (['catalog', 'calendar'] as const).some(source => this.sourceIsDue(source))
      || required.size !== this.streamingPages.size || [...required].some(season => !this.streamingPages.has(season))
      || refresh.some(season => this.streamingDue(season))
      || this.retryPublicationAt > 0 && this.retryPublicationAt <= this.now().getTime()
      || !!(this.base || this.published) && !this.supplementTask && this.supplementsDue();
  }
  checkRatingImports() {
    if (this.ratingSources.checkImports()) this.seasonRatings.invalidate();
  }
  get cardRatingVersion() { return this.detailRatingVersion + this.ratingSources.observationRevision; }
  currentCardRatings(version: number, until: number) {
    return version === this.cardRatingVersion && this.now().getTime() < until;
  }

  // Read the same local observations as the ranking. Never start a ranking
  // job or fetch metadata for titles the visitor has not scrolled to.
  catalogRatings(items: Anime[]) {
    const ratings: Record<string, CardRating> = {};
    let until = Infinity;
    for (const { item, id, detail, summary } of this.cachedSeasonRatings(items)) {
      const badge = this.ratingSources.cardRating(item, summary, detail?.archiveUntil);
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
      const revalidating = known.revalidating === true || pending || querying;
      // A pending Bangumi observation may yield the first score long before
      // the last rate-limited site starts. Don't postpone that confirmation.
      const delay = revalidating && !(pending && !known.count) ? this.ratingSources.confirmationDelay(item) : 0;
      // A saved answer may cross the expiry boundary while another site is still responding.
      return expireFilmarks({ ...summarizeRatings(sources), revalidating, ...(retryAfterMs ? { retryAfterMs } : {}),
        ...(delay > 0 ? { confirmAfterMs: Math.min(30_000, Math.ceil(delay) + 200) } : {}) }, this.now().getTime());
    };
    const scores = this.ratingSources.get(item, ratingState(this.knownRating(id), this.ratingMetadataPending.has(id)), confirm, Math.max(0, deadline - Date.now())).then(value => { returned = value; return value; }).finally(() => { querying = false; });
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
      : { rating: detail.rating ? { ...detail.rating } : null, detailFetchedAt: detail.detailFetchedAt, detailError: detail.detailError, detailFetchFailed: detail.detailFetchFailed, revalidating: detail.revalidating, archiveUntil: detail.archiveUntil };
    this.ratingDetails.delete(id); this.ratingDetails.set(id, value);
    while (this.ratingDetails.size > 256) this.ratingDetails.delete(this.ratingDetails.keys().next().value!);
  }
  private isHistorical(item: Anime, date: string, now = this.now()) {
    return !!this.published && isHistorical(item, date, this.archiveDate, this.published.snapshot, now);
  }
  private knownRating(id: string) {
    const known = this.ratingDetails.get(id);
    if (known?.archiveUntil && this.now().getTime() >= known.archiveUntil) {
      this.ratingDetails.delete(id);
      return;
    }
    return known;
  }
  private selectRating(item: Anime, detail?: BangumiRatingSources['detail'],
      row: Pick<ArchiveRow, 'date' | 'rating'> | null | undefined = this.history(item), now = this.now()) {
    return selectBangumiRating(now.getTime(), {
      detail, preview: this.preview(item.id),
      archive: row?.rating ? { at: this.published?.archiveAt ?? NaN, rating: row.rating, historical: this.isHistorical(item, row.date, now) } : undefined,
    });
  }
  private ratingObservation(selected: ReturnType<typeof selectBangumiRating>): RatingDetail {
    return { rating: selected?.rating ?? null, detailFetchedAt: selected ? new Date(selected.at).toISOString() : null,
      detailError: null, archiveUntil: selected?.feed === 'archive' ? selected.until : undefined };
  }
  private async fetchRating(id: string, wait = false) {
    const detail = await this.detail(id, wait);
    return detail && (this.viewRatings.get(detail) ?? detail);
  }
  // Don't fetch full details for a fresh preview or historical score. A saved
  // detail can supersede either observation, including with an explicit null.
  private localRating(id: string) {
    const item = this.item(id);
    if (!item?.bangumiId) return;
    const other = this.selectRating(item);
    if (!other || other.until <= this.now().getTime()) return;
    const cached = this.cachedDetail(item);
    const selected = this.selectRating(item, cached ? { at: ratingTime(cached.fetchedAt), rating: cached.data.rating } : undefined);
    if (selected && selected.until > this.now().getTime()) return this.ratingObservation(selected);
  }
  private detailKey(item: Anime) {
    return 'detail-' + item.bangumiId;
  }
  private cachedDetail(item: Anime) {
    return this.resources.read<Metadata>(this.detailKey(item));
  }
  private ratingMetadata(id: string): Promise<void> {
    const pending = this.ratingMetadataPending.get(id); if (pending) return pending;
    const known = this.knownRating(id);
    if (!this.item(id)?.bangumiId || known && !failedDetail(known) && !known.revalidating && known.detailFetchedAt && (known.archiveUntil || this.now().getTime() - Date.parse(known.detailFetchedAt) < 24 * HOUR)) return Promise.resolve();
    const task = (async () => {
      const local = this.localRating(id);
      if (local) { this.rememberRatingDetail(id, local); return; }
      let detail = await this.fetchRating(id);
      if (detail) this.rememberRatingDetail(id, detail);
      if (detail?.revalidating) { detail = await this.fetchRating(id, true); if (detail) this.rememberRatingDetail(id, detail); }
    })().catch(() => {
      this.rememberRatingDetail(id, { rating: null, detailFetchedAt: null, detailError: '评分资料暂不可用，可稍后重试。', detailFetchFailed: true, revalidating: false });
    }).finally(() => { this.ratingMetadataPending.delete(id); });
    this.ratingMetadataPending.set(id, task); return task;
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
    const key = `${id}:${wait}`, pending = this.details.get(key); if (pending) return pending;
    const task = this.loadDetail(id, wait).finally(() => this.details.delete(key)); this.details.set(key, task); return task;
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
    const detail = this.composeDetail(anime, result);
    const observation = this.viewRatings.get(detail)!;
    const previous = this.knownRating(id);
    if (previous?.detailFetchedAt !== observation.detailFetchedAt || previous?.rating?.score !== observation.rating?.score
        || previous?.detailError !== observation.detailError) this.detailRatingVersion++;
    this.rememberRatingDetail(id, observation);
    if (result.data && !result.revalidating && !failedDetail(observation)) this.seasonRatings.invalidate(id, observation);
    return detail;
  }
  private composeDetail(anime: Anime, result: ResourceValue<Metadata>): AnimeDetail {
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
    const selected = this.selectRating(anime, result.data && result.fetchedAt
      ? { rating: result.data.rating, at: ratingTime(result.fetchedAt) } : undefined);
    detail.rating = selected?.rating ? { ...selected.rating } : null;
    this.viewRatings.set(detail, { ...this.ratingObservation(selected),
      detailError: result.error, detailFetchFailed: detail.detailFetchFailed, revalidating: detail.revalidating });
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
    const key = `${id}:${wait}`, pending = this.creditRequests.get(key); if (pending) return pending;
    const task = this.loadCredits(id, wait).finally(() => this.creditRequests.delete(key)); this.creditRequests.set(key, task); return task;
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
    const key = `${id}:${offset}:${wait}`, existing = this.characterRequests.get(key); if (existing) return existing;
    const task = this.loadCharacterNames(id, offset, wait).finally(() => this.characterRequests.delete(key)); this.characterRequests.set(key, task); return task;
  }
  private async loadCharacterNames(id: string, offset: number, wait: boolean): Promise<CharacterNames | null> {
    const anime = this.item(id); if (!anime) return null;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('角色分页位置无效');
    if (!anime.bangumiId) return { names: [], error: '缺少关联，无法补充中文角色名。' };
    const cast = await this.creditSource(anime.bangumiId, 'characters', normalizeCast, wait), visible = cast.data.slice(offset, offset + 8);
    const results = await Promise.all(visible.map(character => this.resources.get(`character-name-${character.id}`, `https://api.bgm.tv/v0/characters/${character.id}`, raw => normalizeCharacterName(raw, character.id), wait)));
    return { names: results.map((result, index) => result.data ?? { id: visible[index].id, name: visible[index].name, originalName: visible[index].name }), error: cast.source.error || (results.some(result => result.error) ? '部分中文角色名未能获取，已保留缓存或原名，可重试。' : null), ...(cast.source.revalidating || results.some(result => result.revalidating) ? { revalidating: true } : {}) };
  }
  private maintenanceAt = 0;
  maintain(): Promise<void> {
    if (this.maintenancePromise) return this.maintenancePromise;
    if (Date.now() - this.maintenanceAt < 3_600_000) return Promise.resolve();
    this.maintenanceAt = Date.now();
    return this.maintenancePromise = Promise.all([this.store.maintain(), this.posters.maintain()]).then(() => { this.issues.delete('cache-maintenance'); }).finally(() => { this.maintenancePromise = null; });
  }
}
