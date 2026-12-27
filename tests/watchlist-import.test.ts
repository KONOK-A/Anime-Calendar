import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRenderer, ref } from 'vue';
import { exportBackup, FAVORITES_KEY } from '../src/favorites';
import { useWatchLibrary } from '../src/watchlist/library';
import { defaultWatchRecord, emptyWatchSnapshot, exportWatchBackup, updateWatchRecord } from '../src/watchlist/model';
import * as store from '../src/watchlist/store';

const at = '2026-11-04T14:00:00.000Z';
const ids = ['bgm:1', 'bgm:2'];
const records = [updateWatchRecord(defaultWatchRecord('bgm:2'), { watched: 3 }, at)];
function file(version: number) {
  const text = version === 1 ? exportBackup(ids, at) : exportWatchBackup(ids, { ...emptyWatchSnapshot(), records }, at);
  return new File([text], 'backup.json');
}

function setup(singleWork = (_id: string): boolean | undefined => false) {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  let snapshot = emptyWatchSnapshot();
  const database = store.createWatchStore();
  const record = vi.spyOn(database, 'record').mockImplementation(async (id, change) => {
    const previous = snapshot.records.find(row => row.id === id);
    if (!change) return previous;
    const next = change(previous);
    snapshot.records = snapshot.records.filter(row => row.id !== id);
    if (next) snapshot.records.push(next);
    return next;
  });
  vi.spyOn(database, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(database, 'read').mockImplementation(async () => snapshot);
  const mutate = vi.spyOn(database, 'mutate').mockImplementation(async change => {
    snapshot = change(snapshot);
    return snapshot;
  });
  vi.spyOn(store, 'createWatchStore').mockReturnValueOnce(database);
  const favorites = ref(['bd:stale']);
  const getItem = vi.fn<() => string | null>(() => '["bgm:1"]'), setItem = vi.fn(), notify = vi.fn();
  const lock = vi.fn(async (work: () => void | Promise<void>) => { await work(); });
  const renderer = createRenderer({ patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null });
  let library!: ReturnType<typeof useWatchLibrary>;
  const app = renderer.createApp({ setup() {
    library = useWatchLibrary({ favorites, storage: { getItem, setItem }, notify, lock, singleWork });
    return () => null;
  } });
  app.mount({});
  onTestFinished(() => { app.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  return { library, favorites, getItem, setItem, notify, mutate, lock, record };
}

it('仅有 ID 时不累加集数，目录确认单篇后可以正常标记看完', async () => {
  let known = false;
  const { library, record } = setup(() => known ? true : undefined);
  expect(await library.incrementWatch('bgm:1')).toBe(false);
  expect(record).not.toHaveBeenCalled();
  known = true;
  expect(await library.incrementWatch('bgm:1')).toBe(true);
  expect(library.watchlist.value.records).toMatchObject([{ watched: 1, status: 'completed' }]);
});

it('从多集切到单篇时丢弃已隐藏的集数草稿，保留手动状态和已有进度', async () => {
  let single = false;
  const { library } = setup(() => single);
  await library.incrementWatch('bgm:1', 12);
  await library.incrementWatch('bgm:1', 12);
  single = true;
  expect(await library.saveWatchRecord('bgm:1', { watched: 0, status: 'completed' }, [], [], 1)).toBe(true);
  expect(await library.saveWatchRecord('bgm:2', { watched: 1, note: '周末再看' }, [], [], 1)).toBe(true);
  expect(library.watchlist.value.records).toMatchObject([
    { watched: 2, status: 'completed' },
    { watched: null, status: 'wanted', note: '周末再看' },
  ]);
});

describe.each([1, 2])('导入 v%i 备份', version => {
  it.each(['', '{bad', '["bgm:1",null]'])('原收藏损坏时拒绝预览，保留原数据 (%j)', async raw => {
    const { library, getItem, setItem, notify, mutate } = setup();
    getItem.mockReturnValue(raw);
    expect(await library.previewWatchBackup(file(version))).toBeNull();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('追番列表读取失败'), 'error');
    expect(setItem).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('确认获得锁后读取异常时不写入，恢复后可用同一预览合并最新收藏', async () => {
    const { library, favorites, getItem, setItem, notify, mutate, lock } = setup();
    const preview = await library.previewWatchBackup(file(version));
    expect(preview).not.toBeNull();
    lock.mockImplementationOnce(async work => {
      getItem.mockImplementationOnce(() => { throw new Error('denied'); });
      await work();
    });
    expect.soft(await library.applyWatchBackup(preview!)).toBe(false);
    expect.soft(setItem).not.toHaveBeenCalled();
    expect.soft(mutate).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('追番列表读取失败'), 'error');
    expect(favorites.value).toEqual(['bd:stale']);

    getItem.mockReturnValue('["bgm:1","bd:orphan"]');
    expect(await library.applyWatchBackup(preview!)).toBe(true);
    expect(setItem).toHaveBeenCalledWith(FAVORITES_KEY, '["bgm:1","bd:orphan","bgm:2"]');
    expect(favorites.value).toEqual(['bgm:1', 'bd:orphan', 'bgm:2']);
    expect(library.watchlist.value.records).toEqual(version === 2 ? records : []);
  });

  it('按最新收藏预览，预览后原键变成空字符串时拒绝写入', async () => {
    const { library, getItem, setItem, mutate, lock } = setup();
    lock.mockImplementationOnce(async work => {
      getItem.mockReturnValue('["bgm:1","bgm:2"]');
      await work();
    });
    const preview = await library.previewWatchBackup(file(version));
    expect.soft(preview?.addedFavorites).toBe(0);
    getItem.mockReturnValue('');
    expect(await library.applyWatchBackup(preview!)).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });
});

it('原键不存在时可以导入，第二阶段写入失败后重试不重复添加记录', async () => {
  const { library, getItem, setItem, notify } = setup();
  getItem.mockReturnValue(null);
  const preview = await library.previewWatchBackup(file(2));
  expect(preview?.addedFavorites).toBe(2);
  setItem.mockImplementationOnce(() => { throw new Error('quota'); });
  expect(await library.applyWatchBackup(preview!)).toBe(false);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('记录和清单已导入，但追番列表保存失败'), 'error');
  expect(library.watchlist.value.records).toEqual(records);
  expect(await library.applyWatchBackup(preview!)).toBe(true);
  expect(library.watchlist.value.records).toEqual(records);
  expect(setItem).toHaveBeenLastCalledWith(FAVORITES_KEY, JSON.stringify(ids));
});
