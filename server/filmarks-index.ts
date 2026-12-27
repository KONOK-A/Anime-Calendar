import { parseFilmarksUrl } from '../shared/filmarks.js';
import { dateKey } from '../shared/schedule.js';
import type { Anime } from '../shared/types.js';
import { filmarksStructuredData } from './rating-providers.js';
import { instant, isRecord } from './normalize.js';
import { calendarDay, releaseTitle } from './release.js';

type Work = Pick<Anime, 'id' | 'originalTitle' | 'aliases' | 'type' | 'edition' | 'begin'>;
export interface FilmarksListing { title: string; date: string; url: string }
interface Match { id: string; url: string; basis: 'original' | 'alias' | 'review'; days: number }

/** Only retain work identity from a public directory. The score and vote
 * count still come from the verified detail page, never from review cards. */
export function parseFilmarksDirectory(html: string, kind: 'movie' | 'anime'): FilmarksListing[] {
  const list = filmarksStructuredData(html).find(node => node['@type'] === 'ItemList');
  if (kind === 'anime' && (!Array.isArray(list?.itemListElement) || !list.itemListElement.length) &&
      /<title>\d{4}年製作アニメ\s+おすすめ人気ランキング\s+0作品\s*\|\s*Filmarksアニメ<\/title>/u.test(html)) return [];
  if (!Array.isArray(list?.itemListElement)) throw new Error('Filmarks 目录缺少作品列表。');
  const cards = html.split('p-content-cassette__title-wrapper').slice(1)
    .map(card => card.split('p-content-cassette__reviews', 1)[0]!);
  const rows: FilmarksListing[] = [];
  for (const row of list.itemListElement) {
    if (!isRecord(row) || typeof row.url !== 'string' || typeof row.name !== 'string' || !row.name.trim()) continue;
    const link = parseFilmarksUrl(row.url);
    if (!link || ('movieId' in link) !== (kind === 'movie')) continue;
    const path = new URL(row.url).pathname;
    const blocks = cards.filter(card => card.includes('href="' + path + '"'));
    const head = blocks.length === 1 ? blocks[0]!.split(/p-content-cassette__(?:synopsis|rate|people)/, 1)[0]! : '';
    const text = head.replace(/<[^>]+>/g, ' ').replaceAll('&amp;', '&').replaceAll('&#39;', "'").replaceAll('&quot;', '"');
    const parts = text.match(/(?:公開|上映)日[：:]\s*(\d{4})年(\d\d)月(\d\d)日/);
    const date = parts?.slice(1).join('-');
    const title = row.name.trim();
    rows.push({ title, url: row.url, date: calendarDay(date) && text.includes(title) ? date : '' });
  }
  if (!rows.length) throw new Error('Filmarks 目录类型不符或缺少作品编号。');
  return rows;
}

function titleKey(title: string, movie: boolean) {
  const name = title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replaceAll('〜', '~')
    .replace(/[「」『』]/gu, '').replace(/[’‘]/gu, "'")
    .replace(/\((第[\d一二三四五六七八九十]+(?:期|クール|シリーズ)|[前後][篇編])\)/gu, '$1')
    .replace(/(\d+)(?:st|nd|rd|th)season/gu, 'season$1').replace(/シーズン(\d+)/gu, 'season$1');
  return movie ? name.replace(/^(映画|劇場版)/u, '') : name;
}

// A season can appear in several lists. Conflicting dates, series IDs or
// versions require a review even when only one matches the local listing.
function uniqueListings(rows: FilmarksListing[]) {
  const unique = new Map<string, (FilmarksListing & { movie: boolean }) | null>();
  for (const row of rows) {
    const link = parseFilmarksUrl(row.url);
    if (!link || !calendarDay(row.date)) continue;
    const movie = 'movieId' in link;
    const id = movie ? row.url : 'season/' + link.seasonId;
    const old = unique.get(id);
    if (old === undefined) unique.set(id, { ...row, movie });
    else if (old && (old.url !== row.url || old.date !== row.date ||
      titleKey(old.title, movie) !== titleKey(row.title, movie))) unique.set(id, null);
  }
  return unique.values();
}

// Offline only. The local catalog's existing Filmarks IDs are deliberately
// unavailable to the matcher. Aliases and special editions need review.
export function matchFilmarks(works: Work[], listings: FilmarksListing[]): Match[] {
  const names = new Map<string, Work[]>();
  for (const work of works) {
    const keys = new Set([work.originalTitle, ...work.aliases].map(name => titleKey(name, work.type === 'movie')));
    for (const key of keys) {
      if (!key) continue;
      const list = names.get(key) ?? [];
      list.push(work);
      names.set(key, list);
    }
  }
  const results = new Map<string, Match | null>();
  for (const row of uniqueListings(listings)) {
    if (!row || !releaseTitle(row.title)) continue;
    const movie = row.movie;
    const key = titleKey(row.title, movie);
    const first = !movie && key.replace(/(?:第[1一]期|season1)$/u, '');
    const exact = names.get(key);
    const candidates = new Set(exact);
    if (first && first !== key) for (const item of names.get(first) ?? []) candidates.add(item);
    const matches: Match[] = [];
    for (const work of candidates) {
      if ((work.type === 'movie') !== movie) continue;
      const stamp = instant(work.begin);
      const start = stamp ? dateKey(stamp, 'Asia/Tokyo') : work.begin;
      if (!calendarDay(start)) continue;
      const days = Math.abs(Date.parse(start) - Date.parse(row.date)) / 86_400_000;
      const standalone = work.type === 'ova' || work.edition;
      if (days > (standalone || movie ? 0 : 1)) continue;
      const original = key === titleKey(work.originalTitle, movie);
      if (standalone && (!original || !/(?:ova|oad|oav|特別[編篇]|スペシャル|番外編)/u.test(key))) continue;
      const basis = standalone || !exact?.includes(work) ? 'review' : original ? 'original' : 'alias';
      matches.push({ id: work.id, url: row.url, basis, days });
    }
    const [match] = matches;
    if (matches.length !== 1 || !match || !/^bgm:[1-9]\d*$/.test(match.id)) continue;
    results.set(match.id, results.has(match.id) ? null : match);
  }
  return [...results.values()].filter((match): match is Match => !!match);
}
