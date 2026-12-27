import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnimeService } from './service.js';
import { annictAccess } from './annict.js';
import { configureNetwork } from './network.js';
import { runtimeConfig } from './runtime.js';
import { assertOfflineUpdate } from './update-guard.js';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const config = runtimeConfig(process.env, root);
await assertOfflineUpdate(config.publicOrigin);
await configureNetwork();
const service = await AnimeService.open({ directory: config.dataDirectory, overridesPath: resolve(root, 'data/overrides.json'), ratingMapping: true, annictAccess: await annictAccess(config.dataDirectory) });
try {
  await service.refresh();
  await service.drain();
  const status = service.status();
  console.log(JSON.stringify({ items: service.catalog()?.items.length ?? 0, ...status }, null, 2));
  if (!status.hasCatalog || Object.values(status.sources).some(source => source.error)) process.exitCode = 1;
} finally { service.close(); }
