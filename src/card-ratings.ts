interface Request {
  id: string;
  signal: AbortSignal;
  resolve: (row: unknown) => void;
  reject: (reason: unknown) => void;
}

// IntersectionObserver callbacks and local cache reads finish at slightly
// different times. Share a short window, but keep cancellation per card.
export function createCardRatings(read: (url: string, init: RequestInit) => Promise<unknown>) {
  let queue: Request[] = [];
  async function send(batch: Request[]) {
    const controller = new AbortController();
    const cancel = () => {
      if (batch.every(entry => entry.signal.aborted)) controller.abort();
    };
    for (const entry of batch) entry.signal.addEventListener('abort', cancel);
    try {
      const params = new URLSearchParams({ ids: batch.map(entry => entry.id).join(',') });
      const rows = await read('/api/ratings?' + params, { signal: controller.signal });
      if (!Array.isArray(rows)) throw new Error('评分数据异常');
      const byId = new Map(rows.map(row => [row?.id, row]));
      for (const entry of batch) entry.resolve(byId.get(entry.id));
    } catch (error) {
      for (const entry of batch) entry.reject(error);
    } finally {
      for (const entry of batch) entry.signal.removeEventListener('abort', cancel);
    }
  }
  function flush() {
    const active = queue.filter(entry => !entry.signal.aborted);
    queue = [];
    for (let i = 0; i < active.length; i += 24) void send(active.slice(i, i + 24));
  }
  return (id: string, signal: AbortSignal) => new Promise<unknown>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    if (!queue.length) setTimeout(flush, 32);
    queue.push({ id, signal,
      resolve: row => { signal.removeEventListener('abort', cancel); resolve(row); },
      reject: error => { signal.removeEventListener('abort', cancel); reject(error); },
    });
  });
}
