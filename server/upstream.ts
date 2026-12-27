/** One scheduler for JSON and image traffic; a task owns its deadline, not its HTTP callers. */
export interface RequestOptions {
  kind?: 'json' | 'image'; background?: boolean; timeoutMs?: number; maxBytes?: number;
  headers?: Record<string, string>; redirect?: RequestInit['redirect']; retry?: boolean; method?: 'GET' | 'POST'; body?: string;
  rating?: { intervalMs: number; onStart: (at: number) => void };
}
export interface UpstreamResponse { status: number; headers: Headers; bytes: Buffer }
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type UpstreamFailure = number | 'network' | 'timeout' | 'queue' | 'closed' | 'cooldown' | 'oversize';
export class UpstreamError extends Error {
  // A numeric failure is the original HTTP status, independent of our public API status.
  constructor(message: string, readonly statusCode = 502, readonly retryAt?: number, readonly failure: UpstreamFailure = 'network') { super(message); }
}
interface Task {
  bangumi: boolean;
  key: string; url: string; options: RequestOptions; started: number; deadline: number; available: number; attempt: number;
  controller: AbortController; timer: ReturnType<typeof setTimeout>; active: boolean; settled: boolean;
  resolve: (value: UpstreamResponse) => void; reject: (error: Error) => void; promise: Promise<UpstreamResponse>;
}
export class UpstreamClient {
  private bangumiActive = 0;
  private readonly bangumiTimeouts: number[] = [];
  private bangumiRetryAt = 0;
  private readonly tasks = new Map<string, Task>();
  private readonly queue: Task[] = [];
  private readonly cooldowns = new Map<string, number>();
  private readonly idleWaiters: (() => void)[] = [];
  private active = 0; private images = 0; private background = 0; private maintenance = 0; private foregroundRuns = 0;
  private closed = false; private wake?: ReturnType<typeof setTimeout>;
  constructor(private readonly fetcher: Fetcher = fetch, private readonly observe: (event: Record<string, unknown>) => void = () => {}) {}

  ratingIssue(url: string, issue: 'rating_parse_error' | 'rating_cooldown', retryMs?: number) {
    this.observe({ event: issue, source: new URL(url).hostname, retryMs });
  }
  request(url: string, options: RequestOptions = {}): Promise<UpstreamResponse> {
    if (this.closed) return Promise.reject(new UpstreamError('上游服务正在关闭', 503, undefined, 'closed'));
    const key = JSON.stringify([options.method ?? 'GET', url, options.headers ?? {}, options.body ?? null]);
    const pending = this.tasks.get(key);
    if (pending) { if (!options.background) { pending.options.background = false; this.pump(); } return pending.promise; }
    const origin = new URL(url).origin, bangumi = origin === 'https://api.bgm.tv';
    const now = Date.now(), retryAt = this.cooldowns.get(origin) ?? 0;
    if (retryAt > now) return Promise.reject(new UpstreamError('上游限流冷却中，请稍后重试', 503, retryAt, 'cooldown'));
    if (bangumi && this.bangumiRetryAt > now) return Promise.reject(this.bangumiUnavailable());
    if (this.queue.length >= 128) return Promise.reject(new UpstreamError('请求队列繁忙，请稍后重试', 503, undefined, 'queue'));
    let resolve!: Task['resolve'], reject!: Task['reject'];
    const promise = new Promise<UpstreamResponse>((yes, no) => { resolve = yes; reject = no; });
    const controller = new AbortController(), timeout = options.timeoutMs ?? (options.kind === 'image' ? 8000 : 12_000);
    const task: Task = { key, url, bangumi, options: { ...options }, started: now, deadline: now + timeout, available: now, attempt: 0, controller, active: false, settled: false, resolve, reject, promise, timer: setTimeout(() => {
      controller.abort(new UpstreamError('上游读取超时，请稍后重试', 504, undefined, 'timeout'));
      if (!task.active) this.finish(task, new UpstreamError('上游排队超时，请稍后重试', 504, undefined, 'queue'));
    }, timeout) };
    this.tasks.set(key, task); this.queue.push(task); this.pump(); return promise;
  }
  promote(url: string) {
    for (const task of this.queue) if (task.url === url) task.options.background = false;
    this.pump();
  }
  stats() { return { active: this.active, queued: this.queue.length, images: this.images, background: this.background }; }
  idle(): Promise<void> { return this.tasks.size ? new Promise(resolve => this.idleWaiters.push(resolve)) : Promise.resolve(); }
  close() {
    this.closed = true; clearTimeout(this.wake);
    for (const task of [...this.tasks.values()]) {
      const closed = new UpstreamError('上游服务已关闭', 503, undefined, 'closed');
      task.controller.abort(closed);
      if (!task.active) this.finish(task, closed);
    }
  }
  private pump() {
    clearTimeout(this.wake); this.wake = undefined;
    let next = Infinity;
    while (!this.closed && this.active < 4) {
      const now = Date.now();
      // Reserve one foreground slot. Ordinary maintenance still runs one task at a time.
      const eligible = this.queue.filter(task => task.available <= now && (!task.bangumi || this.bangumiActive < 3)
        && (!task.options.background || this.background < 3 && (task.options.rating || !this.maintenance))
        && (task.options.kind !== 'image' || this.images < 1));
      const task = (this.foregroundRuns >= 8 ? eligible.find(task => task.options.background) : undefined)
        ?? eligible.find(task => !task.options.background && task.options.kind === 'image')
        ?? eligible.find(task => !task.options.background) ?? eligible[0];
      if (!task) {
        // Use the same clock sample as eligibility so a retry due this millisecond isn't skipped.
        next = Math.min(...this.queue.map(task => task.available).filter(at => at > now));
        break;
      }
      this.queue.splice(this.queue.indexOf(task), 1);
      if (task.deadline <= now) {
        this.finish(task, new UpstreamError('上游排队超时，请稍后重试', 504, undefined, 'queue'));
        continue;
      }
      if (task.bangumi) this.bangumiActive++;
      task.active = true; this.active++;
      const background = !!task.options.background, image = task.options.kind === 'image';
      const maintenance = background && !task.options.rating;
      if (maintenance) this.maintenance++;
      if (background) { this.background++; this.foregroundRuns = 0; } else this.foregroundRuns++;
      if (image) this.images++;
      void this.run(task).finally(() => {
        this.active--;
        if (task.bangumi) this.bangumiActive--;
        if (background) this.background--;
        if (maintenance) this.maintenance--;
        if (image) this.images--;
        task.active = false;
        this.pump();
      });
    }
    if (Number.isFinite(next) && !this.closed) this.wake = setTimeout(() => this.pump(), Math.max(1, next - Date.now()));
  }
  private async run(task: Task) {
    let dispatched = Date.now();
    let retryAt: number | undefined;
    try {
      task.controller.signal.throwIfAborted();
      const origin = new URL(task.url).origin;
      const cooldown = this.cooldowns.get(origin) ?? 0;
      if (cooldown > Date.now()) throw new UpstreamError('上游限流冷却中，请稍后重试', 503, cooldown, 'cooldown');
      this.observe({ event: 'upstream_start', source: new URL(task.url).hostname, queueMs: Date.now() - task.started, kind: task.options.kind ?? 'json' });
      dispatched = Date.now();
      task.options.rating?.onStart(dispatched);
      const operation = (async () => {
        const agent = origin === 'https://api.bgm.tv'
          ? 'KONOK-A/Anime-Calendar/1.0.0 (https://github.com/KONOK-A/Anime-Calendar)' : 'anime-calendar/1.0.0';
        const response = await this.fetcher(task.url, { method: task.options.method ?? 'GET', ...(task.options.body === undefined ? {} : { body: task.options.body }), headers: { accept: task.options.kind === 'image' ? 'image/*' : 'application/json', 'user-agent': agent, ...task.options.headers }, signal: task.controller.signal, redirect: task.options.redirect });
        if (task.controller.signal.aborted) { void response.body?.cancel(); task.controller.signal.throwIfAborted(); }
        if (!response.ok && response.status !== 304 && !(task.options.redirect === 'manual' && response.status >= 300 && response.status < 400)) {
          void response.body?.cancel();
          const raw = response.headers.get('retry-after');
          let delay = 250;
          let retryAfter: number | undefined;
          if (raw && [403, 429, 503].includes(response.status)) {
            const seconds = Number(raw), until = Number.isFinite(seconds) && seconds >= 0 ? Date.now() + seconds * 1000 : Date.parse(raw);
            if (Number.isSafeInteger(until)) {
              retryAfter = until;
              delay = Math.max(0, until - Date.now());
            }
          }
          if (response.status === 429 || response.status === 503 && raw) this.cooldowns.set(origin, Date.now() + Math.max(1000, delay));
          const error = new UpstreamError(`上游返回 HTTP ${response.status}`, response.status === 429 ? 503 : 502, this.cooldowns.get(origin) ?? retryAfter, response.status);
          if ([429, 502, 503, 504].includes(response.status) && (error.retryAt ?? 0) <= Date.now() + delay) Object.assign(error, { retryDelay: delay });
          throw error;
        }
        const maxBytes = task.options.maxBytes ?? 2 * 1024 * 1024;
        if (Number(response.headers.get('content-length')) > maxBytes) { void response.body?.cancel(); throw new UpstreamError('上游响应过大', 502, undefined, 'oversize'); }
        const chunks: Uint8Array[] = []; let size = 0;
        const reader = response.body?.getReader();
        const abort = () => { void reader?.cancel().catch(() => {}); };
        task.controller.signal.addEventListener('abort', abort, { once: true });
        try {
          if (reader) while (true) {
            task.controller.signal.throwIfAborted(); const item = await reader.read(); if (item.done) break;
            size += item.value.byteLength;
            if (size > maxBytes) { void reader.cancel(); throw new UpstreamError('上游响应过大', 502, undefined, 'oversize'); }
            chunks.push(item.value);
          }
          task.controller.signal.throwIfAborted();
        } finally { task.controller.signal.removeEventListener('abort', abort); reader?.releaseLock(); }
        return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks) };
      })();
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => { abort = () => reject(task.controller.signal.reason); task.controller.signal.addEventListener('abort', abort, { once: true }); });
      try {
        const data = await Promise.race([operation, cancelled]);
        if (task.bangumi) this.bangumiTimeouts.length = 0;
        this.finish(task, null, data);
      }
      finally { task.controller.signal.removeEventListener('abort', abort); }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('上游请求失败');
      if (task.bangumi && failure instanceof UpstreamError && failure.failure === 'timeout'
          && Date.now() - dispatched >= 3000 && !this.closed) this.bangumiTimedOut();
      const delay = 'retryDelay' in failure ? Number(failure.retryDelay) : !(failure instanceof UpstreamError) && !task.controller.signal.aborted ? 250 : undefined;
      // A retry is also a real provider request, even if the first attempt failed immediately.
      const next = delay === undefined ? undefined : Math.max(Date.now() + delay, dispatched + (task.options.rating?.intervalMs ?? 0));
      if (task.options.retry !== false && task.attempt < 1 && next !== undefined && next < task.deadline && !this.closed) retryAt = next;
      else this.finish(task, failure);
    }
    if (retryAt !== undefined) { task.attempt++; task.available = retryAt; this.queue.push(task); }
  }
  private bangumiUnavailable() {
    return new UpstreamError('Bangumi 暂时响应缓慢，请稍后重试', 503, this.bangumiRetryAt, 'cooldown');
  }
  private bangumiTimedOut() {
    const now = Date.now();
    while (this.bangumiTimeouts.length && this.bangumiTimeouts[0]! < now - 15_000) this.bangumiTimeouts.shift();
    this.bangumiTimeouts.push(now);
    if (this.bangumiTimeouts.length < 3) {
      // Let simultaneous deadlines settle before starting another wave.
      for (const task of this.queue) if (task.bangumi) task.available = Math.max(task.available, now + 250);
      return;
    }
    this.bangumiTimeouts.length = 0;
    this.bangumiRetryAt = now + 5000;
    for (const task of [...this.queue]) if (task.bangumi) this.finish(task, this.bangumiUnavailable());
  }
  private finish(task: Task, error: Error | null, result?: UpstreamResponse) {
    if (task.settled) return;
    task.settled = true; clearTimeout(task.timer); this.tasks.delete(task.key);
    const queued = this.queue.indexOf(task); if (queued >= 0) this.queue.splice(queued, 1);
    const failure = error instanceof UpstreamError ? error.failure : error ? 'network' : undefined;
    this.observe({ event: 'upstream_end', source: new URL(task.url).hostname, durationMs: Date.now() - task.started, ok: !error,
      reason: typeof failure === 'number' ? 'http' : failure, status: typeof failure === 'number' ? failure : undefined, retries: task.attempt });
    if (error) task.reject(error); else task.resolve(result!);
    if (!this.tasks.size) this.idleWaiters.splice(0).forEach(resolve => resolve());
  }
}
