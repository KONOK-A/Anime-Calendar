import { monitorEventLoopDelay } from 'node:perf_hooks';

export function observeRuntime(stats: () => Record<string, unknown>, output: (line: string) => void = console.log) {
  const delay = monitorEventLoopDelay({ resolution: 20 }); delay.enable();
  let requests = 0, failures = 0, cacheHits = 0, upstream = 0, maxQueueMs = 0;
  const upstreamErrors = new Map<string, number>();
  let ratingCooldowns = 0, ratingRequests = 0, slowRatings = 0;
  const observe = (event: Record<string, unknown>) => {
    if (event.event === 'http') {
      const slow = Number(event.durationMs) >= 2000, failed = Number(event.status) >= 500;
      requests++; if (failed) failures++; if (event.cache === 'hit') cacheHits++;
      if (event.route === '/api/anime/:id/ratings') { ratingRequests++; if (slow) slowRatings++; }
      if (!slow && !failed) return;
    } else if (event.event === 'upstream_start') {
      upstream++; maxQueueMs = Math.max(maxQueueMs, Number(event.queueMs) || 0);
      return;
    } else if (event.event === 'upstream_end' || event.event === 'rating_parse_error') {
      if (event.event === 'upstream_end' && event.ok !== false) return;
      const reason = event.event === 'rating_parse_error' ? 'parse' : event.reason === 'http' ? `http_${event.status}` : String(event.reason ?? 'unknown');
      upstreamErrors.set(reason, (upstreamErrors.get(reason) ?? 0) + 1);
    } else if (event.event === 'rating_cooldown') ratingCooldowns++;
    output(JSON.stringify(event));
  };
  const timer = setInterval(() => {
    const memory = process.memoryUsage();
    output(JSON.stringify({ event: 'runtime', requests, failures, cacheHits, upstream, maxQueueMs,
      upstreamErrors: Object.fromEntries(upstreamErrors), ratingCooldowns, ratingRequests, slowRatings,
      rssBytes: memory.rss, heapBytes: memory.heapUsed, eventLoopP95Ms: Math.round(delay.percentile(95) / 1e6 * 100) / 100, ...stats() }));
    upstreamErrors.clear(); ratingCooldowns = ratingRequests = slowRatings = 0;
    requests = failures = cacheHits = upstream = maxQueueMs = 0; delay.reset();
  }, 30_000); timer.unref();
  return { observe, stop: () => { clearInterval(timer); delay.disable(); } };
}
