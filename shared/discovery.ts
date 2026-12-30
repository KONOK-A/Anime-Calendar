/** Bangumi animation staff positions, distinct from production committee membership. */
export const studioPosition = 67;
export const MAX_CREDIT_SELECTION = 12;
export const staffRoles = {
  2: '导演', 74: '总导演', 10: '系列构成', 8: '动画人设', 6: '音乐',
  87: '动画制片人', 54: '制片人', 1: '原作', 3: '编剧',
} as const;
export type StaffPosition = keyof typeof staffRoles;
export function isStaffPosition(value: number): value is StaffPosition {
  return Object.hasOwn(staffRoles, value);
}

export const tagGroups = {
  题材: ['奇幻', '科幻', '恋爱', '喜剧', '悬疑', '推理', '冒险', '运动', '音乐'],
  元素: ['校园', '职场', '异世界', '穿越', '机战', '偶像', '战斗'],
  风格: ['日常', '治愈', '热血', '搞笑', '青春'],
} as const;
export type DiscoveryTag = (typeof tagGroups)[keyof typeof tagGroups][number];
export const discoveryTags: readonly DiscoveryTag[] = Object.values(tagGroups).flat();
export function isDiscoveryTag(value: string): value is DiscoveryTag {
  return (discoveryTags as readonly string[]).includes(value);
}

const tagAliases = new Map<string, DiscoveryTag>([['治愈系', '治愈'], ['体育', '运动'], ['推理系', '推理']]);
export function discoveryTag(value: string): DiscoveryTag | undefined {
  return isDiscoveryTag(value) ? value : tagAliases.get(value);
}

export function matchesTags(actual: readonly string[], include: readonly string[], exclude: readonly string[]) {
  return include.every(tag => actual.includes(tag)) && !exclude.some(tag => actual.includes(tag));
}

export const airingLabels = { upcoming: '未开播', airing: '连载中', paused: '暂停', ended: '已完结', unknown: '待定' } as const;
export const episodeLabels = { short: '12 集以内', medium: '13–26 集', long: '27 集及以上' } as const;
export const adaptations = ['漫改', '小说改', '原创', '游戏改'] as const;
export interface DiscoveryFilters {
  yearFrom?: number;
  yearTo?: number;
  season?: string;
  type?: import('./work-format.js').WorkFormat;
  airing?: keyof typeof airingLabels;
  adaptation?: typeof adaptations[number];
  minScore?: number;
  episodes?: keyof typeof episodeLabels;
  studios?: number[];
  actors?: number[];
  mainOnly?: boolean;
  staff?: number;
  character?: number;
  position?: StaffPosition;
  includeTags?: DiscoveryTag[];
  excludeTags?: DiscoveryTag[];
}
export interface DiscoveryQuery {
  timezone?: import('./types.js').Timezone;
  q?: string;
  page?: number;
  kind?: Suggestion['kind'];
  lookupRole?: StaffPosition;
  more?: number;
  filters: DiscoveryFilters;
  sort?: 'rating' | 'recent';
  idsOnly?: boolean;
  pick?: string[];
}
export const kindLabels = { studio: '动画制作', actor: '声优', staff: '主创', character: '角色', tag: '题材' } as const;
export type Suggestion = {
  label: string;
  hint?: string;
  positions?: StaffPosition[];
  position?: StaffPosition;
} & ({ kind: 'studio' | 'actor' | 'staff' | 'character'; id: number } | { kind: 'tag'; id: DiscoveryTag; exclude?: boolean });

export interface SearchRatingInfo {
  singleSourceVotes?: number;
  provider?: import('./scores.js').RatingProvider;
  insufficient?: true;
}

export interface DiscoveryResult {
  available: boolean;
  /** Number of matching titles before optional filters, independent of name suggestions. */
  titleTotal?: number;
  missingScore?: number;
  missingEpisodes?: number;
  ids?: string[];
  items: (import('./catalog-search.js').CatalogSearchItem & SearchRatingInfo & { reason?: string; score?: number | null; episodes?: number | null })[];
  hasMore?: boolean;
  total: number;
  page: number;
  suggestions: Suggestion[];
}

export function discoveryParams(query: DiscoveryQuery): URLSearchParams {
  const params = new URLSearchParams({ discover: '1', page: String(query.page ?? 1) });
  if (query.timezone) params.set('timezone', query.timezone);
  if (query.idsOnly) params.set('idsOnly', '1');
  if (query.pick) for (const id of query.pick) params.append('pick', id);
  if (query.sort) params.set('sort', query.sort);
  if (query.lookupRole) params.set('position', String(query.lookupRole));
  if (query.kind) params.set('kind', query.kind);
  if (query.more) params.set('more', String(query.more));
  if (query.q) params.set('q', query.q);
  for (const [key, value] of Object.entries(query.filters)) {
    if (value === undefined || value === false || value === '') continue;
    for (const entry of Array.isArray(value) ? value : [value]) params.append(key, String(entry));
  }
  return params;
}

export interface SeasonDiscovery {
  season: string;
  available: boolean;
  works: Record<string, { tags: DiscoveryTag[]; studios: number[] }>;
  studios: { id: number; label: string; aliases?: string[] }[];
}
