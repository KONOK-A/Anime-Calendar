import type { AiringEvent, Anime, CatalogSnapshot, EventOverride, RuleOverride, Timezone } from './types.js';
import { isRelease } from './work-format.js';
import { isEligibleNetwork, isMemberAdvance } from './airing-policy.js';

const DAY = 86_400_000;
const offsets: Record<Timezone, number> = { 'Asia/Shanghai': 8, 'Asia/Tokyo': 9 };
export function effectiveActiveIds(snapshot: Pick<CatalogSnapshot, 'activeIds' | 'overrides'>): Set<string> {
  const active = new Set(snapshot.activeIds);
  for (const override of snapshot.overrides.active) override.active ? active.add(override.animeId) : active.delete(override.animeId);
  return active;
}

const dayFormat = new Map<Timezone, Intl.DateTimeFormat>();
const clockFormat = new Map<Timezone, Intl.DateTimeFormat>();
export function dateKey(iso: string, zone: Timezone): string {
  if (!dayFormat.has(zone)) dayFormat.set(zone, new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return dayFormat.get(zone)!.format(new Date(iso));
}

// A later catalog addition to a streaming service is not the show's debut.
// Keep explicit schedules and early streaming dates, including timezone shifts.
export function networkPremiere(item: Anime): string | undefined {
  const airing = item.networkAiring;
  if (!airing?.begin || isMemberAdvance(airing)) return;
  if (!item.scheduleSource && !airing.note && item.begin &&
      Date.parse(airing.begin) - Date.parse(item.begin) > 30 * DAY) return;
  return airing.begin;
}

// A theatrical or disc date is not a streaming event. For these works a
// named platform and a reviewed, one-off network rule must agree.
export function releaseAiring(item: Anime, events?: readonly EventOverride[]) {
  const airing = item.networkAiring;
  if (!isRelease(item) || !item.scheduleSource || airing?.sourceUrl !== item.scheduleSource || !airing.platform
      || isMemberAdvance(airing) || airing.rule.frequency !== 'once' || !airing.rule.anchor) return;
  if (!events?.length) return airing;
  // A later episode can have its own change. Match the original premiere instant only.
  const first = Date.parse(airing.begin || airing.rule.anchor);
  const change = events.find(event => event.animeId === item.id && event.basis !== 'estimated' && !isMemberAdvance(event)
    && Date.parse(event.originalAt ?? event.at) === first);
  if (!change) return airing;
  if (change.status === 'scheduled') return { ...airing, begin: change.at };
}

export function premiereDate(item: Anime, zone: Timezone, events?: readonly EventOverride[]): string {
  let network = isRelease(item) ? undefined : networkPremiere(item);
  const original = item.onlineFilm || item.edition === 'special' && item.type === 'web' ? releaseAiring(item) : undefined;
  if (original) {
    const launch = releaseAiring(item, events);
    if (!launch) return ''; // Cancelled: don't fall back to the superseded date.
    // Keep a film's verified calendar day unless its online premiere actually moved.
    if (!item.onlineFilm || Date.parse(launch.begin) !== Date.parse(original.begin)) network = launch.begin;
  }
  for (const date of [network, item.begin]) {
    if (!date || !Number.isFinite(Date.parse(date))) continue;
    if (/^\d{4}-\d\d-\d\d$/.test(date)) {
      if (new Date(date).toISOString().startsWith(date)) return date;
    } else if (date.includes('T')) return dateKey(date, zone);
  }
  return '';
}

export type AiringStatus = 'upcoming' | 'airing' | 'paused' | 'ended' | 'unknown';

function isActive(item: Anime, snapshot: CatalogSnapshot) {
  return snapshot.overrides.active.findLast(entry => entry.animeId === item.id)?.active ?? snapshot.activeIds.includes(item.id);
}

export function getAiringStatus(item: Anime, snapshot: CatalogSnapshot, now: string): AiringStatus {
  const at = Date.parse(now);
  const rules = item.networkAiring?.rules?.length ? item.networkAiring.rules : [item.rule];
  const exceptions = snapshot.overrides.events.filter(event => event.animeId === item.id && !isMemberAdvance(event));
  const announced = exceptions.some(event => event.status === 'scheduled' && Date.parse(event.at) >= at);
  const end = Date.parse(item.rule.end ?? '');
  if (item.resumeDate !== undefined && end < at && !announced) {
    // A month or date alone cannot restart a previous cour's weekly slot.
    if (!item.resumeAt) return !item.resumeDate || dateKey(now, 'Asia/Tokyo') < item.resumeDate ? 'paused' : 'unknown';
    if (at < Date.parse(item.resumeAt)) return 'paused';
  }
  const start = networkPremiere(item) || item.begin;
  const first = Date.parse(/^\d{4}-\d\d-\d\d$/.test(start) ? start + 'T00:00:00+08:00' : start);
  if (first > at) return 'upcoming';
  if (isMemberAdvance(item.networkAiring)) return 'unknown';
  const active = isActive(item, snapshot);
  const finished = rules.every(rule => rule.end ? Date.parse(rule.end) < at : rule.frequency === 'once' && Date.parse(rule.anchor ?? '') < at);
  if (!announced && finished && rules.some(rule => !!rule.end)) return 'ended';
  if (!active && !announced && Date.parse(item.broadcastRule.end ?? '') < at &&
      !rules.some(rule => Date.parse(rule.end ?? '') >= at || Date.parse(rule.anchor ?? '') >= at)) return 'ended';
  for (const event of exceptions) {
    if (event.status !== 'cancelled') continue;
    const cancelled = Date.parse(event.at);
    const period = item.rule.frequency === 'daily' ? DAY : 7 * DAY;
    if (cancelled - period < at && at < cancelled + period &&
        !exceptions.some(other => other.status === 'scheduled' && Math.abs(Date.parse(other.at) - cancelled) < period)) return 'paused';
  }
  if (!active && !announced) return 'unknown';
  return announced || rules.some(rule => rule.anchor && (rule.frequency === 'weekly' || rule.frequency === 'daily')) ? 'airing' : 'unknown';
}

export function isPendingSchedule(item: Anime, snapshot: CatalogSnapshot, now: string, season: string, active = isActive(item, snapshot)) {
  if (isRelease(item)) return false;
  if (!active && item.season !== season) return false;
  if (snapshot.overrides.active.findLast(entry => entry.animeId === item.id)?.active === false) return false;
  const rule = item.rule;
  if (rule.anchor && rule.frequency !== 'unsupported' && rule.frequency !== 'unknown' && (active || rule.frequency === 'once')) return false;
  const status = getAiringStatus(item, snapshot, now);
  return status !== 'ended' && status !== 'paused';
}
export function formatClock(iso: string, zone: Timezone): string {
  if (!clockFormat.has(zone)) clockFormat.set(zone, new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  return clockFormat.get(zone)!.format(new Date(iso));
}
export function seasonFrom(begin: string): string {
  const key = /^\d{4}-\d{2}-\d{2}$/.test(begin) ? begin : Number.isFinite(Date.parse(begin)) ? dateKey(begin, 'Asia/Shanghai') : '';
  return key ? `${key.slice(0, 4)}-${Math.ceil(Number(key.slice(5, 7)) / 3)}` : 'unknown';
}
export function seasonLabel(season: string): string {
  if (season === 'unknown') return '季度待定';
  const [year, quarter] = season.split('-');
  return `${year} 年${['冬', '春', '夏', '秋'][Number(quarter) - 1]}季`;
}
export function weekWindow(iso: string, zone: Timezone): { start: string; end: string } {
  const midnight = new Date(`${dateKey(iso, zone)}T00:00:00Z`);
  const monday = midnight.getTime() - ((midnight.getUTCDay() + 6) % 7) * DAY - offsets[zone] * 3_600_000;
  return { start: new Date(monday).toISOString().replace('.000Z', 'Z'), end: new Date(monday + 7 * DAY).toISOString().replace('.000Z', 'Z') };
}

// The first batch and the first regular episode can have separate announced dates.
function confirmedStart(review: RuleOverride | undefined, time: number): boolean {
  if (!review) return false;
  if (time === Date.parse(review.resumeAt ?? '')) return true;
  const first = Date.parse(review.begin ?? '');
  if (first === time) return true;
  if (!(first < time) || !review.broadcasts) return false;
  const times = [review.broadcast, ...review.broadcasts];
  return times.some(period => period?.endsWith('/P0D') && Date.parse(period.split('/')[1]!) === first)
    && times.some(period => period?.endsWith('/P7D') && Date.parse(period.split('/')[1]!) === time);
}

export function buildSchedule(snapshot: CatalogSnapshot, window: { start: string; end: string }): AiringEvent[] {
  const start = Date.parse(window.start), end = Date.parse(window.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 14 * DAY) throw new Error('排期窗口须为14天以内的有效区间');
  const active = effectiveActiveIds(snapshot);
  const events: AiringEvent[] = [];
  const eventKeys = new Set<string>();
  const overrides = snapshot.overrides.events.filter(event => !isMemberAdvance(event));
  for (const anime of snapshot.items) {
    const release = isRelease(anime);
    if (isMemberAdvance(anime.networkAiring) || release && !releaseAiring(anime)) continue;
    const canRepeat = active.has(anime.id);
    const reviewed = !canRepeat && anime.scheduleSource && !snapshot.overrides.active.some(row => row.animeId === anime.id && !row.active)
      ? snapshot.overrides.rules?.find(row => row.animeId === anime.id && row.kind === 'network' && !isMemberAdvance(row)) : undefined;
    const rules = anime.networkAiring?.rules?.length ? anime.networkAiring.rules : [release ? anime.networkAiring!.rule : anime.rule];
    for (const rule of rules) {
      const { anchor, frequency } = rule;
      if (release && frequency !== 'once') continue;
      if (!anchor || frequency === 'unknown' || frequency === 'unsupported') continue;
      const first = Date.parse(anchor), final = rule.end ? Date.parse(rule.end) : Infinity;
      // Confirmed premieres can precede inclusion in the active calendar. Never extrapolate them.
      const recurring = frequency === 'weekly' || frequency === 'daily';
      if (recurring && !canRepeat && !confirmedStart(reviewed, first)) continue;
      const interval = !canRepeat ? 0 : frequency === 'weekly' ? 7 * DAY : frequency === 'daily' ? DAY : 0;
      if (!isEligibleNetwork(anime.id, { rule, sourceUrl: anime.networkAiring?.sourceUrl ?? anime.scheduleSource ?? anime.sourceUrl, releaseKind: anime.networkAiring?.releaseKind }, snapshot.overrides.rules)) continue;
      let time = interval ? first + Math.max(0, Math.ceil((start - first) / interval)) * interval : first;
      while (time < end && time <= final) {
        const overridden = overrides.some(x => x.animeId === anime.id && (!release || x.basis !== 'estimated')
          && (Date.parse(x.at) === time || Date.parse(x.originalAt ?? '') === time));
        const key = `${anime.id}|${time}`;
        if (time >= start && !overridden && !eventKeys.has(key)) {
          events.push({ animeId: anime.id, at: new Date(time).toISOString(), basis: interval ? 'estimated' : 'source', status: 'scheduled', sourceUrl: anime.scheduleSource ?? anime.networkAiring?.sourceUrl ?? anime.sourceUrl });
          eventKeys.add(key);
        }
        if (!interval) break;
        time += interval;
      }
    }
  }
  const byId = new Map(snapshot.items.map(x => [x.id, x]));
  for (const override of overrides) {
    const item = byId.get(override.animeId);
    if (!item || isRelease(item) && (!releaseAiring(item) || override.basis === 'estimated')) continue;
    const time = Date.parse(override.at);
    if (time >= start && time < end) events.push({ animeId: override.animeId, at: new Date(time).toISOString(), basis: override.basis ?? 'official', status: override.status, sourceUrl: override.sourceUrl, note: override.basis === 'estimated' ? undefined : override.note });
  }
  return events.sort((a, b) => a.at.localeCompare(b.at) || a.animeId.localeCompare(b.animeId));
}
