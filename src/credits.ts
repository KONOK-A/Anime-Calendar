import { reactive } from 'vue';
import type { AnimeCredits, CharacterNames } from '../shared/types';
import { json, type RequestScope } from './requests';

const DAY = 24 * 3_600_000;
const CAST_PAGE_SIZE = 8;

export function createCredits(requestScope: RequestScope, relevant: (id: string) => boolean) {
  const credits = reactive(new Map<string, AnimeCredits>()), creditsLoading = reactive(new Set<string>()), creditsErrors = reactive(new Map<string, string>());
  const pendingCredits = new Map<string, Promise<void>>();
  const characterNamesLoading = reactive(new Set<string>()), characterNameErrors = reactive(new Map<string, string>());
  const pendingNames = new Map<string, Promise<void>>(), namedPages = new Map<string, number>();

  async function read<T extends { revalidating?: boolean }>(id: string, url: string, apply: (data: T) => void) {
    const controller = requestScope.begin();
    const get = (path: string) => json<T>(path, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    });
    try {
      const data = await get(url);
      if (controller.signal.aborted) return;
      apply(data);
      if (data.revalidating && relevant(id)) {
        requestScope.followUp(controller);
        const latest = await get(url + (url.includes('?') ? '&wait=1' : '?wait=1'));
        if (!controller.signal.aborted) apply(latest);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      requestScope.release(controller);
    }
  }

  function loadCredits(id: string, force = false): Promise<void> {
    const pending = pendingCredits.get(id);
    if (pending) return pending;
    const cached = credits.get(id);
    if (!force && cached && !cached.revalidating && Object.values(cached.sources).every(source =>
      !source.error && source.fetchedAt && Date.now() - Date.parse(source.fetchedAt) < DAY
    )) return Promise.resolve();

    creditsLoading.add(id);
    creditsErrors.delete(id);
    const task = read<AnimeCredits>(id, `/api/anime/${encodeURIComponent(id)}/credits`, data => {
      // Character names may have arrived while the cast was being refreshed.
      const previous = new Map(credits.get(id)?.cast.map(character => [character.id, character]));
      data.cast = data.cast.map(character => {
        const old = previous.get(character.id);
        return old?.originalName ? { ...character, name: old.name, originalName: old.originalName } : character;
      });
      credits.set(id, data);
      void loadCharacterNames(id);
    }).catch(() => {
      creditsErrors.set(id, '制作与配音信息加载失败，请稍后再试');
    }).finally(() => {
      pendingCredits.delete(id);
      creditsLoading.delete(id);
    });
    pendingCredits.set(id, task);
    return task;
  }

  async function loadCharacterNames(id: string, all = false): Promise<void> {
    const current = credits.get(id);
    if (!current?.cast.length) return;
    characterNameErrors.delete(id);
    const tasks: Promise<void>[] = [];
    const count = all ? current.cast.length : Math.min(CAST_PAGE_SIZE, current.cast.length);
    for (let offset = 0; offset < count; offset += CAST_PAGE_SIZE) {
      const group = current.cast.slice(offset, offset + CAST_PAGE_SIZE);
      if (group.every(character => character.linked && character.originalName)) continue;
      const ids = group.map(character => character.id).join(',');
      const key = `${id}:${offset}:${ids}`;
      if (Date.now() - (namedPages.get(key) ?? 0) < DAY) continue;
      const pending = pendingNames.get(key);
      if (pending) { tasks.push(pending); continue; }

      characterNamesLoading.add(id);
      const url = `/api/anime/${encodeURIComponent(id)}/character-names?offset=${offset}`;
      const task = read<CharacterNames>(id, url, result => {
        const names = new Map(result.names.map(name => [name.id, name]));
        const latest = credits.get(id);
        if (latest) latest.cast = latest.cast.map(character => {
          const name = names.get(character.id);
          return name && (!character.originalName || !result.error)
            ? { ...character, name: name.name, originalName: name.originalName } : character;
        });
        if (result.error) characterNameErrors.set(id, result.error);
        else if (!result.revalidating) namedPages.set(key, Date.now());
      }).catch(() => {
        characterNameErrors.set(id, '中文角色名加载失败，请稍后再试');
      }).finally(() => {
        pendingNames.delete(key);
        if (![...pendingNames.keys()].some(key => key.startsWith(`${id}:`))) characterNamesLoading.delete(id);
      });
      pendingNames.set(key, task);
      tasks.push(task);
    }
    await Promise.all(tasks);
  }

  return { credits, creditsLoading, creditsErrors, characterNamesLoading, characterNameErrors, loadCredits, loadCharacterNames };
}
