import { distinguishSeasons, fallbackId, mergePreview, type SeasonRow } from './catalog-identity.js';
import type { AiringRule, Anime, CatalogBase, NetworkAiring, RuleOverride } from '../shared/types.js';
import { calendarDay, isReleaseType, releaseTitle } from './release.js';
import { dateKey, seasonFrom } from '../shared/schedule.js';
import { isEligibleNetwork } from '../shared/airing-policy.js';

export function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
export function safeUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; }
}
function text(value: unknown): string { return typeof value === 'string' ? value.trim() : ''; }
function airingKey(site: Record<string, unknown>, anchor: string): string {
  return JSON.stringify([site.site, text(site.url) || text(site.id), anchor]);
}
export function instant(value: unknown): string | null {
  const raw = text(value);
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(raw) && Number.isFinite(Date.parse(raw)) ? new Date(raw).toISOString() : null;
}
export function parseRule(broadcast: string, begin: string, end: string): AiringRule {
  const parts = broadcast.split('/');
  const anchor = broadcast ? instant(parts[1]) : instant(begin);
  const period = parts[0] === 'R' && parts.length === 3 ? parts[2] : '';
  const frequency = broadcast ? ({ P0D: 'once', P1D: 'daily', P7D: 'weekly' } as const)[period as 'P0D'] ?? 'unsupported' : anchor ? 'once' : 'unknown';
  const final = instant(end) ?? (/^\d{4}-\d\d-\d\d$/.test(end) ? new Date(`${end}T23:59:59.999+08:00`).toISOString() : null);
  return { anchor, frequency, raw: broadcast, end: final };
}

export function parseNetworkRule(broadcast: string, begin: string, end: string, originalBegin: string, originalRule: AiringRule): AiringRule {
  const rule = parseRule(broadcast, begin, end);
  if (rule.end || !originalRule.end || !rule.anchor || rule.frequency !== originalRule.frequency) return rule;
  const networkBegin = instant(begin) ?? rule.anchor, sourceBegin = instant(originalBegin);
  if (!sourceBegin) return rule;
  // No independent network end: project the source cutoff by the initial lead/lag,
  // then align to the current network cycle. This remains an estimated boundary.
  const projectedEnd = Date.parse(originalRule.end) + Date.parse(networkBegin) - Date.parse(sourceBegin);
  const interval = rule.frequency === 'weekly' ? 7 * 86_400_000 : rule.frequency === 'daily' ? 86_400_000 : 0;
  const anchor = Date.parse(rule.anchor);
  const cutoff = interval ? anchor + Math.round((projectedEnd - anchor) / interval) * interval : projectedEnd;
  return { ...rule, end: new Date(cutoff).toISOString() };
}

export type DuplicateEntries = Map<string, { title: string; begin: string }[]>;
type CatalogRow = SeasonRow & {
  raw: Record<string, unknown>; type: Anime['type']; originalTitle: string; bangumiId: number | null;
};

function catalogRows(input: unknown[], warnings: string[]) {
  const rows: CatalogRow[] = [], fallback = new Map<string, CatalogRow[]>();
  // Process series first so that an alternate disc listing cannot take over a TV ID.
  const releases = (raw: unknown) => isRecord(raw) && isReleaseType(raw.type);
  for (const raw of [...input.filter(row => !releases(row)), ...input.filter(releases)]) {
    if (!isRecord(raw)) { warnings.push('目录含无效条目'); continue; }
    if (raw.lang !== 'ja' || (raw.type !== 'tv' && raw.type !== 'web' && !isReleaseType(raw.type))) continue;
    const originalTitle = text(raw.title);
    if (!originalTitle || !Array.isArray(raw.sites)) { warnings.push(`条目缺少标题或站点：${originalTitle || '未知'}`); continue; }
    const sites = raw.sites.filter(isRecord);
    const bgm = sites.find(x => x.site === 'bangumi');
    const bangumiId = bgm && /^\d+$/.test(String(bgm.id)) && Number(bgm.id) > 0 ? Number(bgm.id) : null;
    if (isReleaseType(raw.type) && (!bangumiId || !releaseTitle(originalTitle))) continue;
    const id = bangumiId ? `bgm:${bangumiId}` : fallbackId([raw.type, originalTitle, text(raw.officialSite)]);
    const row: CatalogRow = { raw, type: raw.type, originalTitle, sites, id, bangumiId };
    rows.push(row);
    if (!bangumiId) {
      const group = fallback.get(id) ?? [];
      group.push(row);
      fallback.set(id, group);
    }
  }
  for (const group of fallback.values()) distinguishSeasons(group);
  return rows;
}

export function normalizeCatalog(input: unknown, overrides: readonly RuleOverride[] = [], duplicates?: DuplicateEntries,
    facts?: ReadonlyMap<string, { releaseDate?: string }>): CatalogBase {
  if (!isRecord(input) || !isRecord(input.siteMeta) || !Array.isArray(input.items) || !input.items.length) throw new Error('目录响应结构无效，旧数据已保留');
  const meta = input.siteMeta;
  const items: Anime[] = [], warnings: string[] = [], ids = new Map<string, number>();
  const rows = catalogRows(input.items, warnings);
  // Both passes must rank a shared platform slot against the same premiere.
  // A reviewed calendar day provides a comparison date, never a release clock.
  const corrected = new Map<unknown, string>();
  if (facts?.size) for (const { id, raw, type } of rows) {
    const date = facts.get(id)?.releaseDate;
    if (!date || isReleaseType(type)) continue;
    const original = instant(raw.begin);
    if (!original || dateKey(original, 'Asia/Shanghai') !== date) corrected.set(raw, date + 'T00:00:00+08:00');
  }
  const sharedAnchors = new Map<string, number[]>();
  for (const raw of input.items) {
    if (!isRecord(raw) || !Array.isArray(raw.sites)) continue;
    const premiere = corrected.get(raw) ?? instant(raw.begin); if (!premiere) continue;
    for (const site of raw.sites.filter(isRecord)) {
      const entry = meta[String(site.site)], anchor = instant(text(site.broadcast).split('/')[1]);
      if (!isRecord(entry) || entry.type !== 'onair' || !anchor) continue;
      const key = airingKey(site, anchor), premieres = sharedAnchors.get(key) ?? [];
      premieres.push(Date.parse(premiere)); sharedAnchors.set(key, premieres);
    }
  }
  function conflict(row: CatalogRow) {
    if (duplicates) {
      const skipped = duplicates.get(row.id) ?? [];
      skipped.push({ title: row.originalTitle, begin: text(row.raw.begin) });
      duplicates.set(row.id, skipped);
    }
    warnings.push(`重复或冲突ID：${row.id}，${row.seasonConflict ? '分季信息不符，未采用' : '保留首条'}`);
  }
  for (const row of rows) {
    if (row.seasonConflict) { conflict(row); continue; }
    const { raw, type, originalTitle, sites, id, bangumiId, seasonNumber } = row;
    const release = isReleaseType(type);
    const externalIds: NonNullable<Anime['externalIds']> = {};
    for (const site of sites) {
      const externalId = Number(site.id);
      if (!/^\d+$/.test(String(site.id)) || !Number.isSafeInteger(externalId) || externalId <= 0) continue;
      if (site.site === 'myanimelist' || site.site === 'mal') externalIds.mal ??= externalId;
      if (site.site === 'anilist' || site.site === 'aniList') externalIds.aniList ??= externalId;
    }
    const officialSite = safeUrl(raw.officialSite);
    const translate = isRecord(raw.titleTranslate) ? raw.titleTranslate : {};
    const translations = Object.values(translate).flatMap(value => Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())) : []);
    const translated = (lang: string) => Array.isArray(translate[lang]) ? translate[lang].find(x => typeof x === 'string' && x.trim()) : undefined;
    const title = translated('zh-Hans') ?? (seasonNumber ? translated('zh-Hant') ?? `${originalTitle} 第${seasonNumber}季` : originalTitle);
    // Movie/OVA timestamps frequently encode an imprecise day. The matching
    // Archive row supplies the actual release date before publication.
    const begin = !release || calendarDay(raw.begin) ? text(raw.begin) : '';
    const premiere = corrected.get(raw) ?? instant(begin);
    const broadcastRule = release ? parseRule('', '', '') : parseRule(text(raw.broadcast), begin, text(raw.end));
    // A corrected premiere can be the earlier network slot of the same
    // broadcast run. Only an overlapping run can still supply its duration.
    const referenceBegin = corrected.has(raw) && broadcastRule.end &&
      Date.parse(broadcastRule.end) <= Math.max(Date.parse(begin), Date.parse(premiere!)) ? '' : begin;
    const candidates: NetworkAiring[] = [];
    let excludedNetwork = false;
    const platforms = sites.flatMap(site => {
      const entry = meta[String(site.site)];
      if (!isRecord(entry) || entry.type !== 'onair') return [];
      const explicit = text(site.url);
      const template = text(entry.urlTemplate), siteId = text(site.id);
      // Tencent's identifier already includes the first-letter directory.
      const path = site.site === 'qq' && template === 'https://v.qq.com/detail/{{id}}.html' && /^([a-z0-9])\/\1[a-z0-9]+$/i.test(siteId)
        ? siteId : encodeURIComponent(siteId);
      const url = safeUrl(explicit || template.replaceAll('{{id}}', path));
      if (!url) return [];
      const regions = Array.isArray(site.regions) ? site.regions : Array.isArray(entry.regions) ? entry.regions : [];
      const name = site.site === 'gamer' ? '巴哈姆特动画疯（台湾）' : site.site === 'gamer_hk' ? '巴哈姆特动画疯（港澳）' : text(entry.title) || text(site.site);
      const platform = { name, url, regions: regions.filter((x): x is string => typeof x === 'string') };
      if (release) return [platform];
      const releaseKind = site.releaseKind === 'regular' || site.releaseKind === 'member-advance' ? site.releaseKind : undefined;
      const rawPeriod = text(site.broadcast);
      const rule = parseNetworkRule(rawPeriod, text(site.begin), text(site.end), referenceBegin, broadcastRule);
      const networkBegin = instant(site.begin) ?? rule.anchor;
      const eligible = isEligibleNetwork(id, { sourceUrl: url, rule, releaseKind }, overrides);
      if (!eligible) excludedNetwork = true;
      if (rawPeriod.startsWith('R/') && rule.anchor && networkBegin && rule.frequency !== 'unknown') {
        const distance = premiere ? Math.abs(Date.parse(networkBegin) - Date.parse(premiere)) : 0;
        const olderSeason = premiere && Math.max(Date.parse(networkBegin), Date.parse(rule.anchor)) < Date.parse(premiere) - 183 * 86_400_000;
        const reused = olderSeason || sharedAnchors.get(airingKey(site, rule.anchor))?.some(other => Math.abs(Date.parse(networkBegin) - other) < distance);
        if (reused) warnings.push(`${id} ${platform.name} 的周期疑似来自共用播放页的旧季，未采用。`);
        else {
          const candidate: NetworkAiring = { platform: platform.name, regions: platform.regions, begin: networkBegin, rule, sourceUrl: url, ...(releaseKind ? { releaseKind } : {}) };
          if (eligible) candidates.push(candidate);
        }
      }
      return [platform];
    });
    // A Web animation's own explicit release rule describes its network release.
    // A TV rule remains a separate reference when no streaming time is known.
    if (!candidates.length && (!excludedNetwork || raw.releaseKind === 'regular') && raw.type === 'web' && broadcastRule.anchor) {
      const releaseKind = raw.releaseKind === 'regular' || raw.releaseKind === 'member-advance' ? raw.releaseKind : undefined;
      const candidate: NetworkAiring = { platform: '官方网络发行', regions: [], begin: premiere ?? broadcastRule.anchor, rule: { ...broadcastRule }, sourceUrl: officialSite ?? (bangumiId ? `https://bgm.tv/subject/${bangumiId}` : 'https://github.com/bangumi-data/bangumi-data'), ...(releaseKind ? { releaseKind } : {}) };
      if (isEligibleNetwork(id, candidate, overrides)) candidates.push(candidate);
    }
    // A single preview or an unsupported cadence must not hide a regular network run.
    const priority = (candidate: NetworkAiring) => {
      const frequency = candidate.rule.frequency;
      if (frequency === 'unsupported') return 2;
      return frequency === 'once' && (broadcastRule.frequency === 'weekly' || broadcastRule.frequency === 'daily') ? 1 : 0;
    };
    const networkAiring = candidates.sort((a, b) => priority(a) - priority(b) || Date.parse(a.begin) - Date.parse(b.begin))[0];
    const item: Anime = { id, bangumiId, title, originalTitle, aliases: [...new Set([originalTitle, ...translations])],
      type, begin, season: seasonFrom(begin), officialSite, platforms,
      rule: networkAiring?.rule ?? { anchor: null, frequency: 'unknown', raw: '', end: null }, broadcastRule: { ...broadcastRule },
      ...(networkAiring ? { networkAiring } : {}), ...(Object.keys(externalIds).length ? { externalIds } : {}),
      sourceUrl: bangumiId ? `https://bgm.tv/subject/${bangumiId}` : 'https://github.com/bangumi-data/bangumi-data' };
    const previous = ids.get(id);
    if (previous === undefined) {
      ids.set(id, items.length);
      items.push(item);
      continue;
    }
    const merged = mergePreview(items[previous], item);
    if (merged) {
      items[previous] = merged;
      continue;
    }
    conflict(row);
  }
  if (!items.length) throw new Error('目录中没有有效的日语TV/Web条目，旧数据已保留');
  return { items, warnings };
}

export function normalizeCalendar(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || !input.every(group => isRecord(group) && Array.isArray(group.items))) throw new Error('当前放送名单结构无效，旧名单已保留');
  const ids = input.flatMap(group => (group as { items: unknown[] }).items).filter(isRecord).filter(x => x.type === 2 && Number.isSafeInteger(x.id) && Number(x.id) > 0).map(x => `bgm:${x.id}`);
  if (!ids.length) throw new Error('当前放送名单为空，旧名单已保留');
  return [...new Set(ids)];
}
