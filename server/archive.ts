import { discoveryVersion, validateDiscovery, type DiscoveryArchive } from './discovery-archive.js';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { CatalogFact } from './catalog-facts.js';
import { isReleaseType } from './release.js';
import { seasonFrom } from '../shared/schedule.js';
import type { Anime, AnimeRating, CatalogBase } from '../shared/types.js';
import { validRating } from '../shared/ratings.js';
import { calendarDay, positive, titleKey, type Addition } from './catalog-supplement.js';
import { isRecord, parseRule } from './normalize.js';

export const ARCHIVE_FILE = 'bangumi-archive.json.gz';
export const ARCHIVE_RATING_AGE = 14 * 86_400_000;
export type ListedReleases = ReadonlyMap<string, Pick<Anime, 'type' | 'originalTitle' | 'begin'>>;
export interface ArchiveRow {
  id: number;
  name: string;
  cn: string;
  aliases: string[];
  type: Anime['type'];
  edition?: 'oad';
  recut?: boolean;
  duration?: string;
  releaseRegion?: 'JP';
  date: string;
  end: string;
  summary: string;
  episodes: number | null;
  rating: AnimeRating | null;
  tags: string[];
  include: boolean;
}
export const archiveVersion = 4;
export interface ArchiveData { version: 1 | 2 | 3 | typeof archiveVersion; digest: string; publishedAt: string; rows: ArchiveRow[]; discovery?: DiscoveryArchive }

const strings = (a: unknown) => Array.isArray(a) && a.every(s => typeof s === 'string');
const unpack = promisify(gunzip);

export function validateArchive(raw: unknown): ArchiveData {
  if (!isRecord(raw) || (raw.version !== 1 && raw.version !== 2 && raw.version !== 3 && raw.version !== archiveVersion) || typeof raw.digest !== 'string' || !/^[a-f0-9]{64}$/.test(raw.digest)
    || typeof raw.publishedAt !== 'string' || !Number.isFinite(Date.parse(raw.publishedAt))
    || !Array.isArray(raw.rows) || !raw.rows.length) throw Error('快照索引格式无效');
  const seen = new Set<number>();
  for (const r of raw.rows) {
    if (!isRecord(r) || !positive(r.id) || seen.has(r.id) || typeof r.name !== 'string' || !r.name.trim()
      || typeof r.cn !== 'string' || typeof r.summary !== 'string' || !strings(r.aliases) || !strings(r.tags)
      || (r.type !== 'tv' && r.type !== 'web' && r.type !== 'movie' && r.type !== 'ova')
      || r.recut !== undefined && r.recut !== true
      || r.edition !== undefined && (r.edition !== 'oad' || r.type !== 'ova')
      || r.duration !== undefined && (typeof r.duration !== 'string' || r.type !== 'movie')
      || typeof r.include !== 'boolean'
      || !(calendarDay(r.date) || r.date === '' && !r.include) || !(r.end === '' || calendarDay(r.end) && r.end >= r.date)
      || !(r.episodes === null || positive(r.episodes)) || !(r.rating === null || validRating(r.rating))) {
      throw Error('快照条目无效或重复');
    }
    seen.add(r.id);
  }
  return { version: raw.version, digest: raw.digest, publishedAt: raw.publishedAt, rows: raw.rows,
    ...(raw.discovery !== undefined && { discovery: validateDiscovery(raw.discovery) }) };
}

export async function readArchive(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('快照索引大小异常');
  const data = await unpack(await readFile(path), { maxOutputLength: 64 * 1024 * 1024 });
  return validateArchive(JSON.parse(data.toString('utf8')));
}

export class ArchiveIndex {
  private rows = new Map<number, ArchiveRow>();
  private modified = -1;
  private discoveryPath?: string;
  // Kept only until the service has a usable SQLite projection.
  discovery?: DiscoveryArchive;
  partial = false;
  publishedAt = '';
  digest = '';
  private version: ArchiveData['version'] = 1;
  get revision() { return this.version === 1 ? this.digest : this.version + ':' + this.digest; }
  warning = '';
  readonly titleConflicts = new Set<number>();
  readonly heldReleases = new Map<number, Pick<ArchiveRow, 'type' | 'date'>>();

  // A missing publisher file must not prevent unrelated sources from refreshing.
  // SQLite retains the normalized Archive rows already matched to the site.
  restore(raw: unknown) {
    const data = validateArchive(raw);
    this.rows = new Map(data.rows.map(row => [row.id, row]));
    this.heldReleases.clear();
    this.publishedAt = data.publishedAt;
    this.version = data.version;
    this.digest = data.digest;
    this.partial = true;
    this.discoveryPath = undefined;
    this.discovery = undefined;
    this.warning = '历史资料索引暂不可用，沿用已保存的历史资料。';
  }

  async load(directory: string, accepted?: { at: string; count: number }) {
    const path = join(directory, ARCHIVE_FILE);
    let modified = -1;
    try { modified = (await stat(path)).mtimeMs; }
    catch (error) {
      if (!this.rows.size && (error as NodeJS.ErrnoException).code === 'ENOENT' && !await stat(path + '.previous').catch(() => null)) return false;
      this.warning = '历史资料索引暂不可用，已保留现有目录。';
      if (this.rows.size) return false;
    }
    if (this.modified === modified && !this.warning) return false;
    let data: ArchiveData, source = path;
    try {
      data = await readArchive(path);
      if (this.publishedAt && Date.parse(data.publishedAt) < Date.parse(this.publishedAt)) throw Error('快照过旧');
      if (accepted && (Date.parse(data.publishedAt) < Date.parse(accepted.at) || data.rows.length < accepted.count * 0.9)) throw Error('快照过旧或不完整');
      this.warning = '';
    } catch {
      this.warning = '历史资料索引异常，已保留现有目录。';
      if (this.rows.size || accepted) return false;
      source = path + '.previous';
      try { data = await readArchive(source); } catch { return false; }
    }
    this.modified = modified;
    this.heldReleases.clear();
    this.partial = false;
    this.discovery = data.discovery;
    this.discoveryPath = data.discovery ? source : undefined;
    this.publishedAt = data.publishedAt;
    this.version = data.version;
    this.digest = data.digest;
    this.rows = new Map(data.rows.map(r => [r.id, r]));
    return true;
  }

  get discoveryVersion() { return this.discoveryPath ? discoveryVersion : undefined; }

  // A catalog remap can happen before the next weekly file arrives. Only
  // reopen the local snapshot on a revision change, never on a search.
  async discoveryForPublication() {
    if (this.discovery || !this.discoveryPath) return this.discovery;
    const data = await readArchive(this.discoveryPath).catch(() => undefined);
    return data?.digest === this.digest && data.version === this.version ? data.discovery : undefined;
  }

  get(item: Anime) { return item.bangumiId ? this.rows.get(item.bangumiId) : undefined; }
  get size() { return this.rows.size; }

  // Only the catalog may reuse the previous premiere. Keep the source row intact for SQLite and rechecks.
  retainUndatedReleases(previous: ListedReleases | undefined, facts: ReadonlyMap<string, CatalogFact>) {
    this.heldReleases.clear();
    if (!previous) return;
    for (const row of this.rows.values()) {
      if (row.date || !isReleaseType(row.type) || row.recut || !row.tags.includes('日本')) continue;
      const id = 'bgm:' + row.id, prior = previous.get(id);
      if (!prior || !isReleaseType(prior.type) || !calendarDay(prior.begin) || prior.begin > this.publishedAt.slice(0, 10)
          || prior.originalTitle.normalize('NFKC') !== row.name.normalize('NFKC') || facts.get(id)?.releaseDate) continue;
      this.heldReleases.set(row.id, { type: prior.type, date: prior.begin });
    }
  }

  accepts(item: Pick<Anime, 'type' | 'bangumiId' | 'begin'>, fact?: CatalogFact) {
    if (!isReleaseType(item.type)) return true;
    if (fact?.onlineFilm && item.type === 'movie') return true;
    const held = item.bangumiId && this.heldReleases.get(item.bangumiId);
    if (held) return held.type === item.type;
    const row = item.bangumiId ? this.rows.get(item.bangumiId) : undefined;
    if (row) return row.type === item.type && !!(fact?.releaseDate || row.date && !row.recut);
    // A new, date-confirmed listing may predate the weekly snapshot.
    return !!fact?.releaseDate || calendarDay(item.begin) && (!this.rows.size || item.begin > this.publishedAt.slice(0, 10));
  }

  // Index original names and aliases before proposing historical entries, including legacy bd: records.
  additions(base: CatalogBase, other: Addition[], facts = new Map<string, CatalogFact>(), previous?: ListedReleases): Addition[] {
    this.titleConflicts.clear();
    if (!this.rows.size) return [];
    const names = new Set<string>(), ids = new Set<number>();
    for (const a of base.items) {
      if (a.bangumiId) ids.add(a.bangumiId);
      for (const name of [a.title, a.originalTitle, ...a.aliases]) names.add(titleKey(name, a.type));
    }
    for (const row of other) {
      ids.add(row.bangumiId);
      names.add(titleKey(row.title, row.type));
    }
    const groups = new Map<string, ArchiveRow[]>();
    for (const raw of this.rows.values()) {
      const held = this.heldReleases.get(raw.id);
      const r = held ? { ...raw, ...held, include: true } : raw;
      const reviewed = isReleaseType(r.type) ? facts.get('bgm:' + r.id)?.releaseDate : undefined;
      if ((!r.include && !reviewed) || ids.has(r.id)) continue;
      const key = titleKey(r.name, r.type);
      if (!key) continue;
      const group = groups.get(key);
      if (group) group.push(r); else groups.set(key, [r]);
    }
    const additions: Addition[] = [];
    for (const [key, group] of groups) for (const r of group) {
      const fact = isReleaseType(r.type) ? facts.get('bgm:' + r.id) : undefined;
      // A later same-name candidate cannot evict an already published release.
      const prior = group.length > 1 && isReleaseType(r.type) ? previous?.get('bgm:' + r.id) : undefined;
      const retained = prior?.type === r.type && titleKey(prior.originalTitle, prior.type) === key;
      if (!fact?.distinctRelease && (group.length > 1 && !retained || names.has(key) || r.cn && names.has(titleKey(r.cn, r.type)))) {
        if (isReleaseType(r.type)) this.titleConflicts.add(r.id);
        continue;
      }
      additions.push({
        bangumiId: r.id, type: r.type, title: r.name, titleCn: r.cn, begin: fact?.releaseDate ?? r.date,
        officialSite: null, sourceUrl: 'https://bgm.tv/subject/' + r.id,
      });
    }
    return additions;
  }

  enrich(item: Anime, added: boolean): Anime {
    const row = this.get(item);
    if (!row) return item;
    const title = (item.title === item.originalTitle || isReleaseType(item.type)) && /\p{Script=Han}/u.test(row.cn) ? row.cn : item.title;
    const aliases = [...new Set([...item.aliases, row.name, row.cn, ...row.aliases].filter(Boolean))];
    const result = { ...item, title, aliases };
    if (isReleaseType(item.type)) {
      const release = this.heldReleases.get(row.id) ?? row;
      if (item.type === release.type && release.date) {
        result.begin = release.date;
        result.season = seasonFrom(release.date);
      }
      if (row.type !== item.type) return result;
      if (row.edition) result.edition = row.edition;
      if (row.releaseRegion) result.releaseRegion = row.releaseRegion;
      if (row.type === 'ova' && row.episodes) result.releaseEpisodes = row.episodes;
      return result;
    }
    // An editorial blank may mean "late night, actual calendar date unconfirmed".
    // Archive dates are used only when constructing entirely new entries.
    if (added && row.end) result.broadcastRule = parseRule('', '', row.end);
    return result;
  }
}
