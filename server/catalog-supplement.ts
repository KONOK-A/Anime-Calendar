import { normalizeSearchTitle } from '../shared/catalog-search.js';
import { dateKey, seasonFrom } from '../shared/schedule.js';
import type { Anime, CatalogBase } from '../shared/types.js';
import { instant, isRecord, parseRule } from './normalize.js';
import { applyRatingLinks, type RatingLink } from './rating-links.js';
import type { BangumiPreview } from './bangumi-preview.js';

export interface Addition {
  bangumiId: number;
  title: string;
  titleCn: string;
  type: 'tv' | 'web';
  begin: string;
  season?: string;
  officialSite: string | null;
  sourceUrl: string;
  malId?: number;
}

export interface Candidate {
  id: number;
  title: string;
  type: 'tv' | 'web';
  season: string;
  date: string;
  site: string | null;
  mal: number | null;
  episodes: number | null;
}
export type Subject = Addition & { episodes: number | null; preview?: BangumiPreview };

export function positive(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n > 0; }
export function calendarDay(d: unknown): d is string {
  return typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
}
export function webAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    return u.origin + u.pathname;
  } catch { return null; }
}
function sameSite(a: string | null, b: string | null) {
  const key = (url: string | null) => webAddress(url)?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/(index\.html?)?$/, '');
  return !!key(a) && key(a) === key(b);
}

export function readAdditions(raw: unknown): Addition[] {
  if (!Array.isArray(raw)) throw new Error('目录补充格式无效');
  const seen = new Set<number>();
  return raw.map(item => {
    if (!isRecord(item) || !positive(item.bangumiId) || seen.has(item.bangumiId)
      || typeof item.title !== 'string' || !item.title.trim() || typeof item.titleCn !== 'string'
      || !(calendarDay(item.begin) || item.begin === '' && typeof item.season === 'string' && /^\d{4}-[1-4]$/.test(item.season))
      || (item.type !== 'tv' && item.type !== 'web')
      || (item.malId !== undefined && !positive(item.malId)) || typeof item.sourceUrl !== 'string'
      || !webAddress(item.sourceUrl)?.startsWith('https://') || (item.officialSite && !webAddress(item.officialSite))) {
      throw new Error('目录补充条目无效');
    }
    seen.add(item.bangumiId);
    return { bangumiId: item.bangumiId, title: item.title, titleCn: item.titleCn, type: item.type,
      begin: item.begin, ...(!item.begin ? { season: String(item.season) } : {}), officialSite: webAddress(item.officialSite), sourceUrl: item.sourceUrl,
      ...(item.malId ? { malId: item.malId } : {}) };
  });
}

function asAnime(row: Addition): Anime {
  return {
    id: 'bgm:' + row.bangumiId, bangumiId: row.bangumiId, originalTitle: row.title,
    title: row.titleCn || row.title, aliases: [...new Set([row.title, row.titleCn].filter(Boolean))],
    begin: row.begin, season: row.season ?? seasonFrom(row.begin), type: row.type, officialSite: row.officialSite,
    ...(row.malId ? { externalIds: { mal: row.malId } } : {}),
    // A premiere day is not a recurring streaming slot.
    platforms: [], rule: parseRule('', '', ''), broadcastRule: parseRule('', '', ''),
    sourceUrl: 'https://bgm.tv/subject/' + row.bangumiId,
  };
}

function index<T>(rows: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (!k) continue;
    const existing = groups.get(k);
    if (existing) existing.push(row); else groups.set(k, [row]);
  }
  return (k: string) => groups.get(k) ?? [];
}

// A new source cannot displace an existing work, even when it uses a legacy bd: ID.
export function supplementCatalog(base: CatalogBase, additions: Addition[], links: ReadonlyMap<string, RatingLink> = new Map()): CatalogBase {
  const warnings = [...base.warnings];
  const items = applyRatingLinks(base.items, links, warnings);
  if (!additions.length) return { items, warnings };
  const ids = new Map(items.map((a, i) => [a.id, i]));
  const titles = new Set(items.map(a => normalizeSearchTitle(a.originalTitle)));
  const mal = new Set(items.map(a => a.externalIds?.mal).filter(positive));
  for (const entry of applyRatingLinks(additions.map(asAnime), links, warnings)) {
    const key = normalizeSearchTitle(entry.originalTitle);
    const at = ids.get(entry.id), malId = entry.externalIds?.mal;
    if (at !== undefined) {
      const current = items[at];
      if (malId && !current.externalIds?.mal && !mal.has(malId) && normalizeSearchTitle(current.originalTitle) === key) {
        items[at] = { ...current, externalIds: { ...current.externalIds, mal: malId } };
        mal.add(malId);
      }
      continue;
    }
    if (titles.has(key) || malId && mal.has(malId)) continue;
    ids.set(entry.id, items.length);
    items.push(entry);
    titles.add(key);
    if (malId) mal.add(malId);
  }
  return { items, warnings };
}

export function eligibleTitle(title: string) {
  return !/(?:\b(?:PV|MV|CM|TVCM|WebCM|2DMV|3DMV)\b|(?:記念|公式|特別|新作|コラボ)(?:PV|MV|CM)|プロモーション(?:ビデオ|映像)|トレーラー|ミュージックビデオ|music video|総集編|再放送|傑作選|ベストセレクション|リマスター|ダイジェスト|振り返り|特別編集版|特番|コマーシャル|(?:広告|告知)映像)/iu.test(title.normalize('NFKC'));
}

export interface Review { id: number; issue: string; bangumiId?: number }

// The private review queue is diagnostic only. Never project provider records onto the public catalog.
export function reconcile(items: Anime[], works: Candidate[], subjects: Subject[]) {
  const known = index(items, a => normalizeSearchTitle(a.originalTitle));
  const byMal = index(items, a => String(a.externalIds?.mal ?? ''));
  const byName = index(subjects, a => normalizeSearchTitle(a.title));
  const byId = new Map(items.map(a => [a.bangumiId, a]));
  const names = index(works, a => normalizeSearchTitle(a.title));
  const mal = index(works, a => String(a.mal ?? ''));
  const review: Review[] = [], additions: Addition[] = [];
  const confirmed = new Map<number, number>();
  for (const w of works) {
    const key = normalizeSearchTitle(w.title);
    if (!key || !eligibleTitle(w.title)) continue;
    const hits = known(key), links = w.mal ? byMal(String(w.mal)) : [];
    const candidates = byName(key);
    const subject = candidates.length === 1 ? candidates[0] : undefined;
    const flag = (issue: string) => review.push({ id: w.id, issue, bangumiId: subject?.bangumiId });
    if (names(key).length > 1 || (w.mal && mal(String(w.mal)).length > 1) || hits.length > 1 || links.length > 1 || candidates.length > 1) {
      flag('ambiguous'); continue;
    }
    const current = hits[0] ?? links[0] ?? (subject && byId.get(subject.bangumiId));
    if (current && (current !== hits[0] || (links.length && links[0] !== current) ||
        (w.mal && current.externalIds?.mal && current.externalIds.mal !== w.mal) ||
        (subject && current.bangumiId !== subject.bangumiId))) {
      flag('identity'); continue;
    }
    const date = current && instant(current.begin) ? dateKey(current.begin, 'Asia/Tokyo') : current?.begin;
    const episodes = current?.reviewedEpisodes !== undefined ? current.reviewedEpisodes : subject?.episodes;
    if (w.episodes && episodes && episodes !== w.episodes) flag('episodes');
    if (date && subject && date !== subject.begin || w.date && (date || subject?.begin) && w.date !== (date || subject?.begin)) flag('date');
    if (current) {
      if (current.season !== w.season) flag('season');
      if (current.type !== w.type) flag('media');
      continue;
    }
    if (!subject) { flag('unmatched'); continue; }
    if (subject.episodes === 1 || seasonFrom(subject.begin) !== w.season || w.type !== subject.type || (w.date && w.date !== subject.begin)
        || !(sameSite(w.site, subject.officialSite) || (!w.site || !subject.officialSite) && w.date === subject.begin)) {
      flag('evidence'); continue;
    }
    const { episodes: _, preview: _preview, ...addition } = subject;
    additions.push({ ...addition, ...(w.mal ? { malId: w.mal } : {}) });
    confirmed.set(addition.bangumiId, w.id);
  }
  return { additions, review, confirmed };
}
