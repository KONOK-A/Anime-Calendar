import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareLocalData } from './sqlite/compare.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
try {
  if (process.env.ANIME_CALENDAR_ORIGIN?.trim()) throw new Error('仅支持本地核对。');
  const report = await compareLocalData(resolve(root, '.local'), resolve(root, 'data/overrides.json'));
  console.log('JSON 与 SQLite 本地核对通过。', report);
} catch (error) {
  const message = error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message)
    ? error.message : '请检查本机缓存和 SQLite 数据库是否就绪。';
  console.error('核对未通过。' + message);
  process.exitCode = 1;
}
