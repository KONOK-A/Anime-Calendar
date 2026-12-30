import { byRating } from '../shared/ratings.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Anime, CatalogSnapshot, Timezone } from '../shared/types.js';
import { normalizeSearchTitle, SEARCH_PAGE_SIZE, SEARCH_QUERY_LIMIT } from '../shared/catalog-search.js';
import { suggestions } from './discovery-suggestions.js';
import { getAiringStatus, premiereDate } from '../shared/schedule.js';
import { adaptations, airingLabels, discoveryTags, episodeLabels, isDiscoveryTag, isStaffPosition, kindLabels, MAX_CREDIT_SELECTION, staffRoles, studioPosition, type DiscoveryFilters, type DiscoveryQuery, type DiscoveryResult, type SearchRatingInfo, type Suggestion } from '../shared/discovery.js';
import { formatLabels, supportsAiringFilter, workFormat, type WorkFormat } from '../shared/work-format.js';
import { matchingTitles, searchItem } from './catalog-search.js';

const allowed = new Set(['discover', 'q', 'page', 'studios', 'character', 'actors', 'mainOnly', 'staff', 'position', 'includeTags', 'excludeTags', 'kind', 'more',
  'yearFrom', 'yearTo', 'season', 'type', 'airing', 'adaptation', 'minScore', 'episodes', 'sort', 'timezone', 'idsOnly', 'pick']);
function invalid(): never { throw Error('搜索条件无效'); }

export function parseDiscoveryQuery(input: Record<string, unknown>): DiscoveryQuery {
  if (input.discover !== '1' || Object.keys(input).some(k => !allowed.has(k))) invalid();
  function scalar(key: string) {
    const value = input[key];
    return value === undefined ? '' : typeof value === 'string' ? value : invalid();
  }
  function list(key: string, max = SEARCH_PAGE_SIZE): string[] {
    const value = input[key];
    if (value === undefined) return [];
    const values = Array.isArray(value) ? value : [value];
    if (values.length > max || !values.every(v => typeof v === 'string')) invalid();
    return [...new Set<string>(values)];
  }
  const id = (v: string) => /^[1-9]\d{0,9}$/.test(v) ? Number(v) : invalid();
  const q = scalar('q'), page = input.page === undefined ? '1' : scalar('page');
  if (q.length > SEARCH_QUERY_LIMIT || !/^[1-9]\d{0,4}$/.test(page)) invalid();
  const kind = scalar('kind') as Suggestion['kind'] | '';
  if (kind && !Object.hasOwn(kindLabels, kind)) invalid();
  const more = input.more === undefined ? undefined : id(scalar('more'));
  if (more && more > 9999) invalid();
  const tag = (value: string) => isDiscoveryTag(value) ? value : invalid();
  const filters: DiscoveryFilters = {
    studios: list('studios', MAX_CREDIT_SELECTION).map(id), actors: list('actors', MAX_CREDIT_SELECTION).map(id),
    includeTags: list('includeTags', discoveryTags.length).map(tag), excludeTags: list('excludeTags', discoveryTags.length).map(tag),
  };
  if (input.character !== undefined) filters.character = id(scalar('character'));
  if (input.staff !== undefined) filters.staff = id(scalar('staff'));
  let lookupRole;
  if (input.position !== undefined) {
    const position = id(scalar('position'));
    if (!isStaffPosition(position)) invalid();
    if (filters.staff) filters.position = position;
    else if (kind === 'staff') lookupRole = position;
    else invalid();
  }
  if (input.mainOnly !== undefined) {
    if (scalar('mainOnly') !== 'true' || !filters.actors?.length) invalid();
    filters.mainOnly = true;
  }
  function choice<T extends string>(key: string, options: readonly T[]): T | undefined {
    if (input[key] === undefined) return;
    const value = scalar(key) as T;
    return options.includes(value) ? value : invalid();
  }
  const year = (key: string) => input[key] === undefined ? undefined : /^[1-9]\d{3}$/.test(scalar(key)) ? Number(scalar(key)) : invalid();
  filters.yearFrom = year('yearFrom');
  filters.yearTo = year('yearTo');
  if (filters.yearFrom && filters.yearTo && filters.yearFrom > filters.yearTo) invalid();
  if (input.season !== undefined) filters.season = /^[1-9]\d{3}-[1-4]$/.test(scalar('season')) ? scalar('season') : invalid();
  filters.type = choice('type', Object.keys(formatLabels) as WorkFormat[]);
  filters.airing = choice('airing', Object.keys(airingLabels) as (keyof typeof airingLabels)[]);
  filters.adaptation = choice('adaptation', adaptations);
  filters.episodes = choice('episodes', Object.keys(episodeLabels) as (keyof typeof episodeLabels)[]);
  if (input.minScore !== undefined) {
    const score = scalar('minScore');
    if (!/^(?:[0-9](?:\.\d)?|10(?:\.0)?)$/.test(score)) invalid();
    filters.minScore = Number(score);
  }
  const sort = choice('sort', ['recent', 'rating'] as const);
  const timezone = choice('timezone', ['Asia/Shanghai', 'Asia/Tokyo'] as const);
  const idsOnly = choice('idsOnly', ['1']) === '1';
  const pick = list('pick');
  if (pick.length && (idsOnly || !pick.every(s => /^(?:bgm:[1-9]\d*|bd:[\w-]+)$/.test(s) && s.length <= 120))) invalid();
  if (!lookupRole && !normalizeSearchTitle(q) && !Object.values(filters).some(v => Array.isArray(v) ? v.length > 0 : v !== undefined)) invalid();
  return { q, page: Number(page), filters, lookupRole, kind: kind || undefined, more, sort, timezone, idsOnly, pick };
}

function hasRelationships(f: DiscoveryFilters) {
  return f.studios?.length || f.actors?.length || f.staff || f.character || f.includeTags?.length || f.excludeTags?.length;
}

function matchingCredits(db: DatabaseSync, works: Anime[], f: DiscoveryFilters) {
  const include: Set<number>[] = [];
  const exclude = new Set<number>();
  const reasons = new Map<number, string>();
  if (f.studios?.length) {
    const byStudio = db.prepare(`SELECT s.subject_id,p.name FROM discovery_staff s JOIN discovery_entity p
      ON p.kind='person' AND p.id=s.person_id WHERE s.person_id=? AND s.position=?`);
    const ids = new Set<number>();
    for (const studio of f.studios) for (const row of byStudio.iterate(studio, studioPosition)) {
      const id = Number(row.subject_id);
      if (!f.character && !f.actors?.length && !f.staff) {
        reasons.set(id, (ids.has(id) ? reasons.get(id) + '、' : '动画制作 · ') + row.name);
      }
      ids.add(id);
    }
    include.push(ids);
  }
  if (f.character && !f.actors?.length) {
    const roles = db.prepare(`SELECT c.subject_id,c.role,ch.name FROM discovery_cast c JOIN discovery_entity ch
      ON ch.kind='character' AND ch.id=c.character_id WHERE c.character_id=?`).all(f.character);
    include.push(new Set(roles.map(row => Number(row.subject_id))));
    for (const row of roles) reasons.set(Number(row.subject_id), row.name + (row.role === 1 ? ' · 主角' : ' · 配角'));
  }
  if (f.actors?.length) {
    const byActor = db.prepare(`SELECT c.subject_id,c.character_id,c.role,p.name AS actor,ch.name AS character
      FROM discovery_cast c JOIN discovery_entity p ON p.kind='person' AND c.person_id=p.id
      JOIN discovery_entity ch ON ch.kind='character' AND c.character_id=ch.id
      WHERE c.person_id=? ORDER BY c.role, c.character_id`);
    for (const actor of f.actors) {
      const ids = new Set<number>();
      for (const row of byActor.iterate(actor)) {
        if (f.character && row.character_id !== f.character) continue;
        if (f.mainOnly && row.role !== 1) continue;
        const id = Number(row.subject_id);
        if (ids.has(id)) continue;
        ids.add(id);
        const text = row.actor + ' 饰 ' + row.character;
        const reason = f.actors.length > 1 ? text : text + (row.role === 1 ? ' · 主角' : ' · 配角');
        reasons.set(id, reasons.has(id) ? reasons.get(id) + ' / ' + reason : reason);
      }
      include.push(ids);
    }
  }
  if (f.staff) {
    const ids = new Set<number>();
    for (const row of db.prepare(`SELECT s.subject_id,s.position,e.name FROM discovery_staff s
      JOIN discovery_entity e ON e.kind='person' AND s.person_id=e.id WHERE s.person_id=? ORDER BY s.position`).iterate(f.staff)) {
      const position = Number(row.position);
      if (!isStaffPosition(position) || f.position && position !== f.position && !(f.position === 2 && position === 74)) continue;
      const id = Number(row.subject_id);
      ids.add(id);
      if (!reasons.has(id)) reasons.set(id, staffRoles[position] + ' · ' + row.name);
    }
    include.push(ids);
  }
  const byTag = db.prepare('SELECT subject_id FROM discovery_tag WHERE tag=?');
  for (const tag of f.includeTags ?? []) include.push(new Set(byTag.all(tag).map(row => Number(row.subject_id))));
  for (const tag of f.excludeTags ?? []) for (const row of byTag.iterate(tag)) exclude.add(Number(row.subject_id));
  const matched = works.filter(item => (!include.length || item.bangumiId && include.every(ids => ids.has(item.bangumiId!)))
    && (!item.bangumiId || !exclude.has(item.bangumiId)));
  return { matched, reasons };
}

export interface SearchFacts {
  scores?: ReadonlyMap<string, number | null>;
  ratingInfo?: ReadonlyMap<string, SearchRatingInfo>;
  episodes?: ReadonlyMap<string, number | null>;
  adaptations?: ReadonlyMap<string, DiscoveryFilters['adaptation'] | null>;
}

// Published items are immutable. Reuse each formatted calendar day across
// result pages and filter changes. A new publication gets new item objects.
const premiereDays: Record<Timezone, WeakMap<Anime, string>> = {
  'Asia/Shanghai': new WeakMap(), 'Asia/Tokyo': new WeakMap(),
};
function searchDay(item: Anime, events: CatalogSnapshot['overrides']['events'], zone: Timezone = 'Asia/Shanghai') {
  const days = premiereDays[zone];
  let day = days.get(item);
  if (day === undefined) {
    day = premiereDate(item, zone, events);
    days.set(item, day);
  }
  return day;
}

export function searchDiscovery(db: DatabaseSync, snapshot: CatalogSnapshot, query: DiscoveryQuery,
    now: string, facts: (items: Anime[], score: boolean) => SearchFacts): DiscoveryResult {
  const { q = '', filters: f, page = 1, sort } = query;
  const revision = db.prepare("SELECT revision FROM sync_state WHERE source='discovery'").get()?.revision;
  const available = typeof revision === 'string';
  const result: DiscoveryResult = { available, items: [], total: 0, page: 1, suggestions: [] };
  if (hasRelationships(f) && !available) return result;
  let rows = snapshot.items;
  let reasons: Map<number, string> | undefined;
  if (query.lookupRole) return available ? { ...result, ...suggestions(db, query, 0, snapshot.items, revision) } : result;
  if (q) {
    rows = matchingTitles(rows, q);
    result.titleTotal = rows.length;
    if (available && page === 1) Object.assign(result, suggestions(db, query, rows.length, snapshot.items, revision));
  }
  if (hasRelationships(f)) {
    const credits = matchingCredits(db, rows, f);
    rows = credits.matched;
    reasons = credits.reasons;
  }
  if (f.yearFrom || f.yearTo || f.season || f.type || f.airing || f.episodes) rows = rows.filter(item => {
    const year = Number(item.season.slice(0, 4));
    return (!f.yearFrom || year >= f.yearFrom) && (!f.yearTo || year <= f.yearTo)
      && (!f.season || item.season === f.season) && (!f.type || workFormat(item) === f.type)
      && (!f.episodes || item.type !== 'movie')
      && (!f.airing || supportsAiringFilter(item) && getAiringStatus(item, snapshot, now) === f.airing);
  });
  const needsScore = sort === 'rating' || f.minScore !== undefined;
  const { scores, ratingInfo, episodes, adaptations } = needsScore || f.episodes || f.adaptation ? facts(rows, needsScore) : {} as SearchFacts;
  if (f.episodes || f.minScore !== undefined || f.adaptation) rows = rows.filter(item => {
    if (f.adaptation && adaptations?.get(item.id) !== f.adaptation) return false;
    const score = scores?.get(item.id), count = episodes?.get(item.id);
    if (f.minScore !== undefined && score != null && score < f.minScore) return false;
    if (f.episodes && count && f.episodes !== (count <= 12 ? 'short' : count <= 26 ? 'medium' : 'long')) return false;
    // Only disclose unknowns if the other known conditions would let this work through.
    const missingScore = f.minScore !== undefined && score == null;
    const missingEpisodes = !!f.episodes && !count;
    if (missingScore) result.missingScore = (result.missingScore ?? 0) + 1;
    if (missingEpisodes) result.missingEpisodes = (result.missingEpisodes ?? 0) + 1;
    return !missingScore && !missingEpisodes;
  });
  if (sort || !q) {
    const ranked = rows.map(item => ({ item, date: searchDay(item, snapshot.overrides.events, query.timezone),
      score: sort === 'rating' ? scores?.get(item.id) ?? -1 : 0 }));
    ranked.sort(sort === 'rating' ? byRating : (a, b) => b.date.localeCompare(a.date) || a.item.id.localeCompare(b.item.id));
    rows = ranked.map(entry => entry.item);
  }
  result.total = rows.length;
  result.page = Math.max(1, Math.min(page, Math.ceil(rows.length / SEARCH_PAGE_SIZE)));
  if (query.idsOnly) return { ...result, ids: rows.map(item => item.id) };
  const start = (result.page - 1) * SEARCH_PAGE_SIZE;
  const slice = query.pick?.length ? rows.filter(item => query.pick!.includes(item.id)) : rows.slice(start, start + SEARCH_PAGE_SIZE);
  result.items = slice.map(item => ({
    ...searchItem(item), reason: item.bangumiId ? reasons?.get(item.bangumiId) : undefined,
    score: scores?.get(item.id), ...ratingInfo?.get(item.id), episodes: episodes?.get(item.id),
  }));
  return result;
}
