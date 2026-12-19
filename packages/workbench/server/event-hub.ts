import type { ServerResponse } from 'node:http';

export class JobEventHub {
  private readonly channels = new Map<string, Set<ServerResponse>>();
  private readonly heartbeat: ReturnType<typeof setInterval>;

  constructor() {
    this.heartbeat = setInterval(() => {
      for (const [jobId, clients] of [...this.channels.entries()]) {
        for (const res of [...clients]) {
          this.safeWrite(jobId, res, ': ping\n\n');
        }
      }
    }, 15_000);
    this.heartbeat.unref();
  }

  private remove(jobId: string, res: ServerResponse): void {
    const set = this.channels.get(jobId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) this.channels.delete(jobId);
  }

  private safeWrite(jobId: string, res: ServerResponse, chunk: string): void {
    if (res.writableEnded || res.destroyed) {
      this.remove(jobId, res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      this.remove(jobId, res);
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  subscribe(jobId: string, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    let set = this.channels.get(jobId);
    if (!set) {
      set = new Set();
      this.channels.set(jobId, set);
    }
    set.add(res);
    const cleanup = () => this.remove(jobId, res);
    res.on('close', cleanup);
    res.on('error', cleanup);
    this.safeWrite(jobId, res, 'retry: 1500\n\n');
  }

  emit(jobId: string, event: string, data: unknown): void {
    const clients = this.channels.get(jobId);
    if (!clients || clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...clients]) {
      this.safeWrite(jobId, res, payload);
    }
  }

  close(): void {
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
