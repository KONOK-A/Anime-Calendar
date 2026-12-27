import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isReleaseType, releaseTitle } from './release.js';
import { seasonFrom } from '../shared/schedule.js';
import type { Anime } from '../shared/types.js';
import type { CacheStore } from './cache.js';
import { calendarDay, eligibleTitle, positive, readAdditions, reconcile, webAddress,
  type Addition, type Candidate, type Review, type Subject } from './catalog-supplement.js';
import { isRecord } from './normalize.js';
import type { UpstreamClient } from './upstream.js';
import { bangumiPreview } from './bangumi-preview.js';

const DAY = 86_400_000;
const quarters = ['winter', 'spring', 'summer', 'autumn'];
const fields = 'id,title,media,mal_anime_id,season_name,released_on,official_site_url,episodes_count,no_episodes';
const key = 'catalog-supplement';
const validSeason = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-[1-4]$/.test(s);
const seasonName = (season: string) => season.slice(0, 5) + quarters[Number(season[5]) - 1];

export async function annictAccess(directory: string) {
  const configured = process.env.ANNICT_ACCESS_TOKEN?.trim();
  if (configured) return configured;
  const path = join(directory, 'annict-read.txt');
  try {
    const file = await lstat(path);
    if (file.isFile() && file.size < 2048) return (await readFile(path, 'utf8')).trim();
  } catch { /* Optional local source. Never log file contents or paths. */ }
  return undefined;
}

function seasons(now: Date) {
  const current = seasonFrom(now.toISOString());
  const [year, quarter] = current.split('-').map(Number);
  return [current, quarter === 4 ? (year + 1) + '-1' : year + '-' + (quarter + 1)];
}

async function worksFor(season: string, access: string, upstream: UpstreamClient) {
  const name = seasonName(season);
  const works: Candidate[] = [];
  let total: number | undefined, previous = 0;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ fields, filter_season: name, sort_id: 'asc', page: String(page), per_page: '50' });
    if (page > 1) await wait(300);
    const result = await upstream.request('https://api.annict.com/v1/works?' + params, {
      background: true, redirect: 'error', headers: { authorization: 'Bearer ' + access },
    });
    const raw = JSON.parse(result.bytes.toString()) as unknown;
    if (!isRecord(raw) || !positive(raw.total_count) || raw.total_count > 1000 || !Array.isArray(raw.works)) throw Error('无效季度');
    total ??= raw.total_count;
    if (total !== raw.total_count || raw.works.length !== Math.min(50, total - (page - 1) * 50)
      || raw.next_page !== (page * 50 < total ? page + 1 : null)) throw Error('分页不完整');
    for (const row of raw.works) {
      if (!isRecord(row) || !positive(row.id) || row.id <= previous || row.season_name !== name
        || typeof row.title !== 'string' || !row.title.trim() || typeof row.media !== 'string') throw Error('作品信息异常');
      previous = row.id;
      if (row.media !== 'tv' && row.media !== 'web' && !isReleaseType(row.media) || !eligibleTitle(row.title)) continue;
      const mal = /^\d+$/.test(String(row.mal_anime_id)) ? Number(row.mal_anime_id) : null;
      works.push({ id: row.id, title: row.title.trim(), type: row.media, season, mal: positive(mal) ? mal : null,
        site: webAddress(row.official_site_url), date: calendarDay(row.released_on) ? row.released_on : '',
        episodes: !row.no_episodes && positive(row.episodes_count) ? row.episodes_count : null });
    }
    if (!raw.next_page) break;
  }
  if (!works.length) throw Error('无有效作品');
  return works;
}

// Query by calendar month, never one search per title. Only Bangumi metadata
// confirmed against a separate work can be used to build a new public entry.
async function monthSubjects(year: number, month: number, upstream: UpstreamClient) {
  const subjects: Subject[] = [];
  const ids = new Set<number>();
  const limit = 50;
  let total: number | undefined;
  let sawShortPage = false;
  while (total === undefined || ids.size < total) {
    // Count every validated upstream row, including works filtered out below.
    const offset = ids.size;
    const params = new URLSearchParams({ type: '2', year: String(year), month: String(month), limit: String(limit), offset: String(offset) });
    const response = await upstream.request('https://api.bgm.tv/v0/subjects?' + params, { background: true, redirect: 'error', timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 });
    const raw = JSON.parse(response.bytes.toString()) as unknown;
    if (!isRecord(raw) || typeof raw.total !== 'number' || !Number.isSafeInteger(raw.total) || raw.total < 0 ||
        raw.total > 1000 || raw.offset !== offset || !Array.isArray(raw.data)) throw Error('条目列表格式异常');
    total ??= raw.total;
    const expected = Math.min(limit, total - offset);
    if (total !== raw.total || raw.data.length > expected) throw Error('条目分页异常');
    // A short page can still have a readable tail. Allow one recovery per month.
    if (raw.data.length < expected) {
      if (!raw.data.length || sawShortPage) throw Error('条目分页异常');
      sawShortPage = true;
    }
    for (const s of raw.data) {
      if (!isRecord(s) || !positive(s.id) || ids.has(s.id) || s.type !== 2) throw Error('条目标识异常');
      ids.add(s.id);
      const type = s.platform === 'TV' ? 'tv' : s.platform === 'WEB' ? 'web'
        : s.platform === '剧场版' || s.platform === 'MOVIE' ? 'movie' : s.platform === 'OVA' ? 'ova' : null;
      if (s.nsfw === true || !type || typeof s.name !== 'string' || !s.name.trim() || !(isReleaseType(type) ? releaseTitle : eligibleTitle)(s.name)
        || !calendarDay(s.date) || Number(s.date.slice(0, 4)) !== year || Number(s.date.slice(5, 7)) !== month) continue;
      // Compilations sometimes have an entirely new title. Check the description as well.
      if (typeof s.summary === 'string' && /特別編集版|総集編|总集篇|再編集版|再放送版|ベストエピソード投票|プロモーション映像/.test(s.summary.slice(0, 400))) continue;
      const site = Array.isArray(s.infobox) ? s.infobox.find(i => isRecord(i) && i.key === '官方网站')?.value : null;
      subjects.push({ bangumiId: s.id, title: s.name.trim(), titleCn: typeof s.name_cn === 'string' ? s.name_cn.trim() : '',
        type, begin: s.date, officialSite: webAddress(site),
        sourceUrl: 'https://bgm.tv/subject/' + s.id, episodes: positive(s.eps) ? s.eps : null, preview: bangumiPreview(s) });
    }
  }
  return subjects;
}

interface Batch { at: number; works: Candidate[]; months: Record<number, Subject[]> }
interface State { batches: Record<string, Batch>; additions: Addition[]; review: Review[] }
function readState(raw: unknown): State {
  if (!isRecord(raw) || !isRecord(raw.batches)) throw Error('补充缓存异常');
  const batches: Record<string, Batch> = {};
  for (const [season, batch] of Object.entries(raw.batches)) {
    if (!validSeason(season) || !isRecord(batch) || !positive(batch.at) || !isRecord(batch.months) ||
        !Array.isArray(batch.works) || !batch.works.length || !batch.works.every(w => isRecord(w) && positive(w.id)
          && typeof w.title === 'string' && w.title.trim() && (w.type === 'tv' || w.type === 'web' || isReleaseType(w.type))
          && w.season === season && (w.site === null || webAddress(w.site)) && (w.date === '' || calendarDay(w.date))
          && (w.mal === null || positive(w.mal)) && (w.episodes === null || positive(w.episodes)))) throw Error('补充缓存异常');
    const months: Batch['months'] = {};
    for (const [month, rows] of Object.entries(batch.months)) {
      if (!Array.isArray(rows) || !rows.every(r => isRecord(r) && (r.episodes === null || positive(r.episodes))
        && calendarDay(r.begin) && seasonFrom(r.begin) === season && Number(r.begin.slice(5, 7)) === Number(month))) throw Error('条目月份异常');
      months[Number(month)] = readAdditions(rows).map((a, i) => ({
        ...a, episodes: rows[i].episodes, preview: bangumiPreview(rows[i].preview),
      }));
    }
    batches[season] = { at: batch.at, works: batch.works, months };
  }
  const review: Review[] = [];
  if (Array.isArray(raw.review)) for (const row of raw.review) {
    if (!isRecord(row) || !positive(row.id) || typeof row.issue !== 'string' ||
        !/^(ambiguous|identity|episodes|date|season|media|unmatched|evidence)$/.test(row.issue)) continue;
    review.push({ id: row.id, issue: row.issue, ...(positive(row.bangumiId) ? { bangumiId: row.bangumiId } : {}) });
  }
  return { batches, additions: readAdditions(raw.additions), review };
}

export class AnnictCatalog {
  fetchedAt: string | null = null;
  private state: State = { batches: {}, additions: [], review: [] };
  private retryAt = 0;
  constructor(private readonly access: string | undefined, private readonly store: CacheStore, private readonly upstream: UpstreamClient) {}
  async initialize() {
    const cached = await this.store.read(key, readState);
    if (cached) { this.state = cached.data; this.fetchedAt = cached.fetchedAt; }
  }
  restore(state: unknown, at: string) {
    this.state = readState(state);
    this.fetchedAt = at;
  }
  get additions() { return this.state.additions; }
  get snapshot() { return this.state; }
  *previews() {
    for (const batch of Object.values(this.state.batches)) {
      for (const month of Object.values(batch.months)) for (const subject of month) {
        if (subject.preview) yield { id: 'bgm:' + subject.bangumiId, at: batch.at, preview: subject.preview };
      }
    }
  }
  private due(season: string, now: number) {
    const batch = this.state.batches[season];
    return !batch || now < batch.at || now - batch.at >= DAY || Object.keys(batch.months).length !== 3;
  }
  dueNow(now: Date) {
    return !!this.access && now.getTime() >= this.retryAt && seasons(now).some(s => this.due(s, now.getTime()));
  }
  async refresh(now: Date, catalog: Anime[]) {
    if (!this.access || !this.dueNow(now)) return;
    const at = now.getTime();
    this.retryAt = at + 3_600_000;
    const active = seasons(now);
    const batches: Record<string, Batch> = {};
    let failed = false;
    for (const season of active) {
      const previous = this.state.batches[season];
      if (previous) batches[season] = previous;
      if (!this.due(season, at)) continue;
      try {
        const works = previous && at >= previous.at && at - previous.at < DAY
          ? previous.works : await worksFor(season, this.access, this.upstream);
        const [year, q] = season.split('-').map(Number);
        const months = works === previous?.works ? { ...previous.months } : {};
        for (let month = q * 3 - 2; month <= q * 3; month++) {
          if (months[month]) continue;
          try { months[month] = await monthSubjects(year, month, this.upstream); }
          catch { failed = true; }
        }
        batches[season] = { works, months, at: works === previous?.works ? previous.at : at };
      } catch { failed = true; }
    }
    const entries = Object.values(batches);
    const { additions, review } = reconcile(catalog, entries.flatMap(b => b.works), entries.flatMap(b => Object.values(b.months).flat()));
    const retained = new Map(this.state.additions.map(a => [a.bangumiId, a]));
    let added = 0, updated = 0;
    for (const entry of additions) {
      // An incomplete quarter may hide a second work with the same name.
      const batch = batches[seasonFrom(entry.begin)];
      if (!batch || Object.keys(batch.months).length !== 3) continue;
      const old = retained.get(entry.bangumiId);
      if (old) {
        if (old.title !== entry.title || old.type !== entry.type || (old.malId && entry.malId && old.malId !== entry.malId)) continue;
        const merged = { ...old, ...entry, titleCn: entry.titleCn || old.titleCn, officialSite: entry.officialSite ?? old.officialSite };
        if (JSON.stringify(old) === JSON.stringify(merged)) continue;
        retained.set(entry.bangumiId, merged);
        updated++;
      } else {
        retained.set(entry.bangumiId, entry);
        added++;
      }
    }
    const state = { batches, additions: [...retained.values()], review };
    await this.store.write(key, state, now.toISOString());
    this.fetchedAt = now.toISOString();
    this.state = state;
    if (!failed) this.retryAt = 0;
    return { failed, added, updated, review: review.length };
  }
}
