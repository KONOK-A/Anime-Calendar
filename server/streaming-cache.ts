import { effectiveActiveIds, seasonFrom, seasonLabel } from '../shared/schedule.js';
import type { CatalogSnapshot } from '../shared/types.js';
import type { CacheStore } from './cache.js';
import type { UpstreamClient } from './upstream.js';
import { mergeStreamingRecords, normalizeStreamingData, normalizeStreamingSchedulePage, streamingPageShrank,
  type StreamingSchedulePage, type StreamingScheduleRecord } from './streaming-sources.js';

const HOUR = 3_600_000;
type Context = Pick<CatalogSnapshot, 'items' | 'activeIds' | 'overrides'>;
interface Page { records: StreamingScheduleRecord[]; fetchedAt?: string; retryAt?: number }

// Keep a season's records, accepted timestamp and retry deadline together. Only
// the accepted data and the projection used for this publication reach SQLite.
export class StreamingCache {
  private readonly pages = new Map<string, Page>();
  private seed: StreamingScheduleRecord[] = [];
  revision = 0;

  constructor(private readonly store: CacheStore, private readonly upstream: UpstreamClient,
    private readonly now: () => Date, private readonly issues: Map<string, string>) {}

  loadSeed(data: unknown) { this.seed = normalizeStreamingData(data).records; }

  restore(pages: (StreamingSchedulePage & { fetchedAt: string })[]) {
    for (const { season, records, fetchedAt } of pages) this.pages.set(season, { records, fetchedAt });
  }

  get records() {
    const pages = [...this.pages.keys()].sort().map(season => this.pages.get(season)!.records);
    return mergeStreamingRecords(this.seed, ...pages);
  }

  snapshot(records: StreamingScheduleRecord[]) {
    return new Map([...this.pages].map(([season, page]) => [season, {
      fetchedAt: page.fetchedAt ?? null, page: page.records, records: records.filter(r => r.season === season),
    }]));
  }

  private seasons(context: Context) {
    const now = this.now(), current = seasonFrom(now.toISOString());
    const [year, quarter] = current.split('-').map(Number);
    const previous = quarter === 1 ? `${year - 1}-4` : `${year}-${quarter - 1}`;
    // Include next quarter in its final four weeks of lead time.
    const next = seasonFrom(new Date(now.getTime() + 28 * 24 * HOUR).toISOString());
    const required = new Set([current]), refresh = new Set([current]), supported = new Set<string>();
    const active = effectiveActiveIds(context);
    for (const item of context.items) {
      const airing = active.has(item.id);
      if ((item.season === next && !airing) || (item.season === previous && airing)) refresh.add(item.season);
      if (airing && /^20\d{2}-[1-4]$/.test(item.season)) required.add(item.season);
      if ((item.season === previous || item.season === current || item.season === next) && !supported.has(item.season)
          && item.platforms.some(platform => /^https:\/\/(?:www\.)?video\.unext\.jp\/title\/SID\d+/.test(platform.url))) {
        supported.add(item.season);
      }
    }
    for (const season of refresh) required.add(season);
    return { current, required, refresh: [...refresh].filter(s => supported.has(s)) };
  }

  private due(season: string) {
    const page = this.pages.get(season), now = this.now().getTime();
    return (page?.retryAt ?? 0) <= now && (!page?.fetchedAt || now - Date.parse(page.fetchedAt) >= 24 * HOUR);
  }

  needsRefresh(context: Context) {
    const { refresh, required } = this.seasons(context);
    return required.size !== this.pages.size || [...required].some(season => !this.pages.has(season))
      || refresh.some(season => this.due(season));
  }

  async load(context: Context, mode: 'offline' | 'all' | 'stale' = 'offline') {
    const { current, refresh, required } = this.seasons(context);
    const before = this.revision;
    this.store.retainStreamingSeasons(required);
    for (const season of this.pages.keys()) {
      if (required.has(season)) continue;
      this.pages.delete(season);
      this.issues.delete('streaming-' + season);
      this.revision++;
    }
    await Promise.all([...required].filter(s => !this.pages.has(s)).map(async season => {
      const stored = await this.store.read(`streaming-${season}`, raw => {
        const page = normalizeStreamingData(raw);
        if (page.season !== season) throw new Error('官方网络缓存季度不符');
        return page;
      });
      if (stored && streamingPageShrank(this.seed, stored.data.records)) {
        this.issues.set('streaming-' + season, '官方网络排期缓存条目异常减少，当前保留已有参考。');
        this.pages.set(season, { records: [] });
        return;
      }
      this.pages.set(season, { records: stored?.data.records ?? [], fetchedAt: stored?.fetchedAt });
      if (stored) this.revision++;
    }));
    if (mode !== 'offline') for (const season of refresh) {
      if (mode === 'all' && season === current || this.due(season)) await this.refresh(season);
    }
    return this.revision !== before;
  }

  private async refresh(season: string) {
    const [year, quarter] = season.split('-').map(Number);
    const issue = 'streaming-' + season;
    const cached = this.pages.get(season)!;
    const url = `https://www.video.unext.jp/season_anime/${['winter', 'spring', 'summer', 'autumn'][quarter - 1]}`;
    const reportFailure = (reason: string) => {
      cached.retryAt = this.now().getTime() + HOUR;
      this.issues.set(issue, `U-NEXT ${seasonLabel(season)}排期${reason}，保留已有参考。`);
    };
    let problem = '暂时无法获取';
    try {
      const response = await this.upstream.request(url, { background: true, headers: { accept: 'text/html' } });
      problem = '解析失败';
      const page = normalizeStreamingSchedulePage(response.bytes.toString('utf8'), url, season);
      if (page.records === null) {
        const now = this.now(), current = seasonFrom(now.toISOString());
        const waiting = season > current && page.season === `${year - 1}-${quarter}` && !cached.fetchedAt;
        if (season < current || waiting) {
          // A prerelease check must not postpone the first check of the new quarter in Beijing.
          const start = Date.UTC(year, (quarter - 1) * 3, 1) - 8 * HOUR;
          const tomorrow = now.getTime() + 24 * HOUR;
          cached.retryAt = waiting ? Math.min(tomorrow, start) : tomorrow;
          this.issues.delete(issue);
          return;
        }
        return reportFailure(`未更新，官网显示的是 ${seasonLabel(page.season)}`);
      }
      if (streamingPageShrank(this.records, page.records)) return reportFailure('条目异常减少');
      const at = this.now().toISOString();
      const records = mergeStreamingRecords(cached.records, page.records);
      problem = '未能保存';
      await this.store.write(issue, { season, records }, at);
      this.pages.set(season, { records, fetchedAt: at });
      this.issues.delete(issue);
      this.revision++;
    } catch { reportFailure(problem); }
  }
}
