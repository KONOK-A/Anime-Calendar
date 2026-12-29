import type { DatabaseSync } from 'node:sqlite';
import { effectiveActiveIds } from '../../shared/schedule.js';
import type { Anime, CatalogSnapshot } from '../../shared/types.js';
import type { ArchiveRow } from '../archive.js';
import { bangumiPreview, type BangumiPreview } from '../bangumi-preview.js';
import { canonicalSnapshot, readCatalog, writeCatalog, type LocalCatalog } from './catalog.js';
import type { prepareDiscovery } from './discovery.js';
import { ratingTime } from '../rating-policy.js';
import { writeSources } from './sources.js';
import type { loadResources } from './resources.js';

type Preview = BangumiPreview & { at: number; imageAt: number };
type History = Pick<ArchiveRow, 'summary' | 'tags' | 'episodes' | 'date' | 'rating' | 'duration'>;

// The API keeps using the last committed view throughout a refresh, including
// the time spent waiting on other publishers. Install this result only after COMMIT.
export function readPublication(db: DatabaseSync, reuse?: { snapshot: CatalogSnapshot; byId: Map<string, Anime> }) {
  const state = db.prepare("SELECT context_json, accepted_count FROM sync_state WHERE source='projection'").get();
  if (!state) return null;
  // A 304 can advance source timestamps without changing any work or airing rule.
  let snapshot: CatalogSnapshot;
  if (reuse) {
    const catalog = db.prepare("SELECT context_json FROM sync_state WHERE source='catalog'").get()!;
    snapshot = { ...reuse.snapshot, fetchedAt: JSON.parse(String(catalog.context_json)).fetchedAt };
  } else snapshot = readCatalog(db);
  if (!snapshot.items.length || snapshot.items.length !== state.accepted_count) throw new Error('数据库目录不完整。');
  const warnings: string[] = state.context_json ? JSON.parse(String(state.context_json)).warnings
    : snapshot.warnings.filter(w => !w.endsWith('仍在放送名单中，但已有结束日期；不继续展开周期。'));
  const byId = reuse?.byId ?? new Map(snapshot.items.map(item => [item.id, item]));
  if (!reuse) {
    const aliases = db.prepare(`SELECT alias.public_id, main.public_id AS canonical FROM public_ids alias
      JOIN public_ids main ON main.anime_id=alias.anime_id AND main.main=1 WHERE alias.main=0`);
    for (const row of aliases.iterate()) {
      const item = byId.get(String(row.canonical));
      if (item) byId.set(String(row.public_id), item);
    }
  }
  const previews = new Map<string, Preview>();
  for (const row of db.prepare("SELECT * FROM resources WHERE kind='preview'").iterate()) {
    const value = JSON.parse(String(row.payload_json)), preview = bangumiPreview(value);
    const at = Date.parse(String(row.fetched_at));
    const id = byId.get('bgm:' + row.source_key)?.id;
    if (preview && id) previews.set(id, { ...preview, at, imageAt: value.imageAt ?? at });
  }
  const archive = db.prepare("SELECT accepted_at,revision FROM sync_state WHERE source='archive'").get();
  const publishedAt = String(archive?.accepted_at ?? '');
  const lookup = db.prepare(`SELECT payload_json FROM resources WHERE kind='archive' AND source_key=?`);
  function history(item: Anime): History | undefined {
    if (!item.bangumiId) return;
    const row = lookup.get(String(item.bangumiId));
    return row ? JSON.parse(String(row.payload_json)) : undefined;
  }
  return { snapshot, warnings, byId, active: effectiveActiveIds(snapshot), previews, publishedAt, archiveAt: ratingTime(publishedAt), history, archiveRevision: archive?.revision };
}
export type Publication = NonNullable<ReturnType<typeof readPublication>>;

export function writePublication(db: DatabaseSync, local: LocalCatalog, at: Date,
  resources: Awaited<ReturnType<typeof loadResources>>, discovery: Awaited<ReturnType<typeof prepareDiscovery>>, live = false) {
  const expected = canonicalSnapshot(db, local.snapshot);
  const { sameCatalog, sameArchive } = writeSources(db, local, expected, at.toISOString());
  if (!live || !sameCatalog) writeCatalog(db, local, expected);
  // A withdrawn calendar entry must not keep contributing an old preview score.
  db.exec("DELETE FROM ratings WHERE provider='bangumi' AND feed='preview'; DELETE FROM resources WHERE kind='preview'");
  resources.write(db, live && sameCatalog && sameArchive);
  discovery?.publish(at.toISOString());
  return { expected, sameCatalog };
}

export function timedCatalog(snapshot: CatalogSnapshot, baseWarnings: string[], at: number) {
  const active = effectiveActiveIds(snapshot);
  const reviews = new Map(snapshot.overrides.rules?.map(row => [row.animeId, row]));
  const reviewed = new Set<string>();
  const missing = new Set<string>();
  const conflicts: string[] = [];
  let boundary = Infinity;
  for (const item of snapshot.items) {
    const review = reviews.get(item.id);
    const applied = review && item.scheduleSource === review.sourceUrl;
    if (applied) reviewed.add(item.id);
    if (active.has(item.id) && !item.networkAiring && !applied) missing.add(item.id);
    if (!item.rule.end) continue;
    const end = Date.parse(item.rule.end);
    if (end >= at) boundary = Math.min(boundary, end + 1);
    const verifiedEnd = applied && Date.parse(review.end ?? '') === end;
    if (active.has(item.id) && end < at && !verifiedEnd && item.resumeDate === undefined) {
      conflicts.push(`来源冲突：${item.title}（${item.id}）仍在放送名单中，但已有结束日期；不继续展开周期。`);
    }
  }
  // The projection checkpoint retains the raw diagnostics, including those
  // from older databases. A rejected candidate is not a failed data source.
  const warnings = baseWarnings.filter(message => {
    if (message.endsWith(' 的周期疑似来自共用播放页的旧季，未采用。')) {
      const id = message.split(' ', 1)[0];
      return missing.has(id);
    }
    const match = /^来源冲突：.*（(bgm:\d+|bd:[\w-]+)）采用官方网络排期；原平台 /.exec(message);
    return !match || !reviewed.has(match[1]);
  });
  warnings.push(...conflicts);
  return { snapshot: { ...snapshot, warnings }, at, boundary };
}
