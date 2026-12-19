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

const PORT = Number(process.env.WORKBENCH_PORT || 4320);
const HOST = process.env.WORKBENCH_HOST || '127.0.0.1';
const MAX_CONCURRENCY = Number(process.env.WORKBENCH_MAX_CONCURRENCY || 2);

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

server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({
      ok: true,
      url: `http://${HOST}:${PORT}/`,
      db: configStore.dbPath,
      recoveredInterruptedJobs: recovered,
      staticFrontend: existsSync(staticDir),
    }),
  );
});

const shutdown = () => {
  queue.cancelAll();
  studioPool.closeAll();
  hub.close();
  server.closeAllConnections?.();
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
