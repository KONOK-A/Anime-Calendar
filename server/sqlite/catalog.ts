import type { DatabaseSync } from 'node:sqlite';
import type { Anime, CatalogSnapshot, EventOverride } from '../../shared/types.js';
import { effectiveActiveIds } from '../../shared/schedule.js';
import { filmarksKey, filmarksUrlFromKey, parseFilmarksUrl } from '../../shared/filmarks.js';
import { reconcile } from '../catalog-supplement.js';
import type { AnimeService } from '../service.js';

export type LocalCatalog = Awaited<ReturnType<typeof AnimeService.readLocalCatalog>>;

// Only an explicit, reviewed match may claim an additional public ID. Never infer it from a title.
export function registerAlias(db: DatabaseSync, primary: string, alias: string) {
  if (!/^(bgm:[1-9]\d*|bd:[\w-]+)$/.test(alias) || alias.length >= 120) throw new Error('无效的作品别名 ID。');
  const owner = db.prepare('SELECT anime_id FROM public_ids WHERE public_id=? AND main=1').get(primary);
  if (!owner) throw new Error('原作品主 ID 不存在。');
  const existing = db.prepare('SELECT anime_id FROM public_ids WHERE public_id=?').get(alias);
  if (existing?.anime_id === owner.anime_id) return;
  if (existing) throw new Error('公开 ID 已属于另一部作品。');
  db.prepare('INSERT INTO public_ids(public_id,anime_id,main) VALUES(?,?,0)').run(alias, owner.anime_id);
}

export function canonicalSnapshot(db: DatabaseSync, source: CatalogSnapshot): CatalogSnapshot {
  const aliases = new Map(db.prepare(`SELECT p.public_id, m.public_id AS main_id FROM public_ids p
    JOIN public_ids m ON m.anime_id=p.anime_id AND m.main=1 WHERE p.main=0`).all()
    .map(row => [String(row.public_id), String(row.main_id)]));
  if (!aliases.size) return source;
  const resolve = (id: string) => aliases.get(id) ?? id;
  const ref = <T extends { animeId: string }>(row: T) => ({ ...row, animeId: resolve(row.animeId) });
  const o = source.overrides;
  return { ...source, items: source.items.map(a => ({ ...a, id: resolve(a.id) })),
    activeIds: [...new Set(source.activeIds.map(resolve))],
    overrides: { ...o, active: o.active.map(ref), rules: o.rules?.map(ref), events: o.events.map(ref), platforms: o.platforms?.map(ref) } };
}

export function writeCatalog(db: DatabaseSync, local: LocalCatalog, snapshot: CatalogSnapshot) {
  const primary = new Map(db.prepare('SELECT public_id, anime_id FROM public_ids WHERE main=1').all()
    .map(row => [String(row.public_id), Number(row.anime_id)]));
  const save = db.prepare(`INSERT INTO anime(id,title,original_title,type,season,begin_raw,official_site,source_url,
      sort_order,listed,active,aliases_json,platforms_json,reviewed,episodes,extra_json)
    VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title,original_title=excluded.original_title,
      type=excluded.type,season=excluded.season,begin_raw=excluded.begin_raw,official_site=excluded.official_site,
      source_url=excluded.source_url,sort_order=excluded.sort_order,listed=1,active=excluded.active,
      aliases_json=excluded.aliases_json,platforms_json=excluded.platforms_json,reviewed=excluded.reviewed,
      episodes=excluded.episodes,extra_json=excluded.extra_json`);
  const addId = db.prepare('INSERT INTO public_ids(public_id,anime_id,main) VALUES(?,?,1)');
  const link = db.prepare('INSERT INTO external_links(anime_id,provider,external_key,origin) VALUES(?,?,?,?)');
  const rule = db.prepare('INSERT OR REPLACE INTO airing_rules(anime_id,channel,anchor,frequency,raw,ends_at,network_json) VALUES(?,?,?,?,?,?,?)');
  const event = db.prepare('INSERT INTO airing_events(seq,anime_id,at,original_at,status,source_url,extra_json) VALUES(?,?,?,?,?,?,?)');
  const active = effectiveActiveIds(snapshot);
  const origins = new Map<number, string>();
  for (const a of local.annict.additions) origins.set(a.bangumiId, 'annict');
  for (const a of local.additions) origins.set(a.bangumiId, 'editorial');
  for (const a of local.base.items) if (a.bangumiId) origins.set(a.bangumiId, 'bangumi-data');
  const batches = Object.values(local.annict.batches).filter(b => Object.keys(b.months).length === 3);
  const { confirmed } = reconcile([], batches.flatMap(b => b.works), batches.flatMap(b => Object.values(b.months).flat()));
  const seen = new Set<string>();
  // Retain the identity, links and last known metadata of titles absent from this snapshot.
  db.exec('UPDATE anime SET listed=0, active=0 WHERE listed=1; DELETE FROM airing_events');
  // Annict only returns the current and next season. Rolling out of that window does not invalidate a verified match.
  const resetLinks = db.prepare("DELETE FROM external_links WHERE anime_id=? AND provider<>'annict'");
  const addAnnict = db.prepare(`INSERT INTO external_links(anime_id,provider,external_key,origin)
    VALUES(?,'annict',?,'annict') ON CONFLICT(anime_id,provider) DO NOTHING`);
  for (const [order, item] of snapshot.items.entries()) {
    const { id, title, originalTitle, type, season, begin, officialSite, sourceUrl, platforms, aliases,
      reviewedEpisodes, externalIds, bangumiId, filmarksUrl, broadcastRule, rule: network, networkAiring, ...extra } = item;
    if (seen.has(id)) throw new Error('多条来源记录指向同一主 ID，已停止导入。');
    seen.add(id);
    const existing = primary.get(id);
    const result = save.run(existing ?? null, title, originalTitle, type, season, begin, officialSite, sourceUrl, order,
      Number(active.has(id)), JSON.stringify(aliases), JSON.stringify(platforms),
      Number(reviewedEpisodes !== undefined), reviewedEpisodes ?? null, JSON.stringify(extra));
    const key = existing ?? Number(result.lastInsertRowid);
    if (!existing) { addId.run(id, key); primary.set(id, key); }
    else resetLinks.run(key);
    const origin = bangumiId ? origins.get(bangumiId) ?? 'archive' : 'bangumi-data';
    if (bangumiId) {
      link.run(key, 'bangumi', String(bangumiId), origin);
      const annict = confirmed.get(bangumiId);
      if (annict && origin === 'annict') addAnnict.run(key, String(annict));
    }
    const sourceId = local.snapshot.items[order]!.id;
    const reviewed = local.ratingLinks.get(sourceId), auto = local.autoLinks.get(sourceId);
    for (const provider of ['mal', 'aniList'] as const) {
      const external = externalIds?.[provider];
      if (external) link.run(key, provider.toLowerCase(), String(external), reviewed?.[provider]?.id === external ? 'editorial' : auto?.[provider] === external ? 'rating-map' : origin);
    }
    const film = parseFilmarksUrl(filmarksUrl);
    if (film) link.run(key, 'filmarks', filmarksKey(film), 'editorial');
    const { rule: _rule, ...networkInfo } = networkAiring ?? {};
    rule.run(key, 'broadcast', broadcastRule.anchor, broadcastRule.frequency, broadcastRule.raw, broadcastRule.end, null);
    rule.run(key, 'network', network.anchor, network.frequency, network.raw, network.end, networkAiring ? JSON.stringify(networkInfo) : null);
  }
  for (const [index, entry] of snapshot.overrides.events.entries()) {
    const { animeId, at, originalAt, status, sourceUrl, ...extra } = entry;
    const key = primary.get(animeId);
    if (!key) throw new Error('单次排期缺少对应作品。');
    event.run(index, key, at, originalAt ?? null, status, sourceUrl, JSON.stringify(extra));
  }
}

// Rebuild from the relational rows, not from a second serialized copy of the catalog.
export function readCatalog(db: DatabaseSync): CatalogSnapshot {
  const context = db.prepare("SELECT context_json FROM sync_state WHERE source='catalog' AND scope='all'").get();
  if (!context) throw new Error('数据库尚未导入目录。');
  const snapshot: CatalogSnapshot = JSON.parse(String(context.context_json));
  const items = new Map<number, Anime>();
  const rows = db.prepare(`SELECT a.*, p.public_id FROM anime a JOIN public_ids p ON a.id=p.anime_id AND p.main=1
    WHERE listed=1 ORDER BY sort_order`);
  for (const row of rows.iterate()) {
    items.set(Number(row.id), {
      ...JSON.parse(String(row.extra_json)), id: row.public_id, bangumiId: null,
      title: row.title, originalTitle: row.original_title, type: row.type, season: row.season,
      begin: row.begin_raw, officialSite: row.official_site, sourceUrl: row.source_url,
      aliases: JSON.parse(String(row.aliases_json)), platforms: JSON.parse(String(row.platforms_json)),
      ...(row.reviewed ? { reviewedEpisodes: row.episodes } : {}),
    });
  }
  for (const r of db.prepare('SELECT * FROM external_links').iterate()) {
    const item = items.get(Number(r.anime_id));
    if (!item) continue;
    if (r.provider === 'bangumi') item.bangumiId = Number(r.external_key);
    if (r.provider === 'filmarks') item.filmarksUrl = filmarksUrlFromKey(String(r.external_key));
    if (r.provider === 'mal' || r.provider === 'anilist') {
      (item.externalIds ??= {})[r.provider === 'mal' ? 'mal' : 'aniList'] = Number(r.external_key);
    }
  }
  for (const r of db.prepare('SELECT * FROM airing_rules').iterate()) {
    const item = items.get(Number(r.anime_id));
    if (!item) continue;
    const value = { anchor: r.anchor, frequency: r.frequency, raw: r.raw, end: r.ends_at } as Anime['rule'];
    if (r.channel === 'broadcast') item.broadcastRule = value;
    else {
      item.rule = value;
      if (r.network_json) item.networkAiring = { ...JSON.parse(String(r.network_json)), rule: value };
    }
  }
  const events: EventOverride[] = [];
  for (const e of db.prepare(`SELECT e.*, p.public_id FROM airing_events e JOIN public_ids p
      ON p.anime_id=e.anime_id AND p.main=1 ORDER BY seq`).iterate()) {
    events.push({ ...JSON.parse(String(e.extra_json)), animeId: e.public_id, at: e.at, status: e.status,
      sourceUrl: e.source_url, ...(e.original_at ? { originalAt: e.original_at } : {}) });
  }
  return { ...snapshot, items: [...items.values()], overrides: { ...snapshot.overrides, events } };
}
