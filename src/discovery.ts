import { ref, onUnmounted } from 'vue';
import { formatLabels } from '../shared/work-format';
import { adaptations, airingLabels, episodeLabels, isDiscoveryTag, isStaffPosition, kindLabels, staffRoles, type DiscoveryFilters, type StaffPosition, type Suggestion } from '../shared/discovery';

type QuickFilters = Pick<DiscoveryFilters, 'yearFrom' | 'yearTo' | 'airing' | 'type' | 'adaptation' | 'minScore' | 'episodes'>;
export interface SearchCriteria extends QuickFilters {
  hideSaved?: boolean;
  sort?: 'recent' | 'rating';
  selected?: Suggestion[];
  mainOnly?: boolean;
}

export function useFormatNotice() {
  const notice = ref('');
  let timer: number | undefined;
  function update(cleared: boolean) {
    window.clearTimeout(timer);
    notice.value = cleared ? '已移除不适用于电影的剧集条件' : '';
    if (cleared) timer = window.setTimeout(() => { notice.value = ''; }, 3500);
  }
  onUnmounted(() => window.clearTimeout(timer));
  return { notice, update };
}

export function restoreCriteria(value: SearchCriteria | undefined): SearchCriteria {
  const selected = Array.isArray(value?.selected) ? value.selected.filter(item =>
    item && typeof item.label === 'string' && Object.hasOwn(kindLabels, item.kind)
    && (item.kind === 'tag' ? isDiscoveryTag(item.id) : Number.isSafeInteger(item.id))
    && (!item.position || isStaffPosition(item.position))
    && (!item.positions || Array.isArray(item.positions) && item.positions.every(isStaffPosition))) : [];
  const safe: SearchCriteria = { selected, mainOnly: value?.mainOnly === true && selected.some(s => s.kind === 'actor') };
  if (value?.hideSaved === true) safe.hideSaved = true;
  if (value?.sort === 'recent' || value?.sort === 'rating') safe.sort = value.sort;
  if (value?.airing && Object.hasOwn(airingLabels, value.airing)) safe.airing = value.airing;
  if (value?.episodes && Object.hasOwn(episodeLabels, value.episodes)) safe.episodes = value.episodes;
  if (value?.adaptation && adaptations.includes(value.adaptation)) safe.adaptation = value.adaptation;
  if (value?.type && Object.hasOwn(formatLabels, value.type)) safe.type = value.type;
  if (safe.type === 'movie') { delete safe.airing; delete safe.episodes; }
  if (typeof value?.minScore === 'number' && value.minScore >= 0 && value.minScore <= 10) safe.minScore = value.minScore;
  for (const key of ['yearFrom', 'yearTo'] as const) {
    const year = value?.[key];
    if (year && Number.isInteger(year) && year >= 1000 && year <= 9999) safe[key] = year;
  }
  return safe;
}

export function searchFilters(criteria: SearchCriteria): DiscoveryFilters {
  const { yearFrom, yearTo, airing, type, adaptation, minScore, episodes } = criteria;
  const f: DiscoveryFilters = { yearFrom, yearTo, airing, type, adaptation, minScore, episodes };
  for (const item of criteria.selected ?? []) {
    switch (item.kind) {
      case 'studio': (f.studios ??= []).push(item.id); break;
      case 'actor': (f.actors ??= []).push(item.id); break;
      case 'character': f.character = item.id; break;
      case 'staff': f.staff = item.id; f.position = item.position; break;
      case 'tag': (f[item.exclude ? 'excludeTags' : 'includeTags'] ??= []).push(item.id); break;
    }
  }
  if (f.actors && criteria.mainOnly) f.mainOnly = true;
  return f;
}

export function setChoice(criteria: SearchCriteria, item: Suggestion, remove = false) {
  const selected = [...criteria.selected ?? []];
  const index = selected.findIndex(x => x.kind === item.kind && (x.kind === 'staff' || x.kind === 'character' || x.id === item.id));
  if (remove) {
    if (index >= 0) selected.splice(index, 1);
  } else if (index >= 0) selected[index] = item;
  else selected.push(item);
  criteria.selected = selected;
  if (!selected.some(x => x.kind === 'actor')) criteria.mainOnly = false;
}

export function positions(item: Suggestion): StaffPosition[] {
  return (item.positions ?? []).filter(p => p !== 74 || !item.positions?.includes(2));
}

export function roleSummary(item: Suggestion) {
  return item.position ? staffRoles[item.position] : positions(item).map(id => staffRoles[id]).join(' / ');
}

export function hasFilters(c: SearchCriteria) {
  return !!(c.selected?.length || c.yearFrom || c.yearTo || c.type || c.airing || c.adaptation || c.minScore !== undefined || c.episodes);
}

export function filterBadges(c: SearchCriteria) {
  const result: { label: string; key?: keyof SearchCriteria; remove: () => void }[] = [];
  for (const item of c.selected ?? []) {
    let label = item.label;
    if (item.kind === 'staff') label = (item.position ? staffRoles[item.position] : '主创') + ' · ' + label;
    if (item.kind === 'character') label = '角色 · ' + label;
    if (item.kind === 'actor') label = '声优 · ' + label;
    if (item.kind === 'tag' && item.exclude) label = '排除 · ' + label;
    result.push({ label, remove: () => setChoice(c, item, true) });
  }
  function add(key: keyof QuickFilters | 'hideSaved', label: string) {
    result.push({ label, key, remove: () => { delete c[key]; } });
  }
  if (c.yearFrom || c.yearTo) {
    const label = c.yearFrom === c.yearTo ? c.yearFrom + ' 年' : c.yearFrom && c.yearTo ? c.yearFrom + '–' + c.yearTo
      : c.yearFrom ? c.yearFrom + ' 年起' : '至 ' + c.yearTo + ' 年';
    result.push({ label, remove: () => { delete c.yearFrom; delete c.yearTo; } });
  }
  if (c.airing) add('airing', airingLabels[c.airing]);
  if (c.type) add('type', formatLabels[c.type]);
  if (c.adaptation) add('adaptation', c.adaptation);
  if (c.minScore !== undefined) add('minScore', c.minScore.toFixed(1) + ' 分及以上');
  if (c.episodes) add('episodes', episodeLabels[c.episodes]);
  if (c.hideSaved) add('hideSaved', '隐藏已收藏');
  return result;
}
