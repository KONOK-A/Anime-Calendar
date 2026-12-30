import { setImmediate } from 'node:timers/promises';
import { needsAniListMean, type ProviderRatings, type RatingRow } from './sqlite/provider-ratings.js';
import type { RatingItem } from './multi-ratings.js';

const DAY = 86_400_000;
export type ManagedProvider = 'mal' | 'anilist';

// Use the age when observed, so an anniversary cannot postpone a refresh already due.
export function ratingRefreshAt(item: RatingItem, active: boolean, at: number) {
  const start = Date.parse(item.begin ?? '');
  if (start > at) return Math.min(start, at + DAY);
  if (active || !Number.isFinite(start)) return at + DAY;
  const end = Math.max(Date.parse(item.rule?.end ?? '') || 0, Date.parse(item.broadcastRule?.end ?? '') || 0);
  if (end > at || !end && (item.type === 'tv' || item.type === 'web') && start > at - 120 * DAY) return at + DAY;
  const anniversary = new Date(Math.max(start, end));
  const year = anniversary.getUTCFullYear();
  if (at < anniversary.setUTCFullYear(year + 1)) return at + 7 * DAY;
  return at + (at < anniversary.setUTCFullYear(year + 5) ? 30 : 60) * DAY;
}

// Keep only references to published items. No promises, response bodies or HTTP queue entries per title.
export async function planRatingUpdates(sqlite: ProviderRatings, items: readonly RatingItem[], now: number,
  isActive: (id: string) => boolean, aniList: boolean, cancelled: () => boolean) {
  const buckets: Record<ManagedProvider, RatingItem[][]> = { mal: [[], [], [], []], anilist: [[], [], [], []] };
  for (let i = 0; i < items.length; i += 128) {
    if (i) {
      await setImmediate();
      if (cancelled()) return;
    }
    const batch = items.slice(i, i + 128).filter(item => item.externalIds && Date.parse(item.begin ?? '') <= now);
    const coverage = batch.map(() => 0);
    const observed: Record<ManagedProvider, RatingRow[]> = { mal: [], anilist: [] };
    for (const provider of ['bangumi', 'filmarks', 'mal', 'anilist'] as const) {
      if (provider === 'anilist' && !aniList) continue;
      for (const row of sqlite.observations(provider, batch)) {
        if (row.score !== null) coverage[row.idx]++;
        if (provider === 'mal' || provider === 'anilist') observed[provider][row.idx] = row;
      }
    }
    batch.forEach((item, index) => {
      const active = isActive(item.id);
      const add = (provider: ManagedProvider) => {
        const row = observed[provider][index];
        if (row && !needsAniListMean(row) && ratingRefreshAt(item, active, Date.parse(row.fetched_at)) > now) return;
        // Coverage only sets priority. Display and scoring use the normal validity rules.
        const priority = active ? 0 : row ? 3 : coverage[index] >= 2 ? 1 : 2;
        buckets[provider][priority].push(item);
      };
      if (item.externalIds?.mal) add('mal');
      if (aniList && item.externalIds?.aniList) add('anilist');
    });
  }
  // Consume with pop(). Rebuild periodically for new releases and retries, not on every tick.
  return { items, until: now + 6 * 3_600_000, mal: buckets.mal.flat().reverse(), anilist: buckets.anilist.flat().reverse() };
}
