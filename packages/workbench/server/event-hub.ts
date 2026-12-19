import type { ServerResponse } from 'node:http';

export interface JobEventHubOptions {
  maxClientsPerJob?: number;
  maxTotalClients?: number;
  maxBufferedBytes?: number;
}

export class JobEventHub {
  private readonly channels = new Map<string, Set<ServerResponse>>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly maxClientsPerJob: number;
  private readonly maxTotalClients: number;
  private readonly maxBufferedBytes: number;
  private closed = false;

  constructor(options: JobEventHubOptions = {}) {
    this.maxClientsPerJob = options.maxClientsPerJob ?? 20;
    this.maxTotalClients = options.maxTotalClients ?? 100;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 1024 * 1024;
    this.heartbeat = setInterval(() => {
      for (const [jobId, clients] of [...this.channels.entries()]) {
        for (const res of [...clients]) {
          this.safeWrite(jobId, res, ': ping\n\n');
        }
      }
    }, 15_000);
    this.heartbeat.unref();
  }

  private countTotalClients(): number {
    let total = 0;
    for (const clients of this.channels.values()) {
      total += clients.size;
    }
    return total;
  }

  private remove(jobId: string, res: ServerResponse): void {
    const set = this.channels.get(jobId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) this.channels.delete(jobId);
  }

  private dropClient(jobId: string, res: ServerResponse): void {
    this.remove(jobId, res);
    try {
      res.destroy();
    } catch {
      // ignore
    }
  }

  private safeWrite(jobId: string, res: ServerResponse, chunk: string): void {
    if (res.writableEnded || res.destroyed) {
      this.remove(jobId, res);
      return;
    }
    if ((res.writableLength ?? 0) > this.maxBufferedBytes) {
      this.dropClient(jobId, res);
      return;
    }
    try {
      res.write(chunk);
      if ((res.writableLength ?? 0) > this.maxBufferedBytes) {
        this.dropClient(jobId, res);
      }
    } catch {
      this.dropClient(jobId, res);
    }
  }

  private rejectSubscribe(res: ServerResponse, status: number, error: string): false {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error }));
    }
    return false;
  }

  subscribe(jobId: string, res: ServerResponse): boolean {
    if (this.closed) {
      return this.rejectSubscribe(res, 503, 'Event hub is shutting down');
    }
    if (this.countTotalClients() >= this.maxTotalClients) {
      return this.rejectSubscribe(res, 429, 'Too many active SSE connections');
    }
    const existing = this.channels.get(jobId);
    if (existing && existing.size >= this.maxClientsPerJob) {
      return this.rejectSubscribe(res, 429, 'Too many active SSE connections for this job');
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    let set = existing;
    if (!set) {
      set = new Set();
      this.channels.set(jobId, set);
    }
    set.add(res);
    const cleanup = () => this.remove(jobId, res);
    res.on('close', cleanup);
    res.on('error', cleanup);
    this.safeWrite(jobId, res, 'retry: 1500\n\n');
    return true;
  }

  send(jobId: string, res: ServerResponse, event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    this.safeWrite(jobId, res, payload);
  }

  emit(jobId: string, event: string, data: unknown): void {
    const clients = this.channels.get(jobId);
    if (!clients || clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...clients]) {
      this.safeWrite(jobId, res, payload);
    }
  }

  closeJob(jobId: string): void {
    const clients = this.channels.get(jobId);
    if (!clients) return;
    this.channels.delete(jobId);
    for (const res of [...clients]) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const clients of this.channels.values()) {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    this.channels.clear();
  }
}
