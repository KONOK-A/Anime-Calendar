import type { Anime, Overrides, RuleOverride } from '../shared/types.js';
import { isEligibleNetwork, isMemberAdvance } from '../shared/airing-policy.js';
import { dateKey, seasonFrom } from '../shared/schedule.js';
import { isRelease } from '../shared/work-format.js';
import { applyCatalogFact, catalogSeason, type CatalogFact } from './catalog-facts.js';
import { calendarDay } from './release.js';
import { instant, isRecord, parseNetworkRule, parseRule, safeUrl } from './normalize.js';

function validRegions(value: unknown) {
  return Array.isArray(value) && value.every(region => typeof region === 'string');
}

function validPeriod(value: unknown) {
  return typeof value === 'string' && !!instant(value.split('/')[1]);
}

function validExclusion(value: unknown) {
  return isRecord(value) && safeUrl(value.sourceUrl) &&
    (value.broadcast === undefined || typeof value.broadcast === 'string' &&
      value.broadcast.startsWith('R/') && validPeriod(value.broadcast));
}

function validateRule(entry: unknown) {
  if (!isRecord(entry) || typeof entry.animeId !== 'string' || !safeUrl(entry.sourceUrl) || typeof entry.note !== 'string') {
    throw new Error('周期修正缺少规则或来源');
  }
  const { kind, releaseKind, candidateExclusions, dateOnly, broadcast, platform, broadcasts, begin } = entry;
  if (kind !== undefined && kind !== 'network' && kind !== 'broadcast') throw new Error('不支持的排期修正类型');
  if (releaseKind !== undefined && releaseKind !== 'regular' && releaseKind !== 'member-advance') throw new Error('网络配信类别无效');
  if (dateOnly !== undefined && typeof dateOnly !== 'boolean') throw new Error('仅日期标记无效');
  if (candidateExclusions !== undefined && (!Array.isArray(candidateExclusions) || !candidateExclusions.length ||
      candidateExclusions.length > 32 || !candidateExclusions.every(validExclusion))) {
    throw new Error('网络候选排除记录无效');
  }
  if (typeof broadcast !== 'string' && !dateOnly && kind !== 'broadcast' && !candidateExclusions) {
    throw new Error('周期修正缺少规则或来源');
  }
  // An exclusion alone removes a candidate without introducing a new platform.
  if (kind === 'network' && (broadcast !== undefined || !candidateExclusions) &&
      (!validPeriod(broadcast) || typeof platform !== 'string' || !platform.trim())) {
    throw new Error('网络排期修正缺少周期或平台');
  }
  if (entry.regions !== undefined && !validRegions(entry.regions)) throw new Error('网络地区格式无效');
  if (broadcasts !== undefined && (!Array.isArray(broadcasts) || broadcasts.length > 14 || !broadcasts.every(validPeriod))) {
    throw new Error('补充网络周期无效');
  }
  if (begin !== undefined && begin !== '' && !instant(begin) && !calendarDay(begin)) throw new Error('网络首发日期无效');
  if (entry.end !== undefined && !instant(entry.end)) throw new Error('排期结束时间格式无效');
  if (entry.catalogBegin !== undefined && !instant(entry.catalogBegin)) throw new Error('原首播时间无效');

  const { resumeDate, resumeAt } = entry;
  if (resumeDate !== undefined) {
    const end = instant(entry.end);
    if (!end) throw new Error('暂停前必须提供本段截止时间');
    if (resumeDate !== null) {
      const day = typeof resumeDate === 'string' && resumeDate.length === 7 ? resumeDate + '-01' : resumeDate;
      if (typeof resumeDate !== 'string' || !calendarDay(day) || resumeDate <= dateKey(end, 'Asia/Tokyo').slice(0, resumeDate.length)) {
        throw new Error('复播日期须晚于本段排期结束日期');
      }
    }
  }
  if (resumeAt !== undefined && (!instant(resumeAt) || dateKey(String(resumeAt), 'Asia/Tokyo') !== resumeDate ||
      kind !== 'network' || typeof broadcast !== 'string' || !broadcast.endsWith('/P7D') || broadcasts)) {
    throw new Error('复播分钟必须对应已确认的周播复播日');
  }
}

export function readOverrides(input: unknown): Overrides {
  if (!isRecord(input) || input.version !== 1 || !Array.isArray(input.active) || !Array.isArray(input.events) ||
      (input.rules !== undefined && !Array.isArray(input.rules))) {
    throw new Error('人工修正格式无效');
  }
  for (const entry of input.active) {
    if (!isRecord(entry) || typeof entry.animeId !== 'string' || typeof entry.active !== 'boolean' || !safeUrl(entry.sourceUrl)) {
      throw new Error('在播修正缺少作品ID、状态或来源');
    }
  }
  if (input.platforms !== undefined && (!Array.isArray(input.platforms) || !input.platforms.every(entry =>
    isRecord(entry) && typeof entry.animeId === 'string' && typeof entry.name === 'string' && entry.name.trim() &&
    safeUrl(entry.url) && validRegions(entry.regions)))) {
    throw new Error('播放平台修正格式无效');
  }
  for (const entry of input.events) {
    if (!isRecord(entry) || typeof entry.animeId !== 'string' || !instant(entry.at) || !safeUrl(entry.sourceUrl) ||
        (entry.status !== 'scheduled' && entry.status !== 'cancelled') ||
        (entry.originalAt !== undefined && !instant(entry.originalAt))) {
      throw new Error('单次排期修正缺少有效时间或来源');
    }
    if (entry.basis !== undefined && (entry.basis !== 'estimated' || entry.status !== 'scheduled')) throw new Error('单次排期依据无效');
    if (entry.releaseKind !== undefined && entry.releaseKind !== 'regular' && entry.releaseKind !== 'member-advance') throw new Error('单次排期配信类别无效');
  }
  for (const entry of input.rules ?? []) validateRule(entry);
  return input as unknown as Overrides;
}

// A rule may adjust the premiere or only the stream. Keep catalog placement
// separate until both have been resolved.
function applyRule(anime: Anime, override: RuleOverride | undefined, overrides: Overrides): Anime {
  if (!override || isMemberAdvance(override) || !override.broadcast && !override.dateOnly && override.kind !== 'broadcast') return anime;
  const item: Anime = { ...anime, rule: { ...anime.rule }, broadcastRule: { ...anime.broadcastRule }, scheduleNote: override.note, scheduleSource: override.sourceUrl };
  if (override.catalogBegin) {
    item.begin = override.catalogBegin;
    item.season = seasonFrom(item.begin);
    const original = item.broadcastRule;
    const period = original.raw.split('/')[2];
    item.broadcastRule = parseRule(period ? 'R/' + item.begin + '/' + period : '', item.begin, original.end ?? '');
  }
  if (override.resumeDate !== undefined) item.resumeDate = override.resumeDate;
  if (override.kind === 'broadcast') { item.rule = { anchor: null, frequency: 'unknown', raw: '', end: instant(override.end) }; delete item.networkAiring; }
  if (typeof override.broadcast === 'string') {
    if (override.kind === 'network') {
      // A calibration anchor without a verified premiere is not a release delay.
      item.rule = override.begin !== undefined && !instant(override.begin)
        ? parseRule(override.broadcast, '', override.end ?? '')
        : parseNetworkRule(override.broadcast, override.begin ?? override.broadcast.split('/')[1], override.end ?? '', item.begin, item.broadcastRule);
    }
    else { item.broadcastRule = parseRule(override.broadcast, item.begin, override.end ?? item.broadcastRule.end ?? ''); item.rule = { anchor: null, frequency: 'unknown', raw: '', end: null }; delete item.networkAiring; }
  }
  if (override.kind === 'network') {
    const extra = override.broadcasts?.filter(raw => raw !== override.broadcast).map(raw => parseNetworkRule(raw, raw.split('/')[1], override.end ?? '', item.begin, item.broadcastRule)) ?? [];
    if (override.resumeAt) {
      item.resumeAt = override.resumeAt;
      extra.push(parseRule('R/' + override.resumeAt + '/P7D', '', ''));
    }
    // A single announced premiere must not displace a subsequently published weekly schedule.
    if (item.rule.frequency === 'once' && !override.end && !extra.length && anime.networkAiring
      && (anime.rule.frequency === 'weekly' || anime.rule.frequency === 'daily')) {
      return { ...anime, networkAiring: { ...anime.networkAiring, begin: item.rule.anchor!, rules: [item.rule, ...(anime.networkAiring.rules ?? [anime.rule])] }, scheduleNote: override.note, scheduleSource: override.sourceUrl };
    }
    const primary = item.rule, original = [primary, ...extra];
    const eligible = original.filter(rule => isEligibleNetwork(anime.id, {
      rule, sourceUrl: override.sourceUrl, releaseKind: override.releaseKind,
    }, overrides.rules));
    if (!eligible.length) return anime;
    item.rule = eligible[0]!;
    const rules = extra.length ? eligible : undefined;
    const knownPremiere = !!override.begin && eligible.some(rule => rule.frequency === 'once' && Date.parse(rule.anchor ?? '') === Date.parse(override.begin!));
    const declaredStart = instant(override.begin);
    const removedStart = declaredStart !== null && (
      original.some(rule => rule.anchor === declaredStart && !eligible.includes(rule)) ||
      !isEligibleNetwork(anime.id, {
        sourceUrl: override.sourceUrl, releaseKind: override.releaseKind,
        rule: { anchor: declaredStart, frequency: 'once', raw: `R/${declaredStart}/P0D`, end: null },
      }, overrides.rules)
    );
    const begin = (item.rule !== primary || removedStart) && !knownPremiere
      ? '' : override.begin ?? eligible.flatMap(rule => rule.anchor ? [rule.anchor] : []).sort()[0] ?? '';
    item.networkAiring = {
      platform: override.platform!, regions: override.regions ?? [], begin, rule: item.rule, sourceUrl: override.sourceUrl,
      ...(override.releaseKind ? { releaseKind: override.releaseKind } : {}), ...(rules ? { rules } : {}),
    };
  }
  if (override.dateOnly) {
    if (instant(item.begin)) item.begin = dateKey(item.begin, 'Asia/Tokyo');
    item.rule = { ...item.rule, anchor: null, frequency: 'unknown', raw: '', end: instant(override.end) ?? item.rule.end };
    delete item.networkAiring;
  }
  return item;
}

export function applyCatalogOverrides(items: Anime[], overrides: Overrides, facts: ReadonlyMap<string, CatalogFact>) {
  const rules = new Map(overrides.rules?.map(rule => [rule.animeId, rule]));
  const platforms = new Map<string, Anime['platforms']>();
  for (const { animeId, ...link } of overrides.platforms ?? []) {
    const links = platforms.get(animeId) ?? [];
    links.push(link);
    platforms.set(animeId, links);
  }
  return items.map(anime => {
    // Announcements are evidence for a timetable, never substitutes for a series link.
    const additions = platforms.get(anime.id)?.filter(link => !anime.platforms.some(existing => existing.url === link.url ||
      existing.name === link.name && existing.regions.join() === link.regions.join()));
    if (additions?.length) anime = { ...anime, platforms: [...additions, ...anime.platforms] };
    const fact = facts.get(anime.id);
    anime = applyCatalogFact(anime, fact);
    if (isRelease(anime)) {
      // A disc, film or standalone special does not inherit a regular
      // series slot. Keep the actual URLs and apply verified events below.
      anime = { ...anime, rule: parseRule('', '', '') };
      delete anime.networkAiring;
    }
    const item = applyRule(anime, rules.get(anime.id), overrides);
    const season = catalogSeason(item, fact);
    return season === item.season ? item : { ...item, season };
  });
}
