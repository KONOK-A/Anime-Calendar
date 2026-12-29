import { onUnmounted, ref, shallowRef, type Ref } from 'vue';
import { exportBackup, readFavorites, saveFavorites } from '../favorites';
import { defaultWatchRecord, emptyWatchSnapshot, exportWatchBackup, mergeWatchBackup, parseWatchBackup, updateWatchRecord, type ParsedWatchBackup, type WatchConflictPolicy, type WatchList, type WatchRecord, type WatchRecordPatch, type WatchSnapshot, type WatchTitle } from './model';
import { createWatchStore, type RecordChange } from './store';

export interface WatchBackupPreview extends ParsedWatchBackup {
  addedRecords: number;
  addedLists: number;
  addedMemberships: number;
  listConflicts: number;
  conflictingRecords: WatchRecord[];
  conflicts: number;
  addedFavorites: number;
}

interface LibraryOptions {
  singleWork(id: string): boolean | undefined;
  favorites: Ref<string[]>;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  lock(work: () => void | Promise<void>): Promise<void>;
  notify(message: string, kind?: 'info' | 'error', action?: { label: string; run: () => void }): void;
}

const maxBackupBytes = 64 * 1024 * 1024;
const nameKey = (value: string) => value.trim().normalize('NFKC').toLocaleLowerCase('zh-CN');
const stamp = () => new Date().toISOString();

function downloadBackup(json: string, filename: string) {
  const backup = new Blob([json], { type: 'application/json' });
  if (backup.size > maxBackupBytes) throw new Error('完整备份超过 64 MB，可以先只导出追番列表');
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(backup);
  try {
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export function useWatchLibrary(options: LibraryOptions) {
  const { favorites, storage, lock, notify } = options;
  const watchlist = shallowRef(emptyWatchSnapshot());
  const watchReady = ref(false), watchStorageError = ref<string | null>(null);
  const watchEditor = shallowRef<{ id: string; focus?: 'date'; pointerOpened: boolean } | null>(null);
  const store = createWatchStore();
  let unsubscribe: (() => void) | undefined, reading: Promise<void> | undefined;
  let generation = 0, disposed = false;

  function readLibrary() {
    const readGeneration = ++generation;
    const task = store.read().then(snapshot => {
      if (disposed || readGeneration !== generation) return;
      watchlist.value = snapshot;
      watchStorageError.value = null;
    }).catch(() => {
      if (!disposed && readGeneration === generation) watchStorageError.value = '追番记录读取失败，请检查浏览器存储后重试';
    }).finally(() => {
      if (reading === task) reading = undefined;
      if (!disposed) watchReady.value = true;
    });
    reading = task;
    return task;
  }

  function syncLibrary() { void readLibrary(); }
  function syncChange(id?: string) {
    if (!id || !watchReady.value || reading || watchStorageError.value) return syncLibrary();
    // A notification may be delayed. Read the latest value, never a stale payload.
    void store.record(id).then(row => publish(withRecord(id, row))).catch(syncLibrary);
  }
  function ensureWatchLibrary() {
    if (!unsubscribe) {
      unsubscribe = store.subscribe(syncChange);
      window.addEventListener('focus', syncLibrary);
    }
    return reading ?? (watchReady.value && !watchStorageError.value ? Promise.resolve() : readLibrary());
  }

  function openWatchEditor(id: string, focus?: 'date', event?: MouseEvent) {
    watchEditor.value = { id, focus, pointerOpened: !!event && event.detail > 0 };
    void ensureWatchLibrary();
  }

  function publish(snapshot: WatchSnapshot) {
    if (disposed) return;
    const verify = !!reading;
    generation++;
    watchlist.value = snapshot;
    watchReady.value = true;
    watchStorageError.value = null;
    if (verify) void readLibrary();
  }

  function withRecord(id: string, row: WatchRecord | undefined): WatchSnapshot {
    const snapshot = watchlist.value, records = snapshot.records.slice();
    const index = records.findIndex(record => record.id === id);
    if (row) records[index < 0 ? records.length : index] = row;
    else if (index >= 0) records.splice(index, 1);
    return { ...snapshot, records };
  }

  async function commit(operation: () => Promise<WatchSnapshot>): Promise<boolean> {
    await ensureWatchLibrary();
    try {
      if (watchStorageError.value) throw new Error(watchStorageError.value);
      publish(await operation());
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : '浏览器存储不可用';
      notify(`保存失败：${detail}`, 'error');
      return false;
    }
  }

  function mutate(change: (snapshot: WatchSnapshot) => WatchSnapshot) {
    return commit(() => store.mutate(change));
  }

  function mutateRecord(id: string, change: RecordChange) {
    return commit(async () => withRecord(id, await store.record(id, change)));
  }

  function editRecord(previous: WatchRecord, patch: WatchRecordPatch, at: string, total?: number | null) {
    const single = options.singleWork(previous.id);
    if (single !== false) {
      // The catalogue may have resolved an episode draft to a standalone work.
      const complete = single && patch.status === 'completed';
      patch = { ...patch, watched: complete && !previous.watched ? 1 : previous.watched };
    }
    return updateWatchRecord(previous, patch, at, total);
  }

  function patchRecord(id: string, patch: WatchRecordPatch, total?: number | null) {
    return mutateRecord(id, previous => editRecord(previous ?? defaultWatchRecord(id), patch, stamp(), total));
  }

  function changeRecords(snapshot: WatchSnapshot, ids: string[], patch: WatchRecordPatch, total?: number | null) {
    const records = new Map(snapshot.records.map(record => [record.id, record]));
    const at = stamp();
    for (const id of new Set(ids)) {
      const previous = records.get(id) ?? defaultWatchRecord(id);
      records.set(id, editRecord(previous, patch, at, total));
    }
    return { ...snapshot, records: [...records.values()] };
  }

  function updateWatchRecords(ids: string[], patch: WatchRecordPatch) {
    if (ids.length === 1) return patchRecord(ids[0], patch);
    return mutate(snapshot => changeRecords(snapshot, ids, patch));
  }

  async function incrementWatch(id: string, total?: number | null) {
    let previous: WatchRecord | undefined;
    const single = options.singleWork(id);
    if (single === undefined) return false;
    let saved!: WatchRecord;
    const ok = await mutateRecord(id, current => {
      previous = current;
      if (single !== options.singleWork(id) || previous && (previous.archived || !['wanted', 'watching'].includes(previous.status))) {
        throw new Error('观看状态已改变，请核对后再试');
      }
      const patch: WatchRecordPatch = single
        ? { status: 'completed', watched: previous?.watched || 1 }
        : { watched: (previous?.watched ?? 0) + 1 };
      saved = updateWatchRecord(previous ?? defaultWatchRecord(id), patch, stamp(), total);
      return saved;
    });
    if (!ok) return false;
    notify(single ? '已标记看完' : saved.status === 'completed' ? `已看完 · ${saved.watched} 集` : `已看 ${saved.watched} 集`, 'info', {
      label: '撤销',
      run: () => {
        void mutateRecord(id, current => {
          // Never undo edits made in another tab or after this increment.
          if (JSON.stringify(current) !== JSON.stringify(saved)) throw new Error('记录已改变，无法撤销');
          return previous;
        });
      },
    });
    return true;
  }

  function saveWatchRecord(id: string, patch: WatchRecordPatch, listIds: string[], previousListIds: string[], total?: number | null) {
    const selected = new Set(listIds), previous = new Set(previousListIds);
    const edited = Object.keys(patch).length > 0;
    if (selected.size === previous.size && [...selected].every(key => previous.has(key))) {
      return edited ? patchRecord(id, patch, total) : Promise.resolve(true);
    }
    return mutate(snapshot => {
      const next = edited ? changeRecords(snapshot, [id], patch, total) : snapshot;
      const memberships = next.memberships.filter(row => row.animeId !== id || !previous.has(row.listId) || selected.has(row.listId));
      for (const listId of selected) {
        if (!previous.has(listId) && next.lists.some(list => list.id === listId)) memberships.push({ listId, animeId: id });
      }
      return { ...next, memberships };
    });
  }

  function saveWatchList(input: { id?: string; name: string; description: string; pinned: boolean; memberIds?: string[] }) {
    const id = input.id ?? crypto.randomUUID();
    return mutate(snapshot => {
      const existing = snapshot.lists.find(list => list.id === id);
      if (input.id && !existing) throw new Error('这个清单已删除');
      if (snapshot.lists.some(list => list.id !== id && nameKey(list.name) === nameKey(input.name))) throw new Error('已有同名清单');
      const list: WatchList = { id, name: input.name.trim(), description: input.description.trim(), pinned: input.pinned, createdAt: existing?.createdAt ?? stamp() };
      const additions = [...new Set(input.memberIds ?? [])].map(animeId => ({ listId: id, animeId }));
      const memberships = [...snapshot.memberships, ...additions];
      return { ...snapshot, lists: [...snapshot.lists.filter(item => item.id !== id), list], memberships };
    });
  }

  function deleteWatchList(id: string) {
    return mutate(snapshot => ({ ...snapshot, lists: snapshot.lists.filter(list => list.id !== id), memberships: snapshot.memberships.filter(row => row.listId !== id) }));
  }

  function addWatchListMembers(listId: string, ids: string[]) {
    return mutate(snapshot => {
      if (!snapshot.lists.some(list => list.id === listId)) throw new Error('这个清单已删除');
      const existing = new Set(snapshot.memberships.filter(row => row.listId === listId).map(row => row.animeId));
      const additions = [...new Set(ids)].filter(id => !existing.has(id)).map(animeId => ({ animeId, listId }));
      return { ...snapshot, memberships: [...snapshot.memberships, ...additions] };
    });
  }

  function removeWatchListMembers(listId: string, ids: string[]) {
    const selected = new Set(ids);
    return mutate(snapshot => ({ ...snapshot, memberships: snapshot.memberships.filter(row => row.listId !== listId || !selected.has(row.animeId)) }));
  }

  function clearWatchRecord(id: string) {
    return mutate(snapshot => ({ ...snapshot, records: snapshot.records.filter(record => record.id !== id), memberships: snapshot.memberships.filter(row => row.animeId !== id), titles: favorites.value.includes(id) ? snapshot.titles : snapshot.titles.filter(title => title.id !== id) }));
  }

  const titleQueue = new Map<string, WatchTitle>();
  let titleTimer: ReturnType<typeof setTimeout> | undefined;
  let titleWriteWarning = false;
  async function saveTitles(titles: WatchTitle[]) {
    try {
      await store.mergeTitles(titles);
    } catch {
      if (!disposed && !titleWriteWarning) { titleWriteWarning = true; notify('部分作品信息缓存失败'); }
    }
  }

  function rememberWatchTitles(titles: WatchTitle[], immediate = false) {
    if (disposed) return;
    // A newly bookmarked title must survive an immediate reload, even offline.
    if (immediate) return saveTitles(titles);
    for (const title of titles) {
      const previous = titleQueue.get(title.id);
      titleQueue.set(title.id, title.episodes === null && previous?.episodes ? { ...title, episodes: previous.episodes } : title);
    }
    if (!titleQueue.size || titleTimer) return;
    titleTimer = setTimeout(() => {
      titleTimer = undefined;
      const queue = [...titleQueue.values()];
      titleQueue.clear();
      void ensureWatchLibrary().then(async () => {
        if (disposed || watchStorageError.value) return;
        const retained = new Set([...favorites.value, ...watchlist.value.records.map(row => row.id), ...watchlist.value.memberships.map(row => row.animeId)]);
        await saveTitles(queue.filter(title => retained.has(title.id)));
      });
    }, 120);
  }

  function currentFavoriteIds() {
    const { ids, error } = readFavorites(storage);
    if (error) throw new Error(error);
    return ids;
  }

  function mergeImportedFavorites(incoming: string[]) {
    const ids = currentFavoriteIds();
    const next = [...new Set([...ids, ...incoming])];
    if (next.length > 30_000) throw new Error('导入后追番数量超出上限');
    return { next, addedFavorites: next.length - ids.length };
  }

  async function previewWatchBackup(file: File): Promise<WatchBackupPreview | null> {
    try {
      if (file.size > maxBackupBytes) throw new Error('备份文件太大，原有数据没有改动');
      const backup = parseWatchBackup(await file.text());
      let addedFavorites = 0;
      await lock(() => { addedFavorites = mergeImportedFavorites(backup.favorites).addedFavorites; });
      if (backup.version === 1) return { ...backup, addedRecords: 0, conflicts: 0, addedLists: 0, addedFavorites, addedMemberships: 0, listConflicts: 0, conflictingRecords: [] };
      await ensureWatchLibrary();
      const { snapshot: _, ...changes } = mergeWatchBackup(await store.read(), backup.snapshot);
      return { ...backup, ...changes, addedFavorites };
    } catch (error) {
      notify(error instanceof Error ? error.message : '备份文件读取失败', 'error');
      return null;
    }
  }

  async function applyWatchBackup(backup: WatchBackupPreview, policy: WatchConflictPolicy = 'local') {
    let recordsSaved = false;
    try {
      await lock(async () => {
        if (backup.version === 2) {
          // Validate before committing records. Without Web Locks the list may change while IndexedDB writes.
          mergeImportedFavorites(backup.favorites);
          publish(await store.mutate(snapshot => {
            const merged = mergeWatchBackup(snapshot, backup.snapshot, policy);
            if (policy === 'backup') {
              const preview = new Map(backup.conflictingRecords.map(row => [row.id, row]));
              // A retry can already match the backup. A deleted conflict must not be added back.
              const localIds = new Set(snapshot.records.map(row => row.id));
              if (backup.conflictingRecords.some(row => !localIds.has(row.id)) ||
                  merged.conflictingRecords.some(row => JSON.stringify(row) !== JSON.stringify(preview.get(row.id)))) {
                throw new Error('预览后本机记录已改变，请重新选择备份文件');
              }
            }
            return merged.snapshot;
          }));
          recordsSaved = true;
        }
        const { next } = mergeImportedFavorites(backup.favorites);
        const saved = saveFavorites(storage, next);
        if (!saved.saved) throw new Error(saved.error);
        favorites.value = next;
      });
      notify(`导入完成，现在共追 ${favorites.value.length} 部`);
      return true;
    } catch (error) {
      notify(recordsSaved ? '记录和清单已导入，但追番列表保存失败，可以用同一份备份再试一次。' : (error instanceof Error ? error.message : '备份保存失败'), 'error');
      return false;
    }
  }

  function downloadFavorites() {
    try {
      const at = stamp();
      downloadBackup(exportBackup(currentFavoriteIds(), at), `anime-calendar-${at.slice(0, 10)}.json`);
    } catch (error) { notify(error instanceof Error ? error.message : '备份导出失败', 'error'); }
  }

  async function downloadWatchBackup() {
    try {
      await ensureWatchLibrary();
      const snapshot = await store.read(), at = stamp();
      const ids = currentFavoriteIds();
      const retained = new Set([...ids, ...snapshot.records.map(row => row.id), ...snapshot.memberships.map(row => row.animeId)]);
      const exported = { ...snapshot, titles: snapshot.titles.filter(title => retained.has(title.id)) };
      downloadBackup(exportWatchBackup(ids, exported, at), `anime-calendar-watchlist-${at.slice(0, 10)}.json`);
    } catch (error) { notify(error instanceof Error ? error.message : '备份导出失败', 'error'); }
  }

  onUnmounted(() => {
    disposed = true;
    clearTimeout(titleTimer);
    unsubscribe?.();
    window.removeEventListener('focus', syncLibrary);
    store.close();
  });

  return {
    watchlist, watchReady, watchStorageError, watchEditor, ensureWatchLibrary, rememberWatchTitles, openWatchEditor,
    mutateWatchlist: mutate, updateWatchRecords, incrementWatch, saveWatchRecord, saveWatchList, deleteWatchList, addWatchListMembers,
    removeWatchListMembers, clearWatchRecord, previewWatchBackup, applyWatchBackup, downloadFavorites, downloadWatchBackup,
  };
}
