import { calendarDay } from './release.js';
import { dateKey, seasonFrom } from '../shared/schedule.js';
import { isRelease } from '../shared/work-format.js';
import type { Anime, SpecialEpisode } from '../shared/types.js';
import type { Adaptation } from '../shared/adaptation.js';
import { isRecord, parseRule } from './normalize.js';

export interface CatalogFact {
  adaptation?: Adaptation | null;
  edition?: Anime['edition'];
  releaseDate?: string;
  singleBatch?: true;
  season?: string;
  distinctRelease?: true;
  onlineFilm?: boolean;
  releaseRegion?: 'JP';
  mainlandRelease?: { date: string; sourceUrl: string };
  duration?: string;
  specials?: SpecialEpisode[];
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
    if (row.adaptation !== undefined && row.adaptation !== null && (typeof row.adaptation !== 'string' || !['漫改', '小说改', '原创', '游戏改'].includes(row.adaptation))) throw new Error('原作类别无效');
    const fact: CatalogFact = {};
    if (row.adaptation !== undefined) fact.adaptation = row.adaptation as Adaptation | null;
    if (row.edition !== undefined) {
      if (row.edition !== 'special' && row.edition !== 'oad') throw new Error('作品形式无效');
      if (row.editionSource !== undefined) verifiedUrl(row.editionSource);
      fact.edition = row.edition;
    }
    if (row.season !== undefined) {
      if (typeof row.season !== 'string' || !/^[1-9]\d{3}-[1-4]$/.test(row.season)) throw new Error('核对季度无效');
      if (row.seasonSource !== undefined) verifiedUrl(row.seasonSource);
      fact.season = row.season;
    }
    if (row.releaseDate !== undefined) {
      if (!calendarDay(row.releaseDate)) throw new Error('发行日期无效');
      fact.releaseDate = row.releaseDate;
    }
    if (row.singleBatch !== undefined) {
      if (row.singleBatch !== true || !fact.releaseDate) throw new Error('整批上线缺少核实日期');
      fact.singleBatch = true;
    }
    if (row.distinctRelease !== undefined) {
      if (row.distinctRelease !== true || !fact.releaseDate) throw new Error('独立版本缺少核实日期');
      fact.distinctRelease = true;
    }
    if (row.onlineFilm !== undefined) {
      if (row.onlineFilm !== true || !fact.releaseDate) throw new Error('网络电影缺少首发日期');
      fact.onlineFilm = true;
    }
    if (row.releaseRegion !== undefined) {
      if (row.releaseRegion !== 'JP' || !fact.releaseDate) throw new Error('上映地区无效');
      fact.releaseRegion = row.releaseRegion;
    }
    if (row.mainlandRelease !== undefined) {
      if (!isRecord(row.mainlandRelease) || !calendarDay(row.mainlandRelease.date)) throw new Error('内地上映日期无效');
      fact.mainlandRelease = { date: row.mainlandRelease.date, sourceUrl: verifiedUrl(row.mainlandRelease.sourceUrl) };
    }
    if (row.duration !== undefined) {
      if (typeof row.duration !== 'string' || !/^(?:约 )?[1-9]\d{0,2} 分钟$/.test(row.duration)) throw new Error('片长无效');
      fact.duration = row.duration;
    }
    if (row.specials !== undefined) {
      if (!Array.isArray(row.specials)) throw new Error('附属特别篇格式无效');
      const seen = new Set<number>();
      fact.specials = row.specials.map(entry => {
        if (!isRecord(entry) || typeof entry.title !== 'string' || !entry.title.trim() || typeof entry.episodeId !== 'number'
          || !Number.isSafeInteger(entry.episodeId) || entry.episodeId < 1 || seen.has(entry.episodeId)) throw new Error('附属特别篇无效');
        seen.add(entry.episodeId);
        return { title: entry.title.trim(), episodeId: entry.episodeId, sourceUrl: verifiedUrl(entry.sourceUrl) };
      });
    }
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

// Classify only after the streaming rules and any premiere corrections are final.
// A later platform listing or a returning cour alone is not a new season.
export function catalogSeason(item: Anime, fact?: CatalogFact): string {
  if (isRelease(item)) return item.season;
  if (fact?.season) return fact.season;
  const rules = item.networkAiring?.rules;
  if (!rules?.length || !Number.isFinite(Date.parse(item.begin)) || item.resumeDate !== undefined || item.resumeAt) return item.season;
  const day = calendarDay(item.begin) ? item.begin : dateKey(item.begin, 'Asia/Shanghai');
  if (!rules.some(r => r.frequency === 'once' && r.anchor && dateKey(r.anchor, 'Asia/Shanghai') === day)) return item.season;
  const regular = rules.flatMap(r => (r.frequency === 'weekly' || r.frequency === 'daily') && r.anchor ? [r.anchor] : [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  if (!regular) return item.season;
  const [year, quarter] = seasonFrom(day).split('-').map(Number);
  const next = quarter === 4 ? `${year + 1}-1` : `${year}-${quarter + 1}`;
  return seasonFrom(regular) === next ? next : item.season;
}

/** Keep editorial evidence server-side, separate from broadcast rules and provider identities. */
export function applyCatalogFact(item: Anime, fact?: CatalogFact): Anime {
  if (!fact) return item;
  const result = { ...item };
  if (fact.adaptation !== undefined) result.adaptation = fact.adaptation;
  if (fact.edition === 'oad' && item.type === 'ova' ||
      fact.edition === 'special' && (item.type === 'tv' || item.type === 'web')) result.edition = fact.edition;
  if (fact.onlineFilm && item.type === 'movie') result.onlineFilm = true;
  if (fact.releaseRegion && (item.type === 'movie' || item.type === 'ova' && result.edition !== 'oad')) {
    result.releaseRegion = fact.releaseRegion;
  }
  if (fact.releaseDate) {
    result.begin = fact.releaseDate;
    result.season = seasonFrom(fact.releaseDate);
    if (fact.singleBatch && item.type === 'web' && !isRelease(result)) {
      // A verified batch ends on its release day. No clock time was announced,
      // and a shared platform page may carry another cour's weekly slot.
      result.rule = { ...parseRule('', '', fact.releaseDate), frequency: 'once' };
      result.broadcastRule = { ...result.rule };
      delete result.networkAiring;
      delete result.scheduleNote;
      delete result.scheduleSource;
    } else if (!isRelease(result) && item.broadcastRule.anchor && dateKey(item.broadcastRule.anchor, 'Asia/Shanghai') !== fact.releaseDate) {
      // A corrected calendar day gives no evidence for the old time of day.
      const end = item.broadcastRule.end;
      result.broadcastRule = parseRule('', '', end && dateKey(end, 'Asia/Shanghai') >= fact.releaseDate ? end : '');
      const network = item.networkAiring;
      // A Web title can use its own broadcast as a fallback. A platform's
      // independent cadence may share that anchor and should survive.
      const inherited = item.type === 'web' && network?.sourceUrl === (item.officialSite ?? item.sourceUrl)
        && !network.note && !item.scheduleSource;
      if (network?.rule.anchor === item.broadcastRule.anchor && (item.rule.frequency === 'once' || inherited)) {
        result.rule = parseRule('', '', '');
        delete result.networkAiring;
      }
    }
  }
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
