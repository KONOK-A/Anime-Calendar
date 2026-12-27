import { stat } from 'node:fs/promises';
import { databasePath, openDatabase } from './sqlite/database.js';
import { importFilmarks, planFilmarks } from './filmarks-sync.js';

// Run via the existing private SSH channel as the application user. No HTTP write endpoint.
export async function transfer(command: string, directory: string, input: AsyncIterable<Uint8Array>) {
  if (!directory || command !== 'plan' && command !== 'import') throw new Error('需要有效的同步命令与数据目录。');
  const path = await databasePath(directory);
  if (!(await stat(path)).size) throw new Error('缺少现有目录。');
  let rows: unknown;
  if (command === 'import') {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.byteLength;
      if (size > 512 * 1024) throw new Error('同步文件过大。');
      chunks.push(chunk);
    }
    rows = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const db = openDatabase(path, { readOnly: command === 'plan' });
  try {
    return command === 'plan' ? planFilmarks(db, Date.now()) : importFilmarks(db, rows, Date.now());
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    const result = await transfer(process.argv[2]!, process.argv[3]!, process.stdin);
    console.log(JSON.stringify(result));
  } catch {
    console.error('Filmarks 同步未完成，请检查现有数据库、命令及输入数据。');
    process.exitCode = 1;
  }
}
