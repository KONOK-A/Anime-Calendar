import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function writeLegacyCache(directory: string, key: string, data: unknown, fetchedAt: string) {
  return writeFile(join(directory, key + '.json'), JSON.stringify({ version: 1, data, fetchedAt }));
}
