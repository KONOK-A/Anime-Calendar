import { afterEach, expect, it } from 'vitest';
import { openDatabase } from '../server/sqlite/database.js';
import { MultiRatingService } from '../server/multi-ratings';
import { UpstreamClient } from '../server/upstream';
let db: ReturnType<typeof openDatabase>;
const services: MultiRatingService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) { await service.drain(); service.close(); }
  db.close();
});
it('没有官方客户端凭据时直接读取MAL作品聚合分，不调用已停运的Jikan公共接口', async () => {
  db = openDatabase(':memory:');
  const calls: string[] = [], upstream = new UpstreamClient(async url => {
    calls.push(url);
    if (url !== 'https://myanimelist.net/anime/59787') throw new Error('Unexpected score source');
    return new Response('<html><head><link rel="canonical" href="https://myanimelist.net/anime/59787/Romelia_Senki"></head><body><div itemprop="aggregateRating" itemscope itemtype="http://schema.org/AggregateRating"><span itemprop="ratingValue">7.26</span><span itemprop="ratingCount">3717</span></div></body></html>');
  });
  const service = new MultiRatingService({ db, upstream, now: () => new Date('2026-10-31T00:00:00Z') }); services.push(service);
  const result = await service.get({ id: 'bgm:511936', bangumiId: 511936, externalIds: { mal: 59787 } }, { rating: { score: 6.5, total: 355, rank: null }, fetchedAt: '2026-10-31T00:00:00Z' }, true);
  expect(result.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 7.26, votes: 3717, status: 'ready' });
  expect(calls).toEqual(['https://myanimelist.net/anime/59787']);
  expect(result).toMatchObject({ count: 2, score: 6.9 });
});
it('MAL返回只有canonical的页面壳时保留旧分，不将结构缺失缓存成未评分', async () => {
  db = openDatabase(':memory:');
  const fetchedAt = '2026-10-29T00:00:00Z';
  db.prepare("INSERT INTO ratings VALUES('mal','59787',7.26,3717,'ready',?,'mal-page')").run(fetchedAt);
  const upstream = new UpstreamClient(async () => new Response('<html><head><link rel="canonical" href="https://myanimelist.net/anime/59787/Romelia_Senki"></head></html>'));
  const service = new MultiRatingService({ db, upstream, now: () => new Date('2026-10-31T00:00:00Z') }); services.push(service);
  const result = await service.get({ id: 'bgm:511936', bangumiId: 511936, externalIds: { mal: 59787 } }, { rating: null, fetchedAt: null }, true);
  expect(result.sources.find(source => source.provider === 'mal')).toMatchObject({ score: 7.26, votes: 3717, fetchedAt, status: 'ready', error: expect.any(String) });
  const stored = db.prepare("SELECT score,fetched_at FROM ratings WHERE provider='mal' AND external_key='59787'").get();
  expect(stored).toEqual({ fetched_at: fetchedAt, score: 7.26 });
});
