export interface QueuedTask {
  jobId: string;
  beforeDispatch?: (jobId: string) => void;
  run: (signal: AbortSignal) => Promise<void>;
}

interface ActiveTask {
  controller: AbortController;
  promise: Promise<void>;
}

interface PendingTask extends QueuedTask {
  controller: AbortController;
}

function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  const bounded = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, bounded);
    timer.unref();
    void promise.finally(() => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(true);
    });
  });
}

export class JobQueue {
  private readonly maxConcurrency: number;
  private readonly onError?: (jobId: string, err: unknown) => void;
  private readonly active = new Map<string, ActiveTask>();
  private readonly activePromises = new Map<string, Promise<void>>();
  private readonly pending: PendingTask[] = [];

  constructor(maxConcurrency = 2, options?: { onError?: (jobId: string, err: unknown) => void }) {
    const parsed = Number.isFinite(maxConcurrency) ? Math.floor(maxConcurrency) : 2;
    this.maxConcurrency = Math.max(1, parsed);
    this.onError = options?.onError;
  }

  enqueue(task: QueuedTask): { accepted: boolean; position: number } {
    if (this.active.has(task.jobId) || this.pending.some((p) => p.jobId === task.jobId)) {
      return { accepted: false, position: -1 };
    }
    const controller = new AbortController();
    this.pending.push({ ...task, controller });
    const position = this.pending.length;
    this.drain();
    return { accepted: true, position: this.active.has(task.jobId) ? 0 : position };
  }

  cancel(jobId: string): boolean {
    const pendingIdx = this.pending.findIndex((p) => p.jobId === jobId);
    if (pendingIdx >= 0) {
      const [removed] = this.pending.splice(pendingIdx, 1);
      removed?.controller.abort();
      return true;
    }
    const running = this.active.get(jobId);
    if (running) {
      running.controller.abort();
      return true;
    }
    return false;
  }

  async cancelAndWait(jobId: string, timeoutMs = 6000): Promise<boolean> {
    const pendingIdx = this.pending.findIndex((p) => p.jobId === jobId);
    if (pendingIdx >= 0) {
      const [removed] = this.pending.splice(pendingIdx, 1);
      removed?.controller.abort();
      return true;
    }
    const running = this.active.get(jobId);
    const promise = this.activePromises.get(jobId) ?? running?.promise;
    if (!running && !promise) return false;
    running?.controller.abort();
    if (promise) {
      const settled = await waitWithTimeout(promise, timeoutMs);
      return settled || !this.active.has(jobId);
    }
    return !this.active.has(jobId);
  }

  cancelAll(): void {
    while (this.pending.length > 0) {
      const removed = this.pending.shift();
      removed?.controller.abort();
    }
    for (const running of this.active.values()) {
      running.controller.abort();
    }
  }

  async cancelAllAndWait(timeoutMs = 6000): Promise<void> {
    const promises = [...this.activePromises.values()];
    this.cancelAll();
    if (promises.length > 0) {
      await waitWithTimeout(Promise.allSettled(promises), timeoutMs);
    }
  }

  isBusy(jobId: string): boolean {
    return this.active.has(jobId) || this.pending.some((p) => p.jobId === jobId);
  }

  stats(): { active: number; queued: number; maxConcurrency: number } {
    return { active: this.active.size, queued: this.pending.length, maxConcurrency: this.maxConcurrency };
  }

  private drain(): void {
    while (this.active.size < this.maxConcurrency && this.pending.length > 0) {
      const next = this.pending.shift();
      if (!next) break;
      let resolveDone!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      this.active.set(next.jobId, { controller: next.controller, promise });
      this.activePromises.set(next.jobId, promise);

      let runPromise: Promise<void>;
      try {
        next.beforeDispatch?.(next.jobId);
        runPromise = Promise.resolve(next.run(next.controller.signal));
      } catch (err) {
        this.reportTaskError(next.jobId, err);
        runPromise = Promise.resolve();
      }
      void runPromise
        .catch((err) => {
          this.reportTaskError(next.jobId, err);
        })
        .finally(() => {
          this.active.delete(next.jobId);
          this.activePromises.delete(next.jobId);
          resolveDone();
          this.drain();
        });
    }
  }

  private reportTaskError(jobId: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[workbench] Unhandled job task error (${jobId}): ${msg}`);
    try {
      this.onError?.(jobId, err);
    } catch {
      // ignore error-hook failures so queue drain never stalls
    }
  }
}
