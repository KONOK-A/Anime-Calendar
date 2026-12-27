import type { Anime } from '../shared/types.js';
import type { CatalogFact } from './catalog-facts.js';
import { acceptsFilmarksPage, filmarksUrl, parseFilmarksUrl, type FilmarksLink } from '../shared/filmarks.js';
import { isRecord } from './normalize.js';

interface ExternalLink { id: number; sourceUrl: string }
export interface RatingLink {
  exclude?: { mal?: number; aniList?: number };
  filmarks?: FilmarksLink;
  mal?: ExternalLink; aniList?: ExternalLink;
}
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Reviewed identities only. Resolving a score never performs a title search. */
export function normalizeRatingLinks(input: unknown): Map<string, RatingLink> {
  if (!isRecord(input) || input.version !== 1 || !Array.isArray(input.links)) throw new Error('关联格式无效');
  const links = new Map<string, RatingLink>();
  for (const entry of input.links) {
    if (!isRecord(entry) || typeof entry.animeId !== 'string' || !/^bgm:[1-9]\d*$/.test(entry.animeId) || links.has(entry.animeId)) throw new Error('评分关联条目无效');
    const link: RatingLink = {};
    if (entry.filmarks !== undefined) {
      if (!isRecord(entry.filmarks)) throw new Error('Filmarks 评分关联无效');
      const ids = entry.filmarks, film = parseFilmarksUrl(entry.sourceUrl);
      if (!film || ('movieId' in film
        ? ids.movieId !== film.movieId || 'seriesId' in ids || 'seasonId' in ids
        : ids.seriesId !== film.seriesId || ids.seasonId !== film.seasonId || 'movieId' in ids)) throw new Error('Filmarks 评分关联来源不符');
      link.filmarks = film;
    }
    for (const provider of ['mal', 'aniList'] as const) {
      if (entry[provider] === undefined) continue;
      const value = entry[provider], origin = provider === 'mal' ? 'https://myanimelist.net/anime/' : 'https://anilist.co/anime/';
      if (!isRecord(value) || !validId(value.id) || value.sourceUrl !== `${origin}${value.id}`) throw new Error('评分关联ID或来源不符');
      link[provider] = { id: value.id, sourceUrl: value.sourceUrl };
    }
    if (entry.exclude !== undefined) {
      const excluded = entry.exclude;
      if (!isRecord(excluded) || !Object.keys(excluded).length || Object.keys(excluded).some(k => k !== 'mal' && k !== 'aniList')) throw new Error('无效的评分排除记录');
      for (const provider of ['mal', 'aniList'] as const) {
        const id = excluded[provider];
        if (id === undefined) continue;
        if (!validId(id) || id === link[provider]?.id) throw new Error('评分排除编号无效或与补齐编号相同');
        (link.exclude ??= {})[provider] = id;
      }
    }
    if (!link.exclude && !link.filmarks && !link.mal && !link.aniList) throw new Error('评分关联缺少来源');
    links.set(entry.animeId, link);
  }
  return links;
}

/** A conflicting catalog ID makes the whole reviewed mapping ambiguous, including Filmarks. */
export function reviewedRatingLink(item: Pick<Anime, 'id' | 'externalIds'> & { title?: string }, links: ReadonlyMap<string, RatingLink>, warnings?: string[]): RatingLink | undefined {
  const link = links.get(item.id);
  if (!link) return;
  for (const provider of ['mal', 'aniList'] as const) {
    const current = item.externalIds?.[provider], reviewed = link[provider]?.id;
    if (current && current !== link.exclude?.[provider] && reviewed && current !== reviewed) {
      warnings?.push(`评分关联冲突：${item.title ?? item.id}（${provider}），已保留基础目录的条目，暂不补齐其他评分关联。`);
      return;
    }
  }
  return link;
}

export function applyRatingLinks(items: Anime[], links: ReadonlyMap<string, RatingLink>, warnings: string[],
  facts?: ReadonlyMap<string, CatalogFact>): Anime[] {
  return items.map(item => {
    const review = links.get(item.id);
    if (!review) return item;
    const link = reviewedRatingLink(item, links, warnings);
    const externalIds = { ...item.externalIds };
    for (const provider of ['mal', 'aniList'] as const) {
      if (review.exclude?.[provider] && externalIds[provider] === review.exclude[provider]) delete externalIds[provider];
      const id = link?.[provider]?.id;
      if (id && !externalIds[provider]) externalIds[provider] = id;
    }
    const result = { ...item };
    if (Object.keys(externalIds).length) result.externalIds = externalIds;
    else delete result.externalIds;
    if (link?.filmarks) {
      const edition = facts?.get(item.id)?.edition ?? item.edition;
      if (acceptsFilmarksPage('movieId' in link.filmarks, item.type, edition)) result.filmarksUrl = filmarksUrl(link.filmarks);
      else warnings.push(`评分关联冲突：${item.title} 的 Filmarks 类型不符，已跳过该来源。`);
    }
    return result;
  });
}
