import { createServer } from 'node:http';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from './config.ts';
import { assertSupportedNodeVersion, WorkbenchDb } from './db.ts';
import { JobEventHub } from './event-hub.ts';
import { killActivePipelineProcessesSync, ReplicationPipeline } from './pipeline.ts';
import { JobQueue } from './queue.ts';
import { createRequestHandler } from './router.ts';
import { StudioProcessPool } from './studio-pool.ts';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const ORPHAN_TEMP_RE =
  /(?:\.upload-[^/\\]+\.tmp$|^anchor-req-.*\.json$|^cloned-preview-.*\.txt$|\.tmp$|\.tmp\.mp4$|\.tmp-[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.[^./\\]+$|\.bak-[0-9a-f-]{36}$|\.[0-9a-f]{8}\.bak$)/i;
export const PAID_ANCHOR_TMP_RE = /^host-anchor\.png\.gen-[0-9a-f]{16}\.tmp$/;

export function sweepOrphanTempFiles(rootDir: string, maxDepth = 6): number {
  let removed = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.caption-')) {
          try {
            const st = lstatSync(fullPath);
            if (!st.isSymbolicLink() && st.isDirectory()) {
              rmSync(fullPath, { recursive: true, force: true });
              removed += 1;
            }
          } catch {
            // ignore locked/unremovable staging directory
          }
          continue;
        }
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && ORPHAN_TEMP_RE.test(entry.name) && !PAID_ANCHOR_TMP_RE.test(entry.name)) {
        try {
          rmSync(fullPath, { force: true });
          removed += 1;
        } catch {
          // ignore locked/unremovable file
        }
      }
    }
  };
  walk(rootDir, 0);
  return removed;
}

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

function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    const resolvedArgv = realpathSync(argv1);
    const resolvedSelf = realpathSync(selfPath);
    return process.platform === 'win32'
      ? resolvedArgv.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedArgv === resolvedSelf;
  } catch {
    const resolvedArgv = resolve(argv1);
    const resolvedSelf = resolve(selfPath);
    return process.platform === 'win32'
      ? resolvedArgv.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedArgv === resolvedSelf;
  }
}

function startServer(): void {
  assertSupportedNodeVersion();

  const PORT = parsePort(process.env.WORKBENCH_PORT, 4320);
  const HOST = process.env.WORKBENCH_HOST?.trim() || '127.0.0.1';
  const MAX_CONCURRENCY = parseMaxConcurrency(process.env.WORKBENCH_MAX_CONCURRENCY, 2);

  if (!LOOPBACK_HOSTS.has(HOST.toLowerCase())) {
    console.warn(
      `[workbench] WARNING: WORKBENCH_HOST is set to non-loopback "${HOST}". ` +
        `Requests with non-loopback Host headers are still rejected (403); bind to 127.0.0.1 for normal local use.`,
    );
  }

  const configStore = new ConfigStore();
  const sweptTempFiles = sweepOrphanTempFiles(configStore.jobsDir);
  const db = new WorkbenchDb(configStore.dbPath);
  const recovered = db.recoverInterruptedJobs();
  const hub = new JobEventHub();
  const queue = new JobQueue(MAX_CONCURRENCY);
  const studioPool = new StudioProcessPool();
  const pipeline = new ReplicationPipeline({ db, configStore, hub });

  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const staticDir = resolve(pkgRoot, 'dist/web');
  const hasStaticFrontend = existsSync(staticDir);
  const hasBuiltCli = existsSync(configStore.getResolved().tools.cliPath);

  if (!hasStaticFrontend) {
    console.warn(
      '[workbench] HINT: dist/web is missing. Run "npm run build:workbench" to serve the UI here, or run "npm run dev:web -w @popost/workbench" in another terminal.',
    );
  }
  if (!hasBuiltCli) {
    console.warn(
      '[workbench] HINT: skills/popost/dist/cli.js is missing. Run "npm run build:skill" before analyzing/producing videos or opening Studio.',
    );
  }

  const requestHandler = createRequestHandler({
    db,
    configStore,
    hub,
    queue,
    pipeline,
    studioPool,
    staticDir: hasStaticFrontend ? staticDir : undefined,
  });

  const server = createServer(requestHandler);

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
    studioPool.closeAllSync();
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
        sweptTempFiles,
        staticFrontend: hasStaticFrontend,
        cliBuilt: hasBuiltCli,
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
      killActivePipelineProcessesSync();
      closeDbOnce();
      process.exit(0);
    }, 6500);
    forceExit.unref();
    void Promise.all([
      requestHandler.abortActiveOpsAndWait(5000),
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
  if (process.platform !== 'win32') {
    process.on('SIGHUP', shutdown);
  }
  process.once('exit', () => {
    killActivePipelineProcessesSync();
    closeDbOnce();
    studioPool.closeAllSync();
  });
}

if (isEntryPoint()) {
  startServer();
}
