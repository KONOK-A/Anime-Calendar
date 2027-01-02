import { existsSync } from 'node:fs';
import { databaseName, openDatabase } from './sqlite/database.js';
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { archiveVersion } from './archive.js';
import { buildArchive, catalogReleaseIds, inspectArchive, publishArchive } from './archive-builder.js';
import { cleanupArchiveDownloads, downloadPrefix, downloadRelease, latestRelease, verifyRelease } from './archive-download.js';
import { configureNetwork } from './network.js';
import { runtimeConfig } from './runtime.js';

const start = performance.now();
let last = start, completed = 'start';
function report(stage: string, metrics: Record<string, number | string> = {}) {
  const now = performance.now();
  const { heapUsed, rss } = process.memoryUsage();
  console.log(JSON.stringify({
    event: 'archive-update', stage, ms: Math.round(now - last), elapsedMs: Math.round(now - start),
    heapMiB: Math.round(heapUsed / 2 ** 20), rssMiB: Math.round(rss / 2 ** 20),
    peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), ...metrics,
  }));
  last = now;
  completed = stage;
}

async function update() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const { dataDirectory } = runtimeConfig(process.env, root);
  const localFile = process.argv[2];
  report('start', { heapLimitMiB: Math.round(getHeapStatistics().heap_size_limit / 2 ** 20) });
  await mkdir(dataDirectory, { recursive: true });
  if (!localFile) report('cleanup', await cleanupArchiveDownloads(dataDirectory));
  await configureNetwork();
  const release = await latestRelease();
  report('release', { snapshot: release.publishedAt, bytes: release.size });
  const previous = await inspectArchive(dataDirectory);
  const old = previous.snapshot;
  if (old?.version === archiveVersion && old.digest === release.digest && old.hasDiscovery) {
    report('unchanged', { indexed: old.count });
    return;
  }
  report('check', { previousRows: old?.count ?? 0 });
  const temp = localFile ? null : await mkdtemp(join(dataDirectory, downloadPrefix));
  const zip = localFile ? resolve(localFile) : join(temp!, release.filename);
  try {
    if (localFile) await verifyRelease(release, zip);
    else await downloadRelease(release, zip);
    report(localFile ? 'verify' : 'download', { bytes: release.size });
    const linked = await catalogReleaseIds(dataDirectory);
    const path = join(dataDirectory, databaseName);
    if (existsSync(path)) {
      const db = openDatabase(path, { readOnly: true });
      try {
        for (const row of db.prepare(`SELECT external_key FROM external_links l JOIN anime a ON a.id=l.anime_id
          WHERE a.listed=1 AND l.provider='bangumi'`).iterate()) linked.add(Number(row.external_key));
      } finally { db.close(); }
    }
    report('links', { linked: linked.size });
    const data = await buildArchive(zip, release, linked, report);
    const bytes = await publishArchive(dataDirectory, data, { previous, progress: report });
    report('publish', { snapshot: release.publishedAt, indexed: data.rows.length, bytes });
  } finally {
    if (temp) {
      await unlink(zip).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
      await rmdir(temp);
    }
  }
}
update().catch(() => {
  // Never log the raw error: download failures may contain signed URLs.
  report('failed', { after: completed });
  console.error('Bangumi Archive 更新未完成，请核对最后完成的阶段。');
  process.exitCode = 1;
});
