import type { DatabaseSync } from 'node:sqlite';
import type { AnimeRating, CatalogSnapshot } from '../../shared/types.js';
import { validRating } from '../../shared/ratings.js';
import { ARCHIVE_RATING_AGE, type ArchiveIndex } from '../archive.js';
import { selectBangumiRating, type BangumiRatingSources } from '../rating-policy.js';
import { positive } from '../catalog-supplement.js';
import { isHistorical } from '../metadata.js';
import { ratingWriter } from './provider-ratings.js';
import type { BangumiPreview } from '../bangumi-preview.js';
import { importLegacyResources, timestamp } from './legacy.js';

export async function loadResources(directory: string | null, snapshot: CatalogSnapshot, archive: ArchiveIndex,
  previews: ReadonlyMap<string, { at: number; rating: AnimeRating | null; images?: BangumiPreview['images']; imageAt?: number }>, now: Date) {
  const time = now.getTime();
  const { resources, ratings, skipped } = directory
    ? await importLegacyResources(directory, snapshot, time)
    : { resources: [], ratings: [], skipped: 0 };
  const archived = new Map<string, BangumiRatingSources['archive']>();
  const publishedAt = timestamp(archive.publishedAt);
  for (const item of snapshot.items) {
    if (!positive(item.bangumiId)) continue;
    const key = String(item.bangumiId);
    const preview = previews.get(item.id);
    if (preview && (validRating(preview.rating) || preview.images?.card) && Number.isSafeInteger(preview.at) && preview.at >= 0 && preview.at <= time) {
      resources.push(['preview', key, new Date(preview.at).toISOString(), JSON.stringify(preview)]);
    }
    const row = archive.get(item);
    if (row && publishedAt && Date.parse(publishedAt) <= time) {
      const historical = isHistorical(item, row.date, archive.publishedAt, snapshot.activeIds, snapshot.overrides);
      const { id, name, cn, aliases, type, date, end, include, rating, tags, episodes, summary } = row;
      resources.push(['archive', key, publishedAt, JSON.stringify({ id, name, cn, aliases, type, date, end, include, rating, tags, episodes, summary })]);
      if (row.rating) archived.set(key, { historical, at: Date.parse(publishedAt), rating: row.rating });
    }
  }

  return {
    skipped,
    write(db: DatabaseSync, reuseArchive = false) {
      // Archive is a replaceable fallback. Recover the latest online observation even if its JSON file has been evicted.
      if (!reuseArchive) {
        db.exec("DELETE FROM ratings WHERE feed='archive'");
        if (!archive.partial) db.exec("DELETE FROM resources WHERE kind='archive'");
      }
      else if (publishedAt && time >= Date.parse(publishedAt) + ARCHIVE_RATING_AGE) {
        db.exec("DELETE FROM ratings WHERE feed='archive'");
      }
      const resource = db.prepare(`INSERT INTO resources(kind,source_key,fetched_at,payload_json) VALUES(?,?,?,?)
        ON CONFLICT(kind,source_key) DO UPDATE SET fetched_at=excluded.fetched_at,payload_json=excluded.payload_json
        WHERE excluded.fetched_at>resources.fetched_at`);
      for (const row of resources) if (!reuseArchive || row[0] !== 'archive') resource.run(...row);
      // The policy already chose one Bangumi observation. A tie may update
      // its feed, while an older import never overwrites a newer online score.
      const rating = ratingWriter(db);
      const sources = new Map<string, BangumiRatingSources>();
      for (const [key, archive] of archived) sources.set(key, { archive });
      for (const row of db.prepare(`SELECT kind, source_key, fetched_at, json_extract(payload_json,'$.rating') AS rating
          FROM resources WHERE kind IN ('detail','preview')`).iterate()) {
        const key = String(row.source_key), values = sources.get(key) ?? {};
        values[row.kind === 'detail' ? 'detail' : 'preview'] = { at: Date.parse(String(row.fetched_at)), rating: JSON.parse(String(row.rating)) };
        sources.set(key, values);
      }
      for (const [key, values] of sources) {
        const selected = selectBangumiRating(time, values);
        if (!selected) continue;
        const value = selected.rating;
        rating.run('bangumi', key, value?.score ?? null, value?.total ?? null,
          value ? 'ready' : 'unrated', new Date(selected.at).toISOString(), selected.feed);
      }
      for (const row of ratings) rating.run(...row);
    },
  };
}
