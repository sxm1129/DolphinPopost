export interface QueuedTask {
  jobId: string;
  run: (signal: AbortSignal) => Promise<void>;
}

interface ActiveTask {
  controller: AbortController;
  promise: Promise<void>;
}

interface PendingTask extends QueuedTask {
  controller: AbortController;
}

export class JobQueue {
  private readonly maxConcurrency: number;
  private readonly active = new Map<string, ActiveTask>();
  private readonly pending: PendingTask[] = [];

  constructor(maxConcurrency = 2) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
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

  cancelAll(): void {
    while (this.pending.length > 0) {
      const removed = this.pending.shift();
      removed?.controller.abort();
    }
    for (const running of this.active.values()) {
      running.controller.abort();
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
      const promise = next
        .run(next.controller.signal)
        .catch(() => undefined)
        .finally(() => {
          this.active.delete(next.jobId);
          this.drain();
        });
      this.active.set(next.jobId, { controller: next.controller, promise });
    }
  }
}
