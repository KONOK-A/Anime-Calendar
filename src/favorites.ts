interface StorageTarget { getItem(key: string): string | null; setItem(key: string, value: string): void }
export const FAVORITES_KEY = 'anime-calendar:favorites:v1';
function validIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 30_000 && value.every(x => typeof x === 'string' && /^(bgm:\d+|bd:[\w-]+)$/.test(x) && x.length < 120);
}
export function readFavorites(storage: StorageTarget): { ids: string[]; error?: string } {
  try {
    const raw = storage.getItem(FAVORITES_KEY);
    if (raw === null) return { ids: [] };
    const value: unknown = JSON.parse(raw);
    if (!validIds(value)) throw new Error('格式无效');
    return { ids: [...new Set(value)] };
  } catch { return { ids: [], error: '追番列表读取失败，原有数据没有改动。请检查浏览器存储后重试。' }; }
}
export function saveFavorites(storage: StorageTarget, ids: string[]): { saved: boolean; error?: string } {
  try {
    if (!validIds(ids)) throw new Error('追番列表格式无效');
    storage.setItem(FAVORITES_KEY, JSON.stringify([...new Set(ids)]));
    return { saved: true };
  } catch { return { saved: false, error: '保存失败：浏览器存储不可用或空间已满，建议先导出备份' }; }
}
export function parseBackup(text: string, existing: string[]): string[] {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('这不是有效的 JSON 备份文件，原有数据没有改动'); }
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1 || !('favorites' in value) || !validIds(value.favorites)) throw new Error('不支持这个备份格式或版本，原有数据没有改动');
  return [...new Set([...existing, ...value.favorites])];
}
export function exportBackup(ids: string[], at: string): string {
  return JSON.stringify({ version: 1, exportedAt: at, favorites: [...new Set(ids)] }, null, 2);
}
