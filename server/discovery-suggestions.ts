import type { Anime } from '../shared/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeSearchTitle } from '../shared/catalog-search.js';
import { discoveryTag, discoveryTags, isStaffPosition, studioPosition, type DiscoveryQuery, type Suggestion } from '../shared/discovery.js';

const listed = `JOIN external_links l ON l.provider='bangumi' AND l.external_key=CAST(c.subject_id AS TEXT)
  JOIN anime a ON a.id=l.anime_id AND a.listed=1`;

// Different IDs can even share the same original spelling. Keep ordinary
// suggestions compact and add a credited title only for ambiguous names.
function distinguishNames(db: DatabaseSync, choices: Suggestion[]) {
  const groups = new Map<string, Suggestion[]>();
  for (const item of choices) {
    if (item.kind === 'character' || item.kind === 'tag') continue;
    const key = [item.kind, item.label, item.hint].join('\n');
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const item of group) {
      const role = item.kind === 'studio' ? studioPosition : item.position;
      const work = item.kind === 'actor'
        ? db.prepare(`SELECT a.title FROM discovery_cast c ${listed}
            WHERE c.person_id=? ORDER BY c.role,a.season DESC,a.id LIMIT 1`).get(item.id)
        : db.prepare(`SELECT a.title FROM discovery_staff c ${listed}
            WHERE c.person_id=? AND (c.position=? OR c.position=? OR (? IS NULL AND c.position<>?))
            ORDER BY a.season DESC,a.id LIMIT 1`).get(item.id, role ?? null, role === 2 ? 74 : null, role ?? null, studioPosition);
      if (work) item.hint = '《' + work.title + '》';
    }
  }
}

// Keep the normalized strings only, once per published index. This avoids a
// SQLite substring scan on each keystroke just to decide whether to show more.
const nameText = new WeakMap<DatabaseSync, { revision: string; text: string }>();
function hasExtraName(db: DatabaseSync, revision: string, key: string, matched: number) {
  let index = nameText.get(db);
  if (index?.revision !== revision) {
    const row = db.prepare("SELECT group_concat(names, '') AS names FROM discovery_entity").get();
    index = { revision, text: String(row?.names ?? '') };
    nameText.set(db, index);
  }
  // Each entity wraps its aliases in newlines. Skip the entire entity so
  // a second spelling of the same person cannot create a false match.
  let offset = 0;
  while (true) {
    const hit = index.text.indexOf(key, offset);
    if (hit < 0) return false;
    if (matched-- === 0) return true;
    const end = index.text.indexOf('\n\n', hit);
    if (end < 0) return false;
    offset = end + 2;
  }
}

// Exact aliases are distinct from substrings (and from names in another field).
// Prefer a strong name match. A broad partial match must not bury title hits.
export function suggestions(db: DatabaseSync, query: DiscoveryQuery, titleCount: number, catalog: Anime[], revision: string) {
  const { q = '', kind, more } = query;
  const key = normalizeSearchTitle(q);
  const items: Suggestion[] = [];
  const size = more ? 8 : 3, start = ((more ?? 1) - 1) * size;
  const end = start + size;
  if (query.lookupRole) {
    const positions = query.lookupRole === 2 ? [2, 74] : [query.lookupRole];
    const current = JSON.stringify(catalog.map(item => item.bangumiId));
    const rows = db.prepare(`WITH credits AS (
      SELECT person_id,count(DISTINCT subject_id) AS works FROM discovery_staff
      WHERE position IN (SELECT value FROM json_each(?)) AND subject_id IN (SELECT value FROM json_each(?))
      GROUP BY person_id)
      SELECT e.id,e.name,e.original,c.works FROM credits c
      CROSS JOIN discovery_entity e ON e.kind='person' AND e.id=c.person_id
      WHERE instr(e.names,?) ORDER BY instr(e.names,?)>0 DESC, c.works DESC, e.id LIMIT ? OFFSET ?`)
      .all(JSON.stringify(positions), current, key, '\n' + key + '\n', size + 1, start);
    for (const row of rows.slice(0, size)) items.push({
      kind: 'staff', id: Number(row.id), label: String(row.name), position: query.lookupRole,
      hint: (row.name === row.original ? '' : row.original + ' · ') + row.works + ' 部',
    });
    distinguishNames(db, items);
    return { suggestions: items, hasMore: rows.length > size };
  }
  if (!key) return { suggestions: items };
  const exact = '\n' + key + '\n';
  const onlyExact = !kind && !more && key.length < 2;
  const preferTitles = !kind && !more && titleCount > size;
  let deferred = false;
  if (!kind || kind === 'tag') {
    for (const tag of discoveryTags) {
      if (tag === discoveryTag(key) || !onlyExact && !preferTitles && tag.includes(key)) {
        items.push({ kind: 'tag', id: tag, label: tag });
      } else if (preferTitles && !onlyExact && tag.includes(key)) deferred = true;
    }
  }
  if (kind !== 'tag') {
    const positions = db.prepare(`SELECT DISTINCT position FROM discovery_staff c ${listed} WHERE person_id=? ORDER BY position`);
    const actor = db.prepare(`SELECT 1 FROM discovery_cast c ${listed} WHERE person_id=? LIMIT 1`);
    const example = db.prepare(`SELECT a.title FROM discovery_cast c ${listed}
      WHERE c.character_id=? ORDER BY c.role, a.season LIMIT 1`);
    const scope = kind === 'character' ? "e.kind='character' AND" : kind === 'actor'
      ? "e.kind='person' AND EXISTS(SELECT 1 FROM discovery_cast c WHERE c.person_id=e.id) AND"
      : kind ? `e.kind='person' AND EXISTS(SELECT 1 FROM discovery_staff s WHERE s.person_id=e.id AND s.position${kind === 'studio' ? '=' : '<>'}${studioPosition}) AND` : '';
    // A work can share the first few letters with a studio or a person's surname.
    // Keep broad title searches compact. For just a few title hits we can
    // also show a short character prefix; "更多匹配" opens all identities.
    const where = onlyExact ? 't.word=?' : 't.word>=? AND t.word<?' + (preferTitles ? " AND (e.kind='person' OR t.word=?)" : '');
    const order = 'ORDER BY instr(e.names, ?) = 1 DESC, instr(e.names, ?) > 0 DESC, instr(e.names, ?) > 0 DESC, e.kind DESC, length(e.name), e.id';
    const params = onlyExact ? [key] : [key, key + '\u{10ffff}'];
    if (preferTitles && !onlyExact) params.push(key);
    const ranking = [exact, exact, '\n' + key];
    const candidates = db.prepare(`SELECT DISTINCT e.kind,e.id,e.name,e.original FROM discovery_term t
      CROSS JOIN discovery_entity e ON t.kind=e.kind AND t.id=e.id
      WHERE ${scope} ${where} ${order} LIMIT ?`).all(...params, ...ranking, end + 32);
    const preview = !onlyExact && !kind && !more && candidates.length <= size;
    const extra = preview && hasExtraName(db, revision, key, candidates.length);
    // On an empty search, resolve substring matches now. Otherwise the
    // inexpensive existence check is enough until the visitor expands names.
    const fallback = !titleCount && !candidates.length && (!!kind || extra);
    if (fallback || (more && candidates.length <= end)) {
      candidates.push(...db.prepare(`SELECT e.kind,e.id,e.name,e.original FROM discovery_entity e
        WHERE instr(names, ?) AND NOT instr(names, ?) AND ${scope} 1
        ORDER BY length(e.name),e.kind,e.id LIMIT ?`).all(key, '\n' + key, end + 32));
    } else if (extra) deferred = true;
    for (const row of candidates) {
      const id = Number(row.id), label = String(row.name);
      const hint = row.original === row.name ? undefined : String(row.original);
      if (row.kind === 'character') {
        const work = example.get(id);
        if (work) items.push({ kind: 'character', id, label, hint: '《' + work.title + '》' });
        if (items.length > end) break;
        continue;
      }
      const roles = positions.all(id).map(entry => Number(entry.position));
      if ((!kind || kind === 'studio') && roles.includes(studioPosition)) items.push({ kind: 'studio', id, label, hint });
      if ((!kind || kind === 'actor') && actor.get(id)) items.push({ kind: 'actor', id, label, hint });
      const jobs = roles.filter(isStaffPosition);
      if ((!kind || kind === 'staff') && jobs.length) items.push({ kind: 'staff', id, label, hint, positions: jobs });
      if (items.length > end) break;
    }
  }
  const page = items.slice(start, end);
  distinguishNames(db, page);
  return { suggestions: page, hasMore: deferred || items.length > end };
}
