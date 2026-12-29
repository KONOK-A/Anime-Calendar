import { createHash } from 'node:crypto';
import type { Anime } from '../shared/types.js';

export function fallbackId(parts: string[]) {
  return 'bd:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

// The original title/site key was published for the 2016 season. Never give it
// to a different season if the feed is reordered, truncated or backfilled.
// https://www.themoviedb.org/tv/158198/season/3
const legacySeasons = new Map([['bd:0506a493d06fb4d240eac65d', 'tv/158198/season/3']]);

export type SeasonRow = {
  id: string; sites: Record<string, unknown>[]; seasonNumber?: number; seasonConflict?: boolean;
};

function tmdbSeason(row: SeasonRow) {
  const sites = row.sites.filter(site => site.site === 'tmdb');
  if (sites.length !== 1 || typeof sites[0].id !== 'string') return;
  const match = /^(tv\/[1-9]\d*\/season\/)([1-9]\d*)$/.exec(sites[0].id);
  if (match && Number.isSafeInteger(Number(match[2]))) {
    return { path: match[0], series: match[1], number: Number(match[2]) };
  }
}

export function distinguishSeasons(rows: SeasonRow[]) {
  const legacy = legacySeasons.get(rows[0].id);
  if (!legacy && rows.length === 1) return;
  const seasons = rows.map(tmdbSeason);
  let original = legacy;
  if (!original) {
    let earliest = seasons[0];
    if (!earliest) return;
    for (const season of seasons) {
      if (season?.series !== earliest.series) return;
      if (season.number < earliest.number) earliest = season;
    }
    original = earliest.path;
    if (seasons.every(s => s?.path === original)) return;
  }
  for (const [index, row] of rows.entries()) {
    const season = seasons[index];
    if (!season || !original.startsWith(season.series)) {
      row.seasonConflict = true;
      continue;
    }
    row.seasonNumber = season.number;
    if (season.path !== original) row.id = fallbackId(['tmdb', season.path]);
  }
}

// A single advance broadcast can itself carry a weekly period, with its
// cutoff set to the premiere. Keep only its metadata, never its schedule.
export function mergePreview(first: Anime, second: Anime): Anime | undefined {
  if (!first.bangumiId || first.bangumiId !== second.bangumiId || first.type !== 'tv' || second.type !== 'tv' ||
      !first.officialSite || first.officialSite !== second.officialSite) return;
  const [preview, series] = Date.parse(first.begin) < Date.parse(second.begin) ? [first, second] : [second, first];
  const early = preview.broadcastRule, run = series.broadcastRule;
  if (!early.anchor || early.anchor !== early.end || Date.parse(early.anchor) !== Date.parse(preview.begin) ||
      !run.anchor || Date.parse(run.anchor) !== Date.parse(series.begin) || Date.parse(run.anchor) <= Date.parse(early.anchor) ||
      run.frequency !== 'weekly' || !run.end || Date.parse(run.end) - Date.parse(run.anchor) < 7 * 86_400_000 ||
      !series.aliases.includes(preview.originalTitle)) return;
  for (const provider of ['mal', 'aniList'] as const) {
    const a = preview.externalIds?.[provider], b = series.externalIds?.[provider];
    if (a && b && a !== b) return;
  }
  const platforms = [...series.platforms];
  for (const platform of preview.platforms) {
    if (!platforms.some(p => p.url === platform.url && p.name === platform.name && p.regions.join() === platform.regions.join())) {
      platforms.push(platform);
    }
  }
  return {
    ...series, platforms, aliases: [...new Set([...series.aliases, ...preview.aliases])],
    ...(preview.externalIds ? { externalIds: { ...preview.externalIds, ...series.externalIds } } : {}),
  };
}
