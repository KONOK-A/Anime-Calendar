import type { DatabaseSync } from 'node:sqlite';
import { staffOrder } from './credits.js';
import { normalizeSearchTitle } from '../shared/catalog-search.js';
import { isStaffPosition, staffRoles, studioPosition, type DiscoveryTag, type SeasonDiscovery, type Suggestion } from '../shared/discovery.js';
import type { AnimeCredits, CatalogSnapshot, CastCredit, SeriesItem, StaffCredit } from '../shared/types.js';

export function seasonDiscovery(db: DatabaseSync, snapshot: CatalogSnapshot, season: string): SeasonDiscovery {
  const available = !!db.prepare("SELECT 1 FROM sync_state WHERE source='discovery'").get();
  const result: SeasonDiscovery = { season, available, works: {}, studios: [] };
  if (!available) return result;
  const bySubject = new Map<number, SeasonDiscovery['works'][string]>();
  for (const item of snapshot.items) {
    if (item.season !== season || !item.bangumiId) continue;
    const work = { tags: [], studios: [] };
    result.works[item.id] = work;
    bySubject.set(item.bangumiId, work);
  }
  const ids = JSON.stringify([...bySubject.keys()]);
  const studios = new Map<number, SeasonDiscovery['studios'][number]>();
  for (const row of db.prepare(`SELECT s.subject_id,s.person_id,e.name,e.names FROM discovery_staff s
    JOIN discovery_entity e ON e.kind='person' AND e.id=s.person_id
    WHERE s.position=? AND s.subject_id IN (SELECT value FROM json_each(?))`).iterate(studioPosition, ids)) {
    const id = Number(row.person_id);
    if (!studios.has(id)) {
      const label = String(row.name), key = normalizeSearchTitle(label);
      const aliases = String(row.names).split('\n').filter(word => word && word !== key);
      studios.set(id, { id, label, ...(aliases.length && { aliases }) });
    }
    bySubject.get(Number(row.subject_id))!.studios.push(id);
  }
  result.studios = [...studios.values()];
  for (const row of db.prepare('SELECT subject_id,tag FROM discovery_tag WHERE subject_id IN (SELECT value FROM json_each(?))').iterate(ids)) {
    bySubject.get(Number(row.subject_id))!.tags.push(row.tag as DiscoveryTag);
  }
  return result;
}

// Labels describe the destination, relative to the currently open work.
const directions: Record<number, [SeriesItem['relation'], SeriesItem['relation']]> = {
  2: ['前传', '续集'], 3: ['续集', '前传'], 4: ['总集篇', '本篇'], 5: ['本篇', '总集篇'],
  6: ['番外', '本篇'], 12: ['本篇', '番外'], 10: ['另一版本', '另一版本'], 11: ['衍生', '本篇'],
};

function relatedWorks(db: DatabaseSync, subject: number): SeriesItem[] | undefined {
  // UNION (not UNION ALL) visits each ID once, including reciprocal and cyclic links.
  const listed = (column: 'subject_id' | 'related_id') => `
    JOIN external_links link ON link.provider='bangumi' AND link.external_key=CAST(r.${column} AS TEXT)
    JOIN anime target ON target.id=link.anime_id AND target.listed=1`;
  const rows = db.prepare(`WITH RECURSIVE series(id) AS (
    VALUES (CAST(? AS INTEGER))
    UNION SELECT r.related_id FROM series JOIN discovery_related r ON r.subject_id=series.id AND r.relation IN (2,3) ${listed('related_id')}
    UNION SELECT r.subject_id FROM series JOIN discovery_related r ON r.related_id=series.id AND r.relation IN (2,3) ${listed('subject_id')}
  ), direct(id, relation, reversed) AS (
    SELECT related_id,relation,0 FROM discovery_related WHERE subject_id=?
    UNION ALL SELECT subject_id,relation,1 FROM discovery_related WHERE related_id=?
  ), works(id) AS (SELECT id FROM series UNION SELECT id FROM direct)
    SELECT p.public_id,a.title,a.season,a.type,json_extract(a.extra_json,'$.edition') AS edition,r.relation,r.reversed
    FROM works JOIN external_links l ON l.provider='bangumi' AND l.external_key=CAST(works.id AS TEXT)
    JOIN anime a ON a.id=l.anime_id AND a.listed=1
    JOIN public_ids p ON p.anime_id=a.id AND p.main=1
    LEFT JOIN direct r ON r.id=works.id
    ORDER BY a.season, a.begin_raw, p.public_id`).all(subject, subject, subject);
  // Both 番外 (6) and 衍生 (11) point back to 本篇 (12). Use the
  // reverse-only 番外 fallback only if no explicit 衍生 link exists.
  const spinoffs = new Set(rows.filter(row => row.relation === 11 && !row.reversed).map(row => row.public_id));
  const unique = new Map<string, SeriesItem>();
  for (const row of rows) {
    if (row.reversed && row.relation === 12 && spinoffs.has(row.public_id)) continue;
    const id = String(row.public_id);
    const relation = directions[Number(row.relation)]?.[row.reversed ? 1 : 0];
    const existing = unique.get(id);
    if (existing) {
      if (existing.relation !== relation) delete existing.relation;
    } else {
      unique.set(id, { id, title: String(row.title), season: String(row.season), relation,
        type: row.type as SeriesItem['type'], ...(row.edition && { edition: row.edition as SeriesItem['edition'] }) });
    }
  }
  if (unique.size > 1) return [...unique.values()];
}

// Add links only to identities confirmed on this specific work. Keep live credit
// order, spelling, and characters outside the local index as they were.
export function linkedCredits(db: DatabaseSync, subject: number, credits: AnimeCredits): AnimeCredits {
  if (!db.prepare("SELECT 1 FROM sync_state WHERE source='discovery'").get()) return credits;
  type StaffLink = Suggestion & { kind: 'studio' | 'staff' };
  const staff = new Map<string, { names: string; choice: StaffLink }[]>();
  for (const row of db.prepare(`SELECT s.person_id,s.position,e.name,e.names FROM discovery_staff s
    JOIN discovery_entity e ON e.kind='person' AND e.id=s.person_id WHERE s.subject_id=?`).iterate(subject)) {
    const position = Number(row.position);
    const role = position === studioPosition ? '动画制作' : isStaffPosition(position) ? staffRoles[position] : '';
    if (!role) continue;
    const group = staff.get(role) ?? [];
    const choice: StaffLink = { kind: position === studioPosition ? 'studio' : 'staff', id: Number(row.person_id),
      label: String(row.name), position: isStaffPosition(position) ? position : undefined };
    group.push({ names: String(row.names), choice });
    staff.set(role, group);
  }
  const entries = new Map(credits.staff.map(entry => [entry.role, entry]));
  for (const [role, group] of staff) {
    const entry: StaffCredit = entries.get(role) ?? { role, names: [] };
    const names = [...entry.names];
    const links = names.map((name, index) => {
      const id = entry.personIds?.[index];
      if (id != null) return group.find(value => value.choice.id === id)?.choice ?? null;
      const key = '\n' + normalizeSearchTitle(name) + '\n';
      const found = group.filter(value => value.names.includes(key));
      return found.length === 1 ? found[0].choice : null;
    });
    // Do not mix in older names when a credit changed or is ambiguous.
    if (links.every(link => link !== null)) {
      const known = new Set(links.map(link => link.id));
      for (const { choice } of group) {
        if (known.has(choice.id)) continue;
        names.push(choice.label);
        links.push(choice);
      }
      entries.set(role, { role, names, links, personIds: links.map(link => link.id) });
    } else {
      entries.set(role, { ...entry, links });
    }
  }
  const cast = new Map<number, CastCredit>();
  const actorOriginal = new Map<number, string>();
  for (const row of db.prepare(`SELECT c.character_id,c.person_id,c.role,ch.name,ch.original,p.name AS actor,p.original AS actor_original
    FROM discovery_cast c JOIN discovery_entity ch ON ch.kind='character' AND ch.id=c.character_id
    LEFT JOIN discovery_entity p ON p.kind='person' AND p.id=c.person_id
    WHERE c.subject_id=? ORDER BY c.role,c.character_id,c.voice_type`).iterate(subject)) {
    const id = Number(row.character_id);
    const character: CastCredit = cast.get(id) ?? { id, linked: true, name: String(row.name), originalName: String(row.original),
      relation: row.role === 1 ? '主角' : '配角', actors: [] };
    if (row.actor && !character.actors.some(actor => actor.id === row.person_id)) {
      if (row.actor !== row.actor_original) actorOriginal.set(Number(row.person_id), String(row.actor_original));
      character.actors.push({ id: Number(row.person_id), name: String(row.actor), linked: true });
    }
    cast.set(id, character);
  }
  const roles = credits.cast.map(character => {
    const match = cast.get(character.id);
    if (!match) return character;
    cast.delete(character.id);
    const name = match.name === match.originalName ? character.name : match.name;
    const remaining = new Map(match.actors.map(actor => [actor.id, actor]));
    const actors = character.actors.map(actor => {
      const same = remaining.get(actor.id);
      if (!same) return actor;
      remaining.delete(actor.id);
      return { ...actor, linked: true, ...(actor.name === actorOriginal.get(actor.id) && { label: same.name }) };
    });
    // A new actor may be a replacement. Only fill empty or confirmed partial lists.
    if (actors.every(actor => actor.linked)) actors.push(...remaining.values());
    return { ...character, linked: true, name, originalName: character.originalName ?? character.name, actors };
  });
  // Character-name requests page through the live list by offset. Keep it intact.
  roles.push(...cast.values());
  const tags = db.prepare('SELECT tag FROM discovery_tag WHERE subject_id=?').all(subject).map(row => row.tag as DiscoveryTag);
  return { ...credits, staff: [...entries.values()].sort(staffOrder), tags, series: relatedWorks(db, subject), cast: roles };
}
