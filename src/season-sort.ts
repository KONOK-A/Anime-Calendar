import type { Anime, AnimeRating, EventOverride, Timezone } from '../shared/types';
import { premiereDate } from '../shared/schedule';
import { validRating } from '../shared/ratings';
import { validRatingSummary, type RatingSummary } from '../shared/scores';
export type SeasonSort = 'premiere' | 'rating';
export function sortSeasonAnime(items: Anime[], sort: SeasonSort, ratings: ReadonlyMap<string, AnimeRating | RatingSummary | null>, zone: Timezone = 'Asia/Shanghai', events?: readonly EventOverride[]): Anime[] {
  const value = (rating: AnimeRating | RatingSummary | null | undefined) => validRatingSummary(rating) ? rating.score ?? -1 : validRating(rating) ? rating.score : -1;
  const ranked = items.map(item => ({
    item,
    date: premiereDate(item, zone, events) || '9999-12-31',
    score: sort === 'rating' ? value(ratings.get(item.id)) : 0,
  }));
  return ranked.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date) || a.item.id.localeCompare(b.item.id)).map(row => row.item);
}
