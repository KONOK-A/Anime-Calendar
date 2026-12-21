import type { AnimeRating } from '../shared/types';
import { ratingProviders, type ProviderRating, type RatingSummary } from '../shared/scores';

export interface RatingSourceRow extends ProviderRating { name: string; scoreLabel: string; votesLabel: string; note: string }

export function resolveRatingSummary(override: RatingSummary | null | undefined, live: RatingSummary | null | undefined, rating: AnimeRating | null | undefined, url: string, fetchedAt: string | null | undefined): RatingSummary | null {
  if (override !== undefined) return override;
  if (live && (!live.revalidating || live.count)) return live;
  if (!rating || !Number.isFinite(rating.score) || rating.score <= 0 || rating.score > 10) return live ?? null;
  const source: ProviderRating = { provider: 'bangumi', score: rating.score, maxScore: 10, votes: rating.total, url, fetchedAt: fetchedAt ?? null, status: 'ready' };
  // The detail may arrive before a queued multi-site confirmation. Never override an explicit "unrated".
  const pending = live?.sources.find(row => row.provider === 'bangumi' && row.url === url && row.status === 'unavailable');
  if (live && !pending) return live;
  return { ...live, score: rating.score, count: 1, fetchedAt: source.fetchedAt, sources: live ? live.sources.map(row => row === pending ? source : row) : [source] };
}

const providers = {
  bangumi: { name: 'Bangumi', maxScore: 10 },
  mal: { name: 'MyAnimeList', maxScore: 10 },
  filmarks: { name: 'Filmarks', maxScore: 5 },
  anilist: { name: 'AniList', maxScore: 100 },
} as const;
const statuses = { ready: '', unrated: '暂无评分', unlinked: '未匹配', unavailable: '暂不可用', disabled: '未启用' };

/** Distinguish a temporary single source from a settled average (including unlinked sites). */
export function ratingCaption(summary?: RatingSummary | null): string {
  if (summary?.count === 1 && (summary.sources.length < ratingProviders.length || summary.sources.some(source => source.status === 'unavailable'))) {
    const source = summary.sources.find(row => row.status === 'ready');
    if (source) return `${providers[source.provider].name} ${source.maxScore === 10 ? '评分' : '折算分'}`;
  }
  return '综合评分';
}

export function ratingSourceRows(summary: RatingSummary | null | undefined, loading = true): RatingSourceRow[] {
  return ratingProviders.map(provider => {
    const info = providers[provider], actual = summary?.sources.find(source => source.provider === provider);
    const source: ProviderRating = actual ?? { provider, score: null, maxScore: info.maxScore, votes: null, url: null, fetchedAt: null, status: 'unavailable' };
    if (source.expired) return { ...source, name: info.name, scoreLabel: '已过期', votesLabel: '未计入综合分',
      note: '超过 7 天未更新，获取新评分后会重新计入综合分。' };
    const pending = loading && source.status === 'unavailable' && !source.error;
    let note = source.status === 'disabled' && provider === 'anilist' ? 'AniList 评分已关闭，不计入综合分。' : source.error || (!actual && !pending ? '暂时没有拿到这个站的评分。' : '');
    if (provider === 'filmarks' && source.status === 'ready' && source.error && source.fetchedAt) {
      const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(new Date(source.fetchedAt));
      note = `更新失败，暂用 ${date} 的评分，最多保留 7 天。`;
    }
    const score = source.score !== null && Number.isInteger(source.score) && source.maxScore !== 100 ? source.score.toFixed(1) : String(source.score);
    const scoreLabel = source.status === 'ready' && source.score !== null ? `${score} / ${source.maxScore}` : pending ? '加载中' : statuses[source.status];
    return { ...source, name: info.name, scoreLabel, votesLabel: source.votes === null ? '人数未知' : `${source.votes.toLocaleString('zh-CN')} 人评分`, note };
  });
}
