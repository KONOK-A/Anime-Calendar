import type { Anime } from '../shared/types.js';
import type { Adaptation } from '../shared/adaptation.js';
import { isRecord } from './normalize.js';

interface CatalogFact {
  adaptation: Adaptation | null;
  episodes?: number | null;
  officialSite?: string;
  platforms?: Map<string, { url: string; regions?: string[] } | null>;
}

function verifiedUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('核对资料缺少来源');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('核对资料链接无效');
  return url.href;
}

export function normalizeCatalogFacts(input: unknown) {
  if (!isRecord(input) || input.version !== 1 || !Array.isArray(input.facts)) throw new Error('核对资料格式无效');
  const facts = new Map<string, CatalogFact>();
  for (const row of input.facts) {
    if (!isRecord(row) || typeof row.animeId !== 'string' || !/^(bgm:[1-9]\d*|bd:[\w-]+)$/.test(row.animeId) || facts.has(row.animeId)) throw new Error('核对资料编号无效');
    verifiedUrl(row.sourceUrl);
    if (row.adaptation !== null && (typeof row.adaptation !== 'string' || !['漫改', '小说改', '原创', '游戏改'].includes(row.adaptation))) throw new Error('原作类别无效');
    const fact: CatalogFact = { adaptation: row.adaptation as Adaptation | null };
    if (row.episodes !== undefined) {
      verifiedUrl(row.episodesSource);
      if (row.episodes !== null && (typeof row.episodes !== 'number' || !Number.isSafeInteger(row.episodes) || row.episodes < 1 || row.episodes > 99999)) throw new Error('核对集数无效');
      fact.episodes = row.episodes;
    }
    if (row.officialSite !== undefined) fact.officialSite = verifiedUrl(row.officialSite);
    if (row.platforms !== undefined) {
      if (!Array.isArray(row.platforms)) throw new Error('平台核对格式无效');
      fact.platforms = new Map();
      for (const change of row.platforms) {
        if (!isRecord(change)) throw new Error('平台链接无效');
        const from = verifiedUrl(change.from), to = change.to === null ? null : verifiedUrl(change.to);
        if (fact.platforms.has(from) || (to && new URL(to).origin !== new URL(from).origin)) throw new Error('平台替换目标无效');
        const regions = change.regions;
        if (regions !== undefined && (!Array.isArray(regions) || !regions.every(code => typeof code === 'string' && /^[A-Z]{2}$/.test(code)))) throw new Error('地区格式无效');
        fact.platforms.set(from, to === null ? null : { url: to, ...(regions ? { regions } : {}) });
      }
    }
    facts.set(row.animeId, fact);
  }
  return facts;
}

/** Keep editorial evidence server-side, separate from broadcast rules and provider identities. */
export function applyCatalogFact(item: Anime, fact?: CatalogFact): Anime {
  if (!fact) return item;
  const result = { ...item, adaptation: fact.adaptation };
  if (fact.episodes !== undefined) result.reviewedEpisodes = fact.episodes;
  if (fact.officialSite) result.officialSite = fact.officialSite;
  if (fact.platforms) {
    const changes = fact.platforms;
    result.platforms = item.platforms.flatMap(entry => {
      const replacement = changes.get(entry.url);
      return replacement === null ? [] : [replacement ? { ...entry, ...replacement } : entry];
    });
  }
  return result;
}
