export async function json<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) }); } catch { throw new Error('连不上服务器，请稍后再试'); }
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error ?? `服务暂时不可用（${response.status}）`), { statusCode: response.status });
  return value as T;
}

// A route change only cancels follow-up requests. Initial reads can be reused across pages.
export class RequestScope {
  private active = new Set<AbortController>();
  private followUps = new Set<AbortController>();
  private disposed = false;

  begin() {
    const controller = new AbortController();
    if (this.disposed) controller.abort();
    else this.active.add(controller);
    return controller;
  }

  followUp(controller: AbortController) {
    if (!controller.signal.aborted) this.followUps.add(controller);
  }

  release(controller: AbortController) {
    this.followUps.delete(controller);
    this.active.delete(controller);
  }

  cancelFollowUps() {
    for (const controller of this.followUps) controller.abort('route-changed');
    this.followUps.clear();
  }

  dispose() {
    this.disposed = true;
    for (const controller of this.active) controller.abort();
    this.active.clear();
    this.followUps.clear();
  }
}
