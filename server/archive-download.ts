import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';

const latest = 'https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json';
const releaseBase = 'https://github.com/bangumi/Archive/releases/download/archive/';
const assets = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const maxSize = 1024 ** 3;
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ArchiveRelease { filename: string; url: string; size: number; digest: string; publishedAt: string }

function validSource(filename: string, url: string, size: number) {
  return /^dump-\d{4}-\d\d-\d\d\.\d{6}Z\.zip$/.test(filename) && url === releaseBase + filename
    && Number.isSafeInteger(size) && size > 0 && size <= maxSize;
}

export async function latestRelease(fetcher: Fetcher = fetch): Promise<ArchiveRelease> {
  try {
    const response = await fetcher(latest, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw Error();
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body) {
      size += part.byteLength;
      if (size > 64 * 1024) throw Error();
      parts.push(part);
    }
    const meta = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (meta.content_type !== 'application/zip' || typeof meta.name !== 'string'
      || !validSource(meta.name, meta.browser_download_url, meta.size)
      || typeof meta.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(meta.digest)
      || typeof meta.created_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(meta.created_at)) throw Error();
    const publishedAt = new Date(meta.created_at).toISOString();
    if (publishedAt.slice(0, 19) !== meta.created_at.slice(0, 19)) throw Error();
    return { filename: meta.name, url: meta.browser_download_url, size: meta.size, digest: meta.digest.slice(7), publishedAt };
  } catch { throw new Error('无法获取有效的 Bangumi Archive 发布信息。'); }
}

async function* verified(release: ArchiveRelease, chunks: AsyncIterable<Uint8Array>) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > release.size) throw new Error('快照超过公布大小。');
    hash.update(chunk);
    yield chunk;
  }
  if (size !== release.size || hash.digest('hex') !== release.digest) throw new Error('快照大小或摘要不符。');
}

export async function verifyRelease(release: ArchiveRelease, file: string): Promise<void> {
  try {
    for await (const _ of verified(release, createReadStream(file))) { /* consume without buffering */ }
  } catch { throw new Error('本地快照读取或校验失败。'); }
}

async function fetchAsset(url: string, fetcher: Fetcher) {
  const signal = AbortSignal.timeout(15 * 60_000);
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetcher(url, { redirect: 'manual', signal });
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) break;
    const next = new URL(location, url);
    if (next.protocol !== 'https:' || next.username || next.password || !assets.has(next.host)) break;
    url = next.href;
  }
  throw Error();
}

export async function downloadRelease(release: ArchiveRelease, destination: string, fetcher: Fetcher = fetch): Promise<void> {
  if (!validSource(release.filename, release.url, release.size)) throw new Error('无效的快照下载来源。');
  const file = await open(destination, 'wx').catch(() => { throw new Error('无法新建快照文件，请检查路径是否可写且未被占用。'); });
  try {
    try {
      const stream = await fetchAsset(release.url, fetcher);
      await file.writeFile(verified(release, stream));
    } finally { await file.close(); }
  } catch {
    await unlink(destination);
    // A network error may contain the signed asset URL. Only report the operation.
    throw new Error('Bangumi Archive 下载或文件校验失败。');
  }
}
