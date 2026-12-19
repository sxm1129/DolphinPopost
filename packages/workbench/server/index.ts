import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from './config.ts';
import { assertSupportedNodeVersion, WorkbenchDb } from './db.ts';
import { JobEventHub } from './event-hub.ts';
import { ReplicationPipeline } from './pipeline.ts';
import { JobQueue } from './queue.ts';
import { createRequestHandler } from './router.ts';
import { StudioProcessPool } from './studio-pool.ts';

assertSupportedNodeVersion();

function parsePort(raw: string | undefined, fallback = 4320): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function parseMaxConcurrency(raw: string | undefined, fallback = 2): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

const PORT = parsePort(process.env.WORKBENCH_PORT, 4320);
const HOST = process.env.WORKBENCH_HOST?.trim() || '127.0.0.1';
const MAX_CONCURRENCY = parseMaxConcurrency(process.env.WORKBENCH_MAX_CONCURRENCY, 2);

const configStore = new ConfigStore();
const db = new WorkbenchDb(configStore.dbPath);
const recovered = db.recoverInterruptedJobs();
const hub = new JobEventHub();
const queue = new JobQueue(MAX_CONCURRENCY);
const studioPool = new StudioProcessPool();
const pipeline = new ReplicationPipeline({ db, configStore, hub });

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const staticDir = resolve(pkgRoot, 'dist/web');

const server = createServer(
  createRequestHandler({
    db,
    configStore,
    hub,
    queue,
    pipeline,
    studioPool,
    staticDir: existsSync(staticDir) ? staticDir : undefined,
  }),
);

let dbClosed = false;
const closeDbOnce = () => {
  if (dbClosed) return;
  dbClosed = true;
  try {
    db.close();
  } catch {
    // ignore
  }
};

server.on('error', (err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  hub.close();
  studioPool.closeAll();
  closeDbOnce();
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  const displayHost = HOST.includes(':') && !HOST.startsWith('[') ? `[${HOST}]` : HOST;
  console.log(
    JSON.stringify({
      ok: true,
      url: `http://${displayHost}:${actualPort}/`,
      db: configStore.dbPath,
      recoveredInterruptedJobs: recovered,
      staticFrontend: existsSync(staticDir),
    }),
  );
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const serverClosePromise = new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
  hub.close();
  server.closeAllConnections?.();
  const forceExit = setTimeout(() => {
    closeDbOnce();
    process.exit(0);
  }, 6500);
  forceExit.unref();
  void Promise.all([
    queue.cancelAllAndWait(5000),
    studioPool.closeAllAndWait(5000),
  ]).finally(() => {
    void serverClosePromise.finally(() => {
      clearTimeout(forceExit);
      closeDbOnce();
      process.exit(0);
    });
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
