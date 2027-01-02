import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { extractDiscovery, subjectTags, type TagRow } from './discovery-archive.js';
import { openPromise, type Entry } from 'yauzl';
import { ARCHIVE_FILE, archiveVersion, readArchive, validateArchive, type ArchiveData, type ArchiveRow } from './archive.js';
import { atomicWrite, CacheStore } from './cache.js';
import { calendarDay, eligibleTitle, positive } from './catalog-supplement.js';
import { isRecord } from './normalize.js';
import { bundledWithBook, isReleaseType, movieDuration, releaseDay, releaseTitle } from './release.js';
import { validRating } from '../shared/ratings.js';
import type { ArchiveRelease } from './archive-download.js';

const compress = promisify(gzip);
function field(box: string, name: string) {
  return new RegExp('^\\|[ \\t]*' + name + '[ \\t]*=[ \\t]*([^\\r\\n]*)', 'm').exec(box)?.[1]?.trim() ?? '';
}

function aliases(box: string) {
  const block = /^\|[ \t]*别名[ \t]*=[ \t]*(?:\{([^}]*?)\}|([^\r\n]*))/m.exec(box);
  const titles = block?.[1] ? [...block[1].matchAll(/\[([^\[\]\r\n]+)\]/g)].map(m => m[1]) : [block?.[2] ?? ''];
  return [...new Set(titles.map(s => s.trim()).filter(s => s && s.length <= 160 && !/[|{}<>]|https?:/i.test(s)))].slice(0, 12);
}

function rating(raw: Record<string, unknown>) {
  if (!isRecord(raw.score_details)) return null;
  const counts = Object.entries(raw.score_details);
  if (counts.some(([k, v]) => !/^(?:[1-9]|10)$/.test(k) || !(v === 0 || positive(v)))) return null;
  const total = counts.reduce((n, [, v]) => n + Number(v), 0);
  const result = { score: raw.score, total, rank: positive(raw.rank) ? raw.rank : null };
  return validRating(result) ? result : null;
}

export function archiveRow(raw: unknown, publishedAt: string): ArchiveRow | null {
  // bangumi/common subject_platforms.yml, animation only.
  if (!isRecord(raw) || raw.type !== 2 || raw.nsfw !== false || (raw.platform !== 1 && raw.platform !== 5 && raw.platform !== 2 && raw.platform !== 3)
    || !positive(raw.id) || typeof raw.name !== 'string' || !raw.name.trim()) return null;
  const name = raw.name.trim(), cn = typeof raw.name_cn === 'string' ? raw.name_cn.trim() : '';
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 4000) : '';
  const box = typeof raw.infobox === 'string' ? raw.infobox : '';
  const meta = Array.isArray(raw.meta_tags) ? raw.meta_tags.filter((s): s is string => typeof s === 'string') : [];
  const labels = Array.isArray(raw.tags) ? raw.tags.filter(isRecord).map(t => t.name).filter((s): s is string => typeof s === 'string') : [];
  const tags = [...new Set([...meta, ...labels].filter(s => s.length && s.length <= 64))].slice(0, 12);
  const date = calendarDay(raw.date) ? raw.date : '';
  const endText = (field(box, '播放结束') || field(box, '放送结束')).replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/, (_, y, m, d) => y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0'));
  const end = date && calendarDay(endText) && endText >= date && endText <= publishedAt.slice(0, 10) ? endText : '';
  const count = field(box, '话数');
  const episodes = /^[1-9]\d{0,4}$/.test(count) ? Number(count) : null;
  if (raw.platform === 2 || raw.platform === 3) {
    const type = raw.platform === 2 ? 'ova' : 'movie';
    if (!releaseTitle(name) || !releaseTitle(cn)
        || tags.some(t => /^(?:广告|广告片|CM|MV|PV|重播|宣传片|动态漫画|Music Video)$/i.test(t))
        || /プロモーション映像|テレビCM|广告动画|(?:用いた|映像化した|^)ミュージック・?クリップ集(?:。|$)/.test(summary)) return null;
    const recut = tags.some(t => /^(?:总集篇|总集编|総集編|再编辑|精选集)$/.test(t));
    const day = releaseDay(box, type);
    const japanesePremiere = type === 'movie' && /[（(]日本(?:上映|首映|公開|公映)?[)）]/.test(field(box, '上映年度') || field(box, '上映日'));
    const duration = type === 'movie' && movieDuration(field(box, '片长'));
    return { id: raw.id, name, cn, aliases: aliases(box), type, date: day, end: '', episodes, tags, summary,
      rating: rating(raw), include: !!day && meta.includes('日本') && !recut, ...(recut && { recut }),
      ...(japanesePremiere && { releaseRegion: 'JP' }), ...(duration && { duration }),
      ...(type === 'ova' && bundledWithBook(summary, name + ' ' + cn) && { edition: 'oad' }) };
  }
  // Existing IDs can use a wider pool for enrichment. Only add independently
  // identified series from past years; do not derive the run length from chapter counts.
  const include = !!date && date.slice(0, 4) < publishedAt.slice(0, 4) && !!episodes && episodes > 1
    && meta.includes('日本') && eligibleTitle(name) && eligibleTitle(cn)
    && !tags.some(t => /^(?:广告|广告片|CM|MV|PV|总集篇|总集编|重播|宣传片|动态漫画|Music Video)$/i.test(t))
    && !/周年記念|特別編|セレクション|完全版|完結版|総集|重播|精选集|パイロットフィルム|TVエディション|公開記念|剪辑版|试播集/.test(name + cn)
    && !/特別編集版|総集編|总集篇|再編集|再编辑|再放送版|ベストエピソード投票|プロモーション映像|テレビCM|广告动画/.test(summary);
  return { id: raw.id, name, cn, aliases: aliases(box), type: raw.platform === 1 ? 'tv' : 'web',
    date, end, episodes, tags, summary, rating: rating(raw), include };
}

// The first extraction runs before the new IDs are present in SQLite.
// Include links from the raw language-filtered catalog in the same pass.
export async function catalogReleaseIds(directory: string) {
  const linked = new Set<number>();
  const cached = await new CacheStore(directory).read('catalog', raw => {
    if (!isRecord(raw) || !Array.isArray(raw.items)) throw Error('目录结构无效');
    return raw.items;
  });
  for (const item of cached?.data ?? []) {
    if (!isRecord(item) || item.lang !== 'ja' || !isReleaseType(item.type) || !Array.isArray(item.sites)) continue;
    const id = Number(item.sites.find(site => isRecord(site) && site.site === 'bangumi')?.id);
    if (positive(id)) linked.add(id);
  }
  return linked;
}

type ArchiveProgress = (stage: string, metrics: Record<string, number>) => void;

export async function buildArchive(file: string, release: ArchiveRelease, linked = new Set<number>(), progress?: ArchiveProgress) {
  const zip = await openPromise(file, { autoClose: false });
  const entries = new Map<string, Entry>();
  async function read(name: string, accept: (row: Record<string, unknown>) => void) {
    const entry = entries.get(name + '.jsonlines');
    if (!entry || entry.uncompressedSize > 3 * 1024 ** 3) throw Error('快照文件缺失或大小异常');
    const stream = await zip.openReadStreamPromise(entry);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) if (line) accept(JSON.parse(line));
    } finally { lines.close(); stream.destroy(); }
  }
  try {
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) throw Error('快照文件重复');
      entries.set(entry.fileName, entry);
    }
    const rows: ArchiveRow[] = [], tags: TagRow[] = [], subjects = new Set<number>();
    await read('subject', raw => {
      if (raw.type === 2 && (raw.platform === 2 || raw.platform === 3) && !linked.has(Number(raw.id))
        && !(Array.isArray(raw.meta_tags) && raw.meta_tags.includes('日本'))) return;
      const row = archiveRow(raw, release.publishedAt);
      if (row) rows.push(row);
      if (!positive(raw.id) || !row && !(raw.type === 2 && raw.nsfw === false && linked.has(raw.id))) return;
      subjects.add(raw.id);
      tags.push(...subjectTags(raw.id, raw));
    });
    if (rows.length < 6000) throw Error('快照中可用的动画条目异常偏少');
    progress?.('subjects', { indexed: rows.length, subjects: subjects.size });
    const { discovery, recuts } = await extractDiscovery(read, subjects, tags);
    progress?.('discovery', { staff: discovery.staff.length, cast: discovery.cast.length, related: discovery.related.length });
    for (const row of rows) if (recuts.has(row.id) && (row.type === 'movie' || row.type === 'ova')) {
      row.include = false;
      row.recut = true;
    }
    return validateArchive({ version: archiveVersion, digest: release.digest, publishedAt: release.publishedAt, rows, discovery });
  } finally { zip.close(); }
}

// Only the comparison fields should stay reachable during extraction and compression.
async function archiveStamp(path: string) {
  try {
    const file = await stat(path);
    return [file.ino, file.size, file.mtimeMs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function inspectArchive(directory: string) {
  const path = join(directory, ARCHIVE_FILE);
  const stamp = await archiveStamp(path);
  const data = stamp ? await readArchive(path).catch(() => null) : null;
  return { stamp, snapshot: data ? {
    version: data.version, digest: data.digest, publishedAt: data.publishedAt,
    count: data.rows.length, hasDiscovery: !!data.discovery,
  } : null };
}

export async function publishArchive(directory: string, data: ArchiveData, options: {
  previous?: Awaited<ReturnType<typeof inspectArchive>>;
  progress?: ArchiveProgress;
} = {}) {
  validateArchive(data);
  const path = join(directory, ARCHIVE_FILE);
  const { stamp, snapshot } = options.previous ?? await inspectArchive(directory);
  if (snapshot && (snapshot.publishedAt > data.publishedAt || data.rows.length < snapshot.count * 0.9)) {
    throw Error('新快照过旧或条目异常减少，保留已有索引');
  }
  const json = JSON.stringify(data);
  const size = Buffer.byteLength(json);
  if (size > 64 * 1024 * 1024) throw Error('快照索引展开体积异常');
  options.progress?.('serialize', { bytes: size });
  const bytes = await compress(json);
  if (bytes.length > 32 * 1024 * 1024) throw Error('快照索引大小异常');
  options.progress?.('compress', { bytes: bytes.length });
  if (await archiveStamp(path) !== stamp) throw Error('构建期间索引已变化，请重新检查快照');
  if (snapshot) await atomicWrite(path + '.previous', await readFile(path));
  await atomicWrite(path, bytes);
  return bytes.length;
}
