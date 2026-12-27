import { existsSync } from 'node:fs';
import { databaseName, openDatabase } from './sqlite/database.js';
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE_FILE, archiveVersion, readArchive } from './archive.js';
import { buildArchive, catalogReleaseIds, publishArchive } from './archive-builder.js';
import { downloadRelease, latestRelease, verifyRelease } from './archive-download.js';
import { configureNetwork } from './network.js';
import { runtimeConfig } from './runtime.js';

async function update() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const { dataDirectory } = runtimeConfig(process.env, root);
  await configureNetwork();
  const release = await latestRelease();
  const old = await readArchive(join(dataDirectory, ARCHIVE_FILE)).catch(() => null);
  if (old?.version === archiveVersion && old.digest === release.digest && old.discovery) {
    console.log('Bangumi Archive 已是最新快照，跳过下载。');
    return;
  }
  await mkdir(dataDirectory, { recursive: true });
  const localFile = process.argv[2];
  const temp = localFile ? null : await mkdtemp(join(dataDirectory, 'archive-'));
  const zip = localFile ? resolve(localFile) : join(temp!, release.filename);
  try {
    if (localFile) await verifyRelease(release, zip);
    else await downloadRelease(release, zip);
    const linked = await catalogReleaseIds(dataDirectory);
    const path = join(dataDirectory, databaseName);
    if (existsSync(path)) {
      const db = openDatabase(path, { readOnly: true });
      try {
        for (const row of db.prepare(`SELECT external_key FROM external_links l JOIN anime a ON a.id=l.anime_id
          WHERE a.listed=1 AND l.provider='bangumi'`).iterate()) linked.add(Number(row.external_key));
      } finally { db.close(); }
    }
    const data = await buildArchive(zip, release, linked);
    const bytes = await publishArchive(dataDirectory, data);
    console.log(JSON.stringify({ snapshot: release.publishedAt, indexed: data.rows.length, bytes }));
  } finally {
    if (temp) {
      await unlink(zip).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
      await rmdir(temp);
    }
  }
}
update().catch(() => {
  console.error('Bangumi Archive 更新未完成，请核对网络、压缩包版本及本地存储空间。');
  process.exitCode = 1;
});
