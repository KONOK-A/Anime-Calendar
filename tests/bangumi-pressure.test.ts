import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamClient, UpstreamError } from '../server/upstream.js';

const subject = (n: number) => 'https://api.bgm.tv/v0/subjects/' + n;
const cover = 'https://lain.bgm.tv/pic/cover/c/01/23/1.jpg';
afterEach(() => vi.useRealTimers());

describe('Bangumi 慢请求隔离', () => {
  it('详情积压不堵住独立图片来源，重复请求仍合并', async () => {
    const calls: string[] = [];
    const client = new UpstreamClient(async (url, init) => {
      calls.push(url);
      if (url === cover) return new Response('cover');
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    });
    const tasks = [1,2,3,4,5,6].map(n => client.request(subject(n)));
    expect(client.request(subject(6))).toBe(tasks[5]);
    const poster = client.request(cover, { kind: 'image' });
    const settled = Promise.allSettled([...tasks, poster]);
    try {
      expect(calls).toContain(cover);
      expect((await poster).bytes.toString()).toBe('cover');
      expect(client.stats().active).toBeLessThanOrEqual(4);
    } finally { client.close(); await settled; await client.idle(); }
  });
  it('连续真实超时后暂停同源请求，排队项立刻释放，恢复后可重新获取', async () => {
    vi.useFakeTimers();
    let healthy = false;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (healthy || url === cover) return new Response('ok');
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    });
    const client = new UpstreamClient(fetcher);
    const tasks = [1,2,3].map(i => client.request(subject(i)));
    const queued = client.request(subject(4), { timeoutMs: 30000 }).catch(e => e);
    const settled = Promise.allSettled([...tasks, queued]);
    try {
      await vi.advanceTimersByTimeAsync(12020);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(await queued).toMatchObject({ failure:'cooldown' });
      await expect(client.request(subject(5))).rejects.toMatchObject({failure:'cooldown'});
      expect((await client.request(cover,{kind:'image'})).status).toBe(200);
      await vi.advanceTimersByTimeAsync(10000);
      healthy=true;
      expect((await client.request(subject(1))).status).toBe(200);
    } finally { client.close(); await settled; }
  });
  it('排队耗尽预算的任务不转成上游读取失败', async () => {
    vi.useFakeTimers();
    const client = new UpstreamClient(async (_url,init) => new Promise<Response>((_,reject)=>init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason))));
    const tasks = Array.from({length:12},(_,i)=>client.request(subject(i)).catch((e:UpstreamError)=>e));
    await vi.advanceTimersByTimeAsync(12020);
    const errors = await Promise.all(tasks);
    expect(errors.filter(x=>x instanceof UpstreamError && x.failure==='timeout')).toHaveLength(3);
    expect(errors.slice(3).every(x=>x instanceof UpstreamError && ['queue','cooldown'].includes(String(x.failure)))).toBe(true);
    await client.idle();
    expect(client.stats().queued).toBe(0);
    client.close();
  });
});
