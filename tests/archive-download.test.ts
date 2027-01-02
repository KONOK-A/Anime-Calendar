import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupArchiveDownloads, downloadRelease, latestRelease, verifyRelease } from '../server/archive-download.js';

const file = 'dump-2026-04-07.210100Z.zip';
const bytes = Buffer.from('测试快照内容');
const meta = {
  name: file, size: bytes.length, content_type: 'application/zip', created_at: '2026-04-07T21:01:00Z',
  browser_download_url: 'https://github.com/bangumi/Archive/releases/download/archive/' + file,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
};
const release = { filename: file, size: bytes.length, publishedAt: '2026-04-07T21:01:00.000Z',
  url: meta.browser_download_url, digest: meta.digest.slice(7) };
let directory: string | undefined;
async function destination() {
  directory = await mkdtemp(join(tmpdir(), 'anime-archive-'));
  return join(directory, file);
}
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('Bangumi Archive 官方快照', () => {
  it('只解析官方仓库的元数据并规范化发布时间', async () => {
    const result = await latestRelease(async (url, init) => {
      expect(url).toBe('https://raw.githubusercontent.com/bangumi/Archive/master/aux/latest.json');
      expect(init.redirect).toBe('error');
      return Response.json(meta);
    });
    expect(result).toEqual(release);
  });

  it('拒绝非 ZIP、跨来源、无摘要、超大及损坏的元数据', async () => {
    for (const patch of [{ content_type: 'text/html' }, { browser_download_url: 'https://example.org/' + file },
      { name: '../' + file }, { digest: null }, { size: 2 ** 31 }, { created_at: '未知' }, { created_at: '2026-02-30T00:00:00Z' }]) {
      await expect(latestRelease(async () => Response.json({ ...meta, ...patch }))).rejects.toThrow('发布信息');
    }
    await expect(latestRelease(async () => new Response('x'.repeat(70_000)))).rejects.toThrow('发布信息');
    await expect(latestRelease(async () => new Response('missing', { status: 404 }))).rejects.toThrow('发布信息');
  });

  it('允许 GitHub 资产重定向，按字节跨块写入和校验，并保护已有文件', async () => {
    const path = await destination();
    const asset = 'https://release-assets.githubusercontent.com/test.zip';
    const calls: string[] = [];
    await downloadRelease(release, path, async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe('manual');
      if (url === release.url) return Response.redirect(asset);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 4));
          controller.enqueue(bytes.subarray(4));
          controller.close();
        },
      }));
    });
    expect(calls).toEqual([release.url, asset]);
    expect(await readFile(path)).toEqual(bytes);
    await verifyRelease(release, path);
    await expect(downloadRelease(release, path, async () => new Response('other'))).rejects.toThrow('新建');
    expect(await readFile(path)).toEqual(bytes);
    await writeFile(path, Buffer.alloc(bytes.length));
    await expect(verifyRelease(release, path)).rejects.toThrow('校验失败');
    expect(await readFile(path)).toEqual(Buffer.alloc(bytes.length));
  });

  it('禁止跳到陌生域名或非 HTTPS 地址，错误信息不含跳转地址', async () => {
    const path = await destination();
    for (const target of ['https://release-assets.githubusercontent.com.example.org/zip', 'http://objects.githubusercontent.com/zip']) {
      let calls = 0;
      await expect(downloadRelease(release, path, async () => {
        calls++;
        return Response.redirect(target);
      })).rejects.toThrow(/^Bangumi Archive 下载或文件校验失败。$/);
      expect(calls).toBe(1);
      expect(await readdir(directory!)).toEqual([]);
    }
    await expect(downloadRelease({ ...release, url: 'https://example.org' }, path, async () => new Response(bytes))).rejects.toThrow('来源');
  });

  it('只清理由更新任务遗留的旧下载，不动新任务、混合目录、链接和手动文件', async () => {
    const saved = await destination();
    const root = directory!;
    const now = Date.now(), old = new Date(now - 2 * 86_400_000);
    await writeFile(saved, bytes);
    const make = async (name: string, filename = file) => {
      const path = join(root, name);
      await mkdir(path);
      const zip = join(path, filename);
      await writeFile(zip, bytes);
      await utimes(zip, old, old);
      await utimes(path, old, old);
      return zip;
    };
    await make('bangumi-archive-tmp-abc123');
    const fresh = await make('bangumi-archive-tmp-DEF345');
    await utimes(fresh, new Date(now), new Date(now));
    const mixed = await make('bangumi-archive-tmp-GHI678');
    await writeFile(join(root, 'bangumi-archive-tmp-GHI678', 'keep'), '保留');
    await utimes(join(root, 'bangumi-archive-tmp-GHI678'), old, old);
    const manual = await make('archive-backup-2026');
    const generic = await make('archive-backup');
    const legacyDir = await mkdtemp(join(root, 'archive-'));
    const legacy = join(legacyDir, file);
    await writeFile(legacy, bytes);
    const finished = new Date(+old + 35_000);
    await utimes(legacy, finished, finished);
    await utimes(legacyDir, old, old);
    const foreign = await make('bangumi-archive-tmp-XYZ123', 'other.zip');
    const linked = join(root, 'bangumi-archive-tmp-QRS456');
    await mkdir(linked);
    await link(saved, join(linked, file));
    await utimes(saved, old, old);
    await utimes(linked, old, old);
    await symlink(join(root, 'archive-backup-2026'), join(root, 'bangumi-archive-tmp-abcDEF'), 'junction');

    // Only POSIX can verify ownership and private directory permissions on legacy downloads.
    expect(await cleanupArchiveDownloads(root, now)).toEqual({ removed: process.getuid ? 2 : 1, failed: 0 });
    if (process.getuid) await expect(readdir(legacyDir)).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await readFile(legacy)).toEqual(bytes);
    expect(await readdir(root)).not.toContain('bangumi-archive-tmp-abc123');
    for (const kept of [saved, fresh, mixed, manual, generic, foreign, join(linked, file), join(root, 'bangumi-archive-tmp-abcDEF', file)]) {
      expect(await readFile(kept)).toEqual(bytes);
    }
    expect(await cleanupArchiveDownloads(root, now)).toEqual({ removed: 0, failed: 0 });
  });

  it('下载中断、超长、截断或校验失败只删除本次下载', async () => {
    const path = await destination();
    await writeFile(join(directory!, 'existing.txt'), '保留');
    for (const fetcher of [
      async () => { throw new Error('网络不可用'); },
      async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('读取失败')); } })),
      async () => new Response(bytes.subarray(0, 3)),
      async () => new Response(Buffer.alloc(bytes.length + 1)),
      async () => new Response(Buffer.alloc(bytes.length)),
    ]) {
      await expect(downloadRelease(release, path, fetcher)).rejects.toThrow('下载或文件校验失败');
      expect(await readdir(directory!)).toEqual(['existing.txt']);
    }
  });
});
