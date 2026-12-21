import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importLocalCatalog } from './sqlite/import.js';
import { assertOfflineUpdate } from './update-guard.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
try {
  if (process.env.ANIME_CALENDAR_ORIGIN?.trim()) throw new Error('仅支持本地导入。');
  await assertOfflineUpdate();
  const result = await importLocalCatalog(resolve(root, '.local'), resolve(root, 'data/overrides.json'));
  console.log('SQLite 目录导入及回读校验通过。', result);
} catch (error) {
  const message = error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message)
    ? error.message : '请检查本地目录缓存、数据库及可用空间。';
  console.error('SQLite 导入未完成。' + message);
  process.exitCode = 1;
}
