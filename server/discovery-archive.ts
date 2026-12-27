import { discoveryTag, isDiscoveryTag, isStaffPosition, studioPosition, type DiscoveryTag } from '../shared/discovery.js';
import { positive } from './catalog-supplement.js';
import { isRecord } from './normalize.js';

export const discoveryVersion = 1;
const seriesRelations = new Set([2, 3, 4, 5, 6, 10, 11, 12]);
// The optional weekly payload stores only names, IDs and usable relationships.
export type EntityRow = [id: number, name: string, original: string, aliases: string[]];
export type TagRow = [subject: number, tag: DiscoveryTag, votes: number | null];
export interface DiscoveryArchive {
  version: typeof discoveryVersion;
  people: EntityRow[];
  characters: EntityRow[];
  staff: [subject: number, person: number, position: number][];
  cast: [subject: number, character: number, person: number, role: number, voiceType: number][];
  tags: TagRow[];
  related: [subject: number, related: number, relation: number][];
}

export function validateDiscovery(raw: unknown): DiscoveryArchive {
  const ids = (row: unknown, count: number): row is number[] =>
    Array.isArray(row) && row.length === count && row.every(positive);
  const entities = (rows: unknown) => Array.isArray(rows) && rows.length && rows.every(row =>
    Array.isArray(row) && positive(row[0]) && typeof row[1] === 'string' && row[1] &&
    typeof row[2] === 'string' && Array.isArray(row[3]) && row[3].every(name => typeof name === 'string'));
  if (!isRecord(raw) || raw.version !== discoveryVersion || !entities(raw.people) || !entities(raw.characters)
    || !Array.isArray(raw.staff) || !raw.staff.length || !raw.staff.every(row => ids(row, 3) && (row[2] === studioPosition || isStaffPosition(row[2])))
    || !Array.isArray(raw.cast) || !raw.cast.length || !raw.cast.every(row => Array.isArray(row) && row.length === 5
      && positive(row[0]) && positive(row[1]) && (row[2] === 0 || positive(row[2])) && (row[3] === 1 || row[3] === 2)
      && (row[4] === 0 || positive(row[4])))
    || !Array.isArray(raw.tags) || !raw.tags.length || !raw.tags.every(row => Array.isArray(row) && positive(row[0]) && isDiscoveryTag(row[1]) && (row[2] === null || positive(row[2])))
    || !Array.isArray(raw.related) || !raw.related.length || !raw.related.every(row => ids(row, 3) && seriesRelations.has(row[2]!))) {
    throw Error('快照关联资料不完整');
  }
  // A broken voice export would otherwise look like a valid list of silent roles.
  const data = raw as unknown as DiscoveryArchive;
  const people = new Set(data.people.map(row => row[0]));
  const characters = new Set(data.characters.map(row => row[0]));
  if (!data.cast.some(([, c, p]) => characters.has(c) && people.has(p)) ||
      !data.staff.some(([, p, role]) => role === studioPosition && people.has(p))) throw Error('快照关联资料不完整');
  return data;
}

/** Public tags win. A single personal label is not enough evidence for a filter. */
export function subjectTags(id: number, row: Record<string, unknown>): TagRow[] {
  const tags = new Map<DiscoveryTag, number | null>();
  for (const name of Array.isArray(row.meta_tags) ? row.meta_tags : []) {
    const tag = typeof name === 'string' && discoveryTag(name);
    if (tag) tags.set(tag, null);
  }
  for (const tag of Array.isArray(row.tags) ? row.tags : []) {
    if (!isRecord(tag) || typeof tag.name !== 'string' || !positive(tag.count) || tag.count < 5) continue;
    const name = discoveryTag(tag.name);
    if (!name || tags.get(name) === null) continue;
    tags.set(name, Math.max(tags.get(name) ?? 0, tag.count));
  }
  return [...tags].map(([name, votes]) => [id, name, votes]);
}

function entity(id: number, raw: Record<string, unknown>): EntityRow | null {
  if (typeof raw.name !== 'string' || !raw.name.trim()) return null;
  const box = typeof raw.infobox === 'string' ? raw.infobox : '';
  const original = raw.name.trim();
  const name = /^\|\s*(?:简体中文名|中文名)[ \t]*=[ \t]*([^\r\n{}|]+)/m.exec(box)?.[1]?.trim() || original;
  const block = /^\|[ \t]*别名[ \t]*=[ \t]*(?:\{([^}]+)\}|([^\r\n]+))/m.exec(box);
  const aliases = new Set<string>();
  function add(value: string) {
    const key = value.trim();
    if (key && key !== original && key !== name && key.length <= 96 && !/[|<>\[\]{}@]|https?:/i.test(key)) aliases.add(key);
  }
  if (block?.[2]) add(block[2]);
  for (const [, field, value] of (block?.[1] ?? '').matchAll(/\[(?:([^|\[\]\n]*)\|)?([^|\[\]\n]*)\]/g)) {
    if (field && !/^(第二中文名|英文名|日文名|纯假名|罗马字|昵称)$/.test(field.trim())) continue;
    for (const part of value.split(/[、，=]/)) add(part);
  }
  return [id, name, original, [...aliases].slice(0, 10)];
}

type ReadMember = (name: string, accept: (row: Record<string, unknown>) => void) => Promise<void>;

export async function extractDiscovery(read: ReadMember, subjects: Set<number>, tags: TagRow[]) {
  const staff: DiscoveryArchive['staff'] = [], cast: DiscoveryArchive['cast'] = [], related: DiscoveryArchive['related'] = [];
  const people = new Set<number>(), characters = new Set<number>();
  await read('subject-persons', ({ subject_id: s, person_id: p, position }) => {
    if (!positive(s) || !subjects.has(s) || !positive(p) || !positive(position) ||
        position !== studioPosition && !isStaffPosition(position)) return;
    staff.push([s, p, position]);
    people.add(p);
  });

  // A recurring character can have a different voice (or no listed voice) each season.
  const roles = new Map<number, Map<number, number>>();
  await read('subject-characters', ({ subject_id: s, character_id: c, type }) => {
    if (!positive(s) || !subjects.has(s) || !positive(c) || (type !== 1 && type !== 2)) return;
    const work = roles.get(s) ?? new Map<number, number>();
    work.set(c, type);
    roles.set(s, work);
    characters.add(c);
  });
  const voiced = new Set<string>();
  await read('person-characters', ({ subject_id: s, character_id: c, person_id: p, type }) => {
    if (!positive(s) || !positive(c) || !positive(p)) return;
    const role = roles.get(s)?.get(c);
    if (!role) return;
    people.add(p);
    cast.push([s, c, p, role, positive(type) ? type : 0]);
    voiced.add(s + ':' + c);
  });
  for (const [s, work] of roles) for (const [c, role] of work) {
    if (!voiced.has(s + ':' + c)) cast.push([s, c, 0, role, 0]);
  }
  const recuts = new Set<number>();
  await read('subject-relations', ({ subject_id: s, related_subject_id: other, relation_type: type }) => {
    if (!positive(s) || !positive(other) || s === other || !positive(type) || !seriesRelations.has(type)) return;
    // A compilation can reference a full version outside our catalog. Keep
    // that evidence even though the other work will have no public link.
    if (type === 4 && subjects.has(other)) recuts.add(other);
    if (type === 5 && subjects.has(s)) recuts.add(s);
    if (subjects.has(s) && subjects.has(other)) related.push([s, other, type]);
  });
  async function names(name: string, wanted: Set<number>) {
    const result: EntityRow[] = [];
    await read(name, raw => {
      if (!positive(raw.id) || !wanted.has(raw.id)) return;
      const row = entity(raw.id, raw);
      if (row) result.push(row);
    });
    return result;
  }
  const discovery: DiscoveryArchive = { version: discoveryVersion, people: await names('person', people), characters: await names('character', characters),
    staff, cast, tags, related };
  return { discovery, recuts };
}
