import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ORPHAN_TEMP_RE, PAID_ANCHOR_TMP_RE, sweepOrphanTempFiles } from '../index.ts';
import {
  getInitialTerminatePlan,
  StudioProcessPool,
  terminateChildAndWait,
  terminateChildSync,
} from '../studio-pool.ts';

const dirs: string[] = [];
const pools: StudioProcessPool[] = [];

afterEach(async () => {
  while (pools.length) {
    const p = pools.pop()!;
    await p.closeAllAndWait(3000);
  }
  while (dirs.length) {
    const d = dirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

describe('StudioProcessPool', () => {
  it('kills in-flight opening Studio process on closeJobAndWait and rejects open() without leaking session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-opening-'));
    dirs.push(dir);
    const pidFile = join(dir, 'child.pid');
    const cliPath = join(dir, 'slow-studio.mjs');

    // Mock CLI that records its PID immediately and stays silent (simulating slow startup)
    writeFileSync(
      cliPath,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);

    const openPromise = pool.open({
      jobId: 'job-opening',
      cliPath,
      projectDir: dir,
    });
    // Attach rejection handler immediately to avoid unhandled rejection warning
    const settled = openPromise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
    );

    const pid = Number(await waitForFile(pidFile));
    expect(pid).toBeGreaterThan(0);
    expect(isPidAlive(pid)).toBe(true);

    await pool.closeJobAndWait('job-opening', 3000);

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain('cancelled');
    }
    expect(isPidAlive(pid)).toBe(false);
  });

  it('kills all in-flight opening Studio processes on closeAllAndWait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-all-'));
    dirs.push(dir);
    const pidFile1 = join(dir, 'child1.pid');
    const pidFile2 = join(dir, 'child2.pid');
    const cliPath = join(dir, 'slow-studio-env.mjs');

    writeFileSync(
      cliPath,
      [
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(process.env.TEST_PID_FILE, String(process.pid), "utf8");',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);

    const p1 = pool
      .open({ jobId: 'j1', cliPath, projectDir: dir, env: { TEST_PID_FILE: pidFile1 } })
      .catch((e: unknown) => e);
    const p2 = pool
      .open({ jobId: 'j2', cliPath, projectDir: dir, env: { TEST_PID_FILE: pidFile2 } })
      .catch((e: unknown) => e);

    const pid1 = Number(await waitForFile(pidFile1));
    const pid2 = Number(await waitForFile(pidFile2));
    expect(isPidAlive(pid1)).toBe(true);
    expect(isPidAlive(pid2)).toBe(true);

    await pool.closeAllAndWait(3000);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeInstanceOf(Error);
    expect(r2).toBeInstanceOf(Error);
    expect(isPidAlive(pid1)).toBe(false);
    expect(isPidAlive(pid2)).toBe(false);
  });

  it('rejects cleanly without hanging when Studio child prints a malformed URL JSON line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-badurl-'));
    dirs.push(dir);
    const cliPath = join(dir, 'bad-url-studio.mjs');

    writeFileSync(
      cliPath,
      [
        'console.log(JSON.stringify({ ok: true, url: "not-a-valid-url" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);

    await expect(
      pool.open({ jobId: 'job-bad-url', cliPath, projectDir: dir }),
    ).rejects.toThrow(/malformed URL/i);
  });

  it('reuses healthy session and escalates SIGTERM -> SIGKILL in closeJobAndWait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sigkill-'));
    dirs.push(dir);
    const pidFile = join(dir, 'stubborn.pid');
    const cliPath = join(dir, 'stubborn-studio.mjs');

    // Mock CLI that ignores SIGTERM and prints a valid loopback URL
    writeFileSync(
      cliPath,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
        "process.on('SIGTERM', () => {});",
        'console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45678" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);

    const s1 = await pool.open({ jobId: 'job-stubborn', cliPath, projectDir: dir });
    const s2 = await pool.open({ jobId: 'job-stubborn', cliPath, projectDir: dir });
    expect(s1).toEqual({ jobId: 'job-stubborn', url: 'http://127.0.0.1:45678', port: 45678 });
    expect(s2).toEqual(s1);

    const pid = Number(await waitForFile(pidFile));
    expect(isPidAlive(pid)).toBe(true);

    // Must escalate to SIGKILL within timeoutMs and terminate the stubborn child
    await pool.closeJobAndWait('job-stubborn', 1000);
    expect(isPidAlive(pid)).toBe(false);
  });

  it('rejects non-loopback or credentialed URLs, strips API keys from child env, and awaits closing on open()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sec-'));
    dirs.push(dir);
    const nonLoopbackCli = join(dir, 'non-loopback.mjs');
    writeFileSync(
      nonLoopbackCli,
      [
        'console.log(JSON.stringify({ ok: true, url: "http://evil.example:8080" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const credCli = join(dir, 'cred-url.mjs');
    writeFileSync(
      credCli,
      [
        'console.log(JSON.stringify({ ok: true, url: "http://user:pass@127.0.0.1:45679" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const envDumpFile = join(dir, 'env.json');
    const envCli = join(dir, 'env-studio.mjs');
    writeFileSync(
      envCli,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({ MAAS_API_KEY: process.env.MAAS_API_KEY ?? null, POPOST_API_KEY: process.env.POPOST_API_KEY ?? null, POPOST_LLM_KEY: process.env.POPOST_LLM_KEY ?? null }), 'utf8');`,
        'console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45680" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);

    await expect(pool.open({ jobId: 'job-evil', cliPath: nonLoopbackCli, projectDir: dir })).rejects.toThrow(
      /loopback/i,
    );
    await expect(pool.open({ jobId: 'job-cred', cliPath: credCli, projectDir: dir })).rejects.toThrow(
      /credentials/i,
    );

    // Strip secrets from child env
    await pool.open({
      jobId: 'job-env',
      cliPath: envCli,
      projectDir: dir,
      env: {
        MAAS_API_KEY: 'secret-maas',
        POPOST_API_KEY: 'secret-popost',
        POPOST_LLM_KEY: 'secret-llm',
      },
    });
    expect(JSON.parse(readFileSync(envDumpFile, 'utf8'))).toEqual({
      MAAS_API_KEY: null,
      POPOST_API_KEY: null,
      POPOST_LLM_KEY: null,
    });

    // open() awaits in-flight closing before spawning replacement
    const slowClosePid = join(dir, 'slow-close.pid');
    const slowCloseCli = join(dir, 'slow-close.mjs');
    const reopenFile = join(dir, 'reopen-saw-old-alive.txt');
    writeFileSync(
      slowCloseCli,
      [
        "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
        `const pidPath = ${JSON.stringify(slowClosePid)};`,
        `const reportPath = ${JSON.stringify(reopenFile)};`,
        'if (!existsSync(pidPath)) {',
        '  writeFileSync(pidPath, String(process.pid), "utf8");',
        '  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 120));',
        '  console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45681" }));',
        '} else {',
        '  const oldPid = Number(readFileSync(pidPath, "utf8").trim());',
        '  let alive = false; try { process.kill(oldPid, 0); alive = true; } catch {}',
        '  writeFileSync(reportPath, String(alive), "utf8");',
        '  console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45682" }));',
        '}',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    await pool.open({ jobId: 'job-reopen', cliPath: slowCloseCli, projectDir: dir });
    await waitForFile(slowClosePid);
    const closing = pool.closeJobAndWait('job-reopen', 2000);
    const reopened = await pool.open({ jobId: 'job-reopen', cliPath: slowCloseCli, projectDir: dir });
    await closing;
    expect(reopened.port).toBe(45682);
    expect(await waitForFile(reopenFile)).toBe('false');

    // Missing cliPath rejects with 400 status
    await expect(
      pool.open({ jobId: 'job-missing-cli', cliPath: join(dir, 'does-not-exist.js'), projectDir: dir }),
    ).rejects.toMatchObject({ status: 400 });

    // Closed pool rejects open()
    await pool.closeAllAndWait(2000);
    await expect(pool.open({ jobId: 'job-after-close', cliPath: envCli, projectDir: dir })).rejects.toMatchObject({
      status: 503,
    });
  });

  it('isolates POPOST_HOME, strips secrets/POPOST_BASE_URL case-insensitively, maps StudioPoolError status, and enforces maxSessions LRU', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-iso-'));
    dirs.push(dir);
    const envDumpFile = join(dir, 'env-iso.json');
    const cliPath = join(dir, 'iso-studio.mjs');
    writeFileSync(
      cliPath,
      [
        "import { writeFileSync } from 'node:fs';",
        `if (process.env.DUMP_ENV) writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({ keys: Object.keys(process.env), home: process.env.POPOST_HOME ?? null }), 'utf8');`,
        'const port = Number(process.env.FAKE_PORT || 45700);',
        'console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${port}` }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const earlyExitCli = join(dir, 'early-exit.mjs');
    writeFileSync(earlyExitCli, 'process.stderr.write("boom"); process.exit(2);\n', 'utf8');
    const timeoutCli = join(dir, 'timeout-studio.mjs');
    writeFileSync(timeoutCli, 'setInterval(() => {}, 1000);\n', 'utf8');

    const pool = new StudioProcessPool(60_000, 5_000, 2, 0);
    pools.push(pool);
    const timeoutPool = new StudioProcessPool(60_000, 250, 1, 0);
    pools.push(timeoutPool);

    // Typed HTTP status mapping: early exit -> 502, startup timeout -> 504 (with ms label, never "0s")
    await expect(pool.open({ jobId: 'j-early', cliPath: earlyExitCli, projectDir: dir })).rejects.toMatchObject({
      status: 502,
    });
    await expect(
      timeoutPool.open({ jobId: 'j-timeout', cliPath: timeoutCli, projectDir: dir }),
    ).rejects.toMatchObject({
      status: 504,
      message: expect.stringMatching(/within 250ms/),
    });

    // Case-insensitive secret + POPOST_BASE_URL stripping + isolated POPOST_HOME
    const workDir = join(dir, 'work-1');
    await pool.open({
      jobId: 'j1',
      cliPath,
      projectDir: join(workDir, 'project'),
      workDir,
      env: {
        DUMP_ENV: '1',
        FAKE_PORT: '45701',
        maas_api_key: 'lower-maas',
        Popost_Api_Key: 'mixed-popost',
        popost_llm_key: 'lower-llm',
        POPOST_BASE_URL: 'https://personal.popost.ai/api/open/v1',
        popost_base_url: 'https://personal2.popost.ai/api/open/v1',
        POPOST_HOME: '/should/be/replaced',
      },
    });
    const dump = JSON.parse(readFileSync(envDumpFile, 'utf8')) as { keys: string[]; home: string | null };
    const upperKeys = new Set(dump.keys.map((k) => k.toUpperCase()));
    expect(upperKeys.has('MAAS_API_KEY')).toBe(false);
    expect(upperKeys.has('POPOST_API_KEY')).toBe(false);
    expect(upperKeys.has('POPOST_LLM_KEY')).toBe(false);
    expect(upperKeys.has('POPOST_BASE_URL')).toBe(false);
    expect(dump.home).toBe(join(workDir, '.popost-home'));

    // Enforce maxSessions=2 via LRU eviction of j1 when j2 then j3 open
    await pool.open({ jobId: 'j2', cliPath, projectDir: dir, env: { FAKE_PORT: '45702' } });
    // Touch j1 so j2 becomes LRU? Wait: j1 was opened first, wait a tick then open j3 to evict j1
    await new Promise((r) => setTimeout(r, 15));
    const s3 = await pool.open({ jobId: 'j3', cliPath, projectDir: dir, env: { FAKE_PORT: '45703' } });
    expect(s3.port).toBe(45703);

    // j2 should still be cached on the same port; j1 was evicted so touch('j1') is false and reopening spawns on new port
    expect(pool.touch('j1')).toBe(false);
    const s2 = await pool.open({ jobId: 'j2', cliPath, projectDir: dir, env: { FAKE_PORT: '45799' } });
    expect(s2.port).toBe(45702);
    const s1Reopened = await pool.open({ jobId: 'j1', cliPath, projectDir: dir, env: { FAKE_PORT: '45704' } });
    expect(s1Reopened.port).toBe(45704);
  });

  it('kills surviving POSIX grandchildren after leader exits on SIGTERM', async () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-pgid-'));
    dirs.push(dir);
    const grandPidFile = join(dir, 'grand.pid');
    const cliPath = join(dir, 'leader-exits.mjs');

    writeFileSync(
      cliPath,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        'const grand = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        `writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid), 'utf8');`,
        "process.on('SIGTERM', () => process.exit(0));",
        'console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45710" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const pool = new StudioProcessPool(60_000, 10_000);
    pools.push(pool);
    await pool.open({ jobId: 'job-pgid', cliPath, projectDir: dir });

    const grandPid = Number(await waitForFile(grandPidFile));
    expect(isPidAlive(grandPid)).toBe(true);

    await pool.closeJobAndWait('job-pgid', 2000);
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(grandPid)).toBe(false);
  });

  it('protects active and exporting (*.partial.mp4) sessions from TTL & LRU eviction and throws 429 when all slots are busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-studio-protect-'));
    dirs.push(dir);
    const cliPath = join(dir, 'protect-studio.mjs');
    writeFileSync(
      cliPath,
      [
        'const port = Number(process.env.FAKE_PORT || 45720);',
        'console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${port}` }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );

    const work1 = join(dir, 'job-1');
    const exports1 = join(work1, 'project/.studio/exports');
    mkdirSync(exports1, { recursive: true });
    const partial1 = join(exports1, 'render-1.mp4.partial.mp4');
    writeFileSync(partial1, 'IN_PROGRESS', 'utf8');

    const work2 = join(dir, 'job-2');
    mkdirSync(join(work2, 'project'), { recursive: true });

    // idleTtlMs=50ms, startupTimeoutMs=5s, maxSessions=2, minActiveProtectMs=500ms
    const pool = new StudioProcessPool(50, 5_000, 2, 500);
    pools.push(pool);

    expect(pool.touch('missing')).toBe(false);

    const s1 = await pool.open({
      jobId: 'j1',
      cliPath,
      projectDir: join(work1, 'project'),
      workDir: work1,
      env: { FAKE_PORT: '45721' },
    });
    const s2 = await pool.open({
      jobId: 'j2',
      cliPath,
      projectDir: join(work2, 'project'),
      workDir: work2,
      env: { FAKE_PORT: '45722' },
    });
    expect(s1.port).toBe(45721);
    expect(s2.port).toBe(45722);
    expect(pool.touch('j1')).toBe(true);
    expect(pool.touch('j2')).toBe(true);

    // Both sessions are recently active -> open('j3') MUST throw 429 without killing j1/j2
    await expect(
      pool.open({ jobId: 'j3', cliPath, projectDir: dir, env: { FAKE_PORT: '45723' } }),
    ).rejects.toMatchObject({
      status: 429,
      message: '所有 Studio 会话均处于活跃或导出状态，请先关闭其中一个再打开新会话',
    });

    // Wait past idleTtlMs (50ms) while keeping j2 heartbeated; j1 has *.partial.mp4 so BOTH survive evictIdleSessions()
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.touch('j2')).toBe(true);
    pool.evictIdleSessions();
    expect(pool.touch('j1')).toBe(true);
    expect(pool.touch('j2')).toBe(true);

    // Remove .partial.mp4 from j1 and wait past idleTtlMs while j2 keeps receiving heartbeats -> only j1 is evicted
    rmSync(partial1, { force: true });
    await new Promise((r) => setTimeout(r, 40));
    expect(pool.touch('j2')).toBe(true);
    await new Promise((r) => setTimeout(r, 35));
    expect(pool.touch('j2')).toBe(true);
    pool.evictIdleSessions();
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.touch('j1')).toBe(false);
    expect(pool.touch('j2')).toBe(true);

    // Now j1 can be reopened and j2 stays active on its original port
    const s1b = await pool.open({
      jobId: 'j1',
      cliPath,
      projectDir: join(work1, 'project'),
      workDir: work1,
      env: { FAKE_PORT: '45724' },
    });
    expect(s1b.port).toBe(45724);
    expect((await pool.open({ jobId: 'j2', cliPath, projectDir: join(work2, 'project'), workDir: work2 })).port).toBe(
      45722,
    );

    // Wait past minActiveProtectMs (500ms) while marking BOTH as exporting via *.partial.mp4 -> open('j3') still throws 429!
    const exports2 = join(work2, 'project/.studio/exports');
    mkdirSync(exports2, { recursive: true });
    writeFileSync(partial1, 'EXPORTING_1', 'utf8');
    writeFileSync(join(exports2, 'render-2.mp4.partial.mp4'), 'EXPORTING_2', 'utf8');
    await new Promise((r) => setTimeout(r, 520));
    await expect(
      pool.open({ jobId: 'j3', cliPath, projectDir: dir, env: { FAKE_PORT: '45725' } }),
    ).rejects.toMatchObject({
      status: 429,
      message: '所有 Studio 会话均处于活跃或导出状态，请先关闭其中一个再打开新会话',
    });
    expect(pool.touch('j1')).toBe(true);
    expect(pool.touch('j2')).toBe(true);

    // [R1] Stale *.partial.mp4 older than exportActiveStaleMs no longer blocks LRU/TTL eviction
    const stalePool = new StudioProcessPool(50, 5_000, 1, 0, 100);
    pools.push(stalePool);
    const staleWork = join(dir, 'work-stale');
    const staleExports = join(staleWork, 'project/.studio/exports');
    mkdirSync(staleExports, { recursive: true });
    const stalePartial = join(staleExports, 'crashed.mp4.partial.mp4');
    writeFileSync(stalePartial, 'STALE', 'utf8');
    const oldDate = new Date(Date.now() - 10_000);
    const { utimesSync } = await import('node:fs');
    utimesSync(stalePartial, oldDate, oldDate);
    await stalePool.open({
      jobId: 'stale-1',
      cliPath,
      projectDir: join(staleWork, 'project'),
      workDir: staleWork,
      env: { FAKE_PORT: '45726' },
    });
    const stale2 = await stalePool.open({
      jobId: 'stale-2',
      cliPath,
      projectDir: dir,
      env: { FAKE_PORT: '45727' },
    });
    expect(stale2.port).toBe(45727);
    expect(stalePool.touch('stale-1')).toBe(false);
  });

  it('[Batch2][P1-11] open() honors pre-spawn abort signal and beforeSpawn guard without spawning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-pool-abort-'));
    dirs.push(dir);
    const spawnMarker = join(dir, 'spawned.txt');
    const cliPath = join(dir, 'fake-cli.mjs');
    writeFileSync(
      cliPath,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(spawnMarker)}, 'yes', 'utf8');
setTimeout(() => {}, 30000);
`,
      'utf8',
    );
    const pool = new StudioProcessPool(30_000, 2_000, 1);
    pools.push(pool);

    const ac = new AbortController();
    ac.abort();
    await expect(
      pool.open({ jobId: 'aborted-job', cliPath, projectDir: dir, signal: ac.signal }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      pool.open({
        jobId: 'guarded-job',
        cliPath,
        projectDir: dir,
        beforeSpawn: () => {
          throw new Error('job deleted');
        },
      }),
    ).rejects.toThrow('job deleted');

    expect(() => readFileSync(spawnMarker, 'utf8')).toThrow();
  });

  it('[Batch2-R2][P2-5] spawnStudio post-spawn abort guard rejects 409 (no timer TDZ ReferenceError) and kills child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-pool-tdz-'));
    dirs.push(dir);
    const pidFile = join(dir, 'child.pid');
    const cliPath = join(dir, 'fake-cli.mjs');
    writeFileSync(
      cliPath,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
setTimeout(() => {}, 30000);
`,
      'utf8',
    );
    const pool = new StudioProcessPool(30_000, 5_000, 1);
    pools.push(pool);

    // Flip aborted true strictly on the post-spawn read (after open() + spawnStudio() pre-checks pass).
    let reads = 0;
    const listeners = new Set<() => void>();
    const fakeSignal = {
      get aborted() {
        reads += 1;
        return reads >= 4;
      },
      addEventListener: (_type: string, cb: () => void) => {
        listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.delete(cb);
      },
    } as unknown as AbortSignal;

    await expect(
      pool.open({ jobId: 'tdz-job', cliPath, projectDir: dir, signal: fakeSignal }),
    ).rejects.toMatchObject({ name: 'StudioPoolError', status: 409 });
    expect(reads).toBe(4);
    expect(listeners.size).toBe(0);

    await new Promise((r) => setTimeout(r, 150));
    let alive = false;
    try {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      alive = pid > 0 && isPidAlive(pid);
      if (alive) process.kill(pid, 'SIGKILL');
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  describe('win32 termination plan (mocked deps; Win32 runtime not executed on macOS)', () => {
    function makeMockProc(pid: number | undefined) {
      const signals: Array<NodeJS.Signals | number | undefined> = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const proc = {
        pid,
        exitCode: null,
        signalCode: null,
        kill: vi.fn((sig?: NodeJS.Signals | number) => {
          signals.push(sig);
          return true;
        }),
      } as unknown as ChildProcess;
      return {
        proc,
        signals,
        done,
        markExited: () => {
          (proc as { exitCode: number | null }).exitCode = 0;
          resolveDone();
        },
      };
    }

    it('selects taskkill tree on win32 and SIGTERM group on POSIX', () => {
      expect(getInitialTerminatePlan('win32')).toBe('win32-taskkill-tree');
      expect(getInitialTerminatePlan('darwin')).toBe('posix-sigterm-group');
      expect(getInitialTerminatePlan('linux')).toBe('posix-sigterm-group');
    });

    it('runs taskkill /T /F immediately without SIGTERM and waits for taskkill even if leader exits first', async () => {
      const mock = makeMockProc(4242);
      let resolveTaskkill!: (ok: boolean) => void;
      const taskkillDone = new Promise<boolean>((r) => {
        resolveTaskkill = r;
      });
      const runTaskkill = vi.fn(() => taskkillDone);

      let completed = false;
      const wait = terminateChildAndWait(mock.proc, mock.done, 1500, {
        platform: 'win32',
        runTaskkill,
      }).then(() => {
        completed = true;
      });

      await Promise.resolve();
      expect(runTaskkill).toHaveBeenCalledTimes(1);
      expect(runTaskkill).toHaveBeenCalledWith(4242, 1200);
      expect(mock.signals).toEqual([]);

      // Leader exits before taskkill finishes walking child processes
      mock.markExited();
      await new Promise((r) => setTimeout(r, 20));
      expect(completed).toBe(false);

      resolveTaskkill(true);
      await wait;
      expect(completed).toBe(true);
      expect(mock.signals).toEqual([]);
    });

    it('falls back to SIGKILL (never SIGTERM) when taskkill returns false or rejects', async () => {
      const failedMock = makeMockProc(5151);
      const waitFail = terminateChildAndWait(failedMock.proc, failedMock.done, 1000, {
        platform: 'win32',
        runTaskkill: async () => false,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(failedMock.signals).toEqual(['SIGKILL']);
      failedMock.markExited();
      await waitFail;

      const throwMock = makeMockProc(5252);
      const waitThrow = terminateChildAndWait(throwMock.proc, throwMock.done, 1000, {
        platform: 'win32',
        runTaskkill: async () => {
          throw new Error('taskkill ENOENT');
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(throwMock.signals).toEqual(['SIGKILL']);
      throwMock.markExited();
      await waitThrow;
    });

    it('escalates to SIGKILL after escalateAfter when taskkill succeeded but leader remains alive', async () => {
      const mock = makeMockProc(6161);
      const startedAt = Date.now();
      (mock.proc.kill as ReturnType<typeof vi.fn>).mockImplementation((sig?: NodeJS.Signals | number) => {
        mock.signals.push(sig);
        if (sig === 'SIGKILL') mock.markExited();
        return true;
      });
      await terminateChildAndWait(mock.proc, mock.done, 400, {
        platform: 'win32',
        runTaskkill: async () => true,
      });
      expect(mock.signals).toEqual(['SIGKILL']);
      expect(mock.signals).not.toContain('SIGTERM');
      expect(Date.now() - startedAt).toBeLessThan(380);
    });

    it('falls back to SIGKILL immediately without SIGTERM when pid is missing', async () => {
      const mock = makeMockProc(undefined);
      const runTaskkill = vi.fn(async () => true);
      const wait = terminateChildAndWait(mock.proc, mock.done, 500, {
        platform: 'win32',
        runTaskkill,
      });
      expect(runTaskkill).not.toHaveBeenCalled();
      expect(mock.signals).toEqual(['SIGKILL']);
      mock.markExited();
      await wait;
    });

    it('bounds hanging taskkill by timeoutMs and falls back to SIGKILL without hanging', async () => {
      const mock = makeMockProc(7171);
      const runTaskkill = vi.fn(() => new Promise<boolean>(() => {}));
      await terminateChildAndWait(mock.proc, mock.done, 150, {
        platform: 'win32',
        runTaskkill,
      });
      expect(runTaskkill).toHaveBeenCalledTimes(1);
      expect(mock.signals).toEqual(['SIGKILL']);
      expect(mock.signals).not.toContain('SIGTERM');
    });

    it('[Batch1][P1-3] terminateChildSync runs synchronous taskkill /T /F on win32 without SIGTERM and falls back to SIGKILL', () => {
      const okMock = makeMockProc(8181);
      const runTaskkillSync = vi.fn(() => true);
      terminateChildSync(okMock.proc, { platform: 'win32', runTaskkillSync });
      expect(runTaskkillSync).toHaveBeenCalledWith(8181, 2000);
      expect(okMock.signals).toEqual([]);

      const failMock = makeMockProc(8282);
      const failingTaskkill = vi.fn(() => false);
      terminateChildSync(failMock.proc, { platform: 'win32', runTaskkillSync: failingTaskkill });
      expect(failingTaskkill).toHaveBeenCalledWith(8282, 2000);
      expect(failMock.signals).toEqual(['SIGKILL']);
      expect(failMock.signals).not.toContain('SIGTERM');

      const throwMock = makeMockProc(8383);
      const throwingTaskkill = vi.fn(() => {
        throw new Error('taskkill ENOENT');
      });
      terminateChildSync(throwMock.proc, { platform: 'win32', runTaskkillSync: throwingTaskkill });
      expect(throwMock.signals).toEqual(['SIGKILL']);
      expect(throwMock.signals).not.toContain('SIGTERM');

      const noPidMock = makeMockProc(undefined);
      const neverCalled = vi.fn(() => true);
      terminateChildSync(noPidMock.proc, { platform: 'win32', runTaskkillSync: neverCalled });
      expect(neverCalled).not.toHaveBeenCalled();
      expect(noPidMock.signals).toEqual(['SIGKILL']);
    });

    it.skipIf(process.platform === 'win32')('[Batch1][P1-3] closeAllSync synchronously terminates real opening Studio process on POSIX', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wb-studio-sync-'));
      dirs.push(dir);
      const pidFile = join(dir, 'sync.pid');
      const cliPath = join(dir, 'slow-sync.mjs');
      writeFileSync(
        cliPath,
        [
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8',
      );
      const pool = new StudioProcessPool(60_000, 10_000);
      pools.push(pool);
      const openPromise = pool.open({ jobId: 'job-sync', cliPath, projectDir: dir }).catch((err: unknown) => err);
      const pid = Number(await waitForFile(pidFile));
      expect(isPidAlive(pid)).toBe(true);

      const signalCalls: Array<{ pid: number; sig: NodeJS.Signals }> = [];
      pool.closeAllSync({
        signalProcessGroup: (targetPid, sig) => {
          signalCalls.push({ pid: targetPid, sig });
          try {
            process.kill(-targetPid, sig);
            return true;
          } catch {
            return false;
          }
        },
      });
      expect(signalCalls).toEqual([{ pid, sig: 'SIGTERM' }]);

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && isPidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(isPidAlive(pid)).toBe(false);
      await openPromise;
    });

    it('[Batch4] detaches startup abort listener on resolve and all reject paths so late aborts never kill healthy Studio', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wb-pool-detach-'));
      dirs.push(dir);
      const pidFile = join(dir, 'healthy.pid');
      const healthyCli = join(dir, 'healthy-cli.mjs');
      writeFileSync(
        healthyCli,
        [
          "import { writeFileSync } from 'node:fs';",
          'if (process.env.TEST_PID_FILE) writeFileSync(process.env.TEST_PID_FILE, String(process.pid), "utf8");',
          'console.log(JSON.stringify({ ok: true, url: "http://127.0.0.1:45790" }));',
          'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8',
      );
      const badUrlCli = join(dir, 'bad-url.mjs');
      writeFileSync(
        badUrlCli,
        'console.log(JSON.stringify({ ok: true, url: "not-a-url" })); setInterval(() => {}, 1000);\n',
        'utf8',
      );
      const earlyExitCli = join(dir, 'early-exit.mjs');
      writeFileSync(earlyExitCli, 'process.exit(1);\n', 'utf8');
      const timeoutCli = join(dir, 'timeout.mjs');
      writeFileSync(timeoutCli, 'setInterval(() => {}, 1000);\n', 'utf8');

      const makeTrackedSignal = () => {
        const listeners = new Set<() => void>();
        const signal = {
          aborted: false,
          addEventListener: (_type: string, cb: () => void) => {
            listeners.add(cb);
          },
          removeEventListener: (_type: string, cb: () => void) => {
            listeners.delete(cb);
          },
        } as unknown as AbortSignal;
        return { listeners, signal };
      };

      const pool = new StudioProcessPool(60_000, 5_000);
      pools.push(pool);
      const timeoutPool = new StudioProcessPool(60_000, 250);
      pools.push(timeoutPool);

      // 1) Reject paths detach listener
      const badTracked = makeTrackedSignal();
      await expect(
        pool.open({ jobId: 'bad-url', cliPath: badUrlCli, projectDir: dir, signal: badTracked.signal }),
      ).rejects.toThrow(/malformed URL/i);
      expect(badTracked.listeners.size).toBe(0);

      const exitTracked = makeTrackedSignal();
      await expect(
        pool.open({ jobId: 'early-exit', cliPath: earlyExitCli, projectDir: dir, signal: exitTracked.signal }),
      ).rejects.toMatchObject({ status: 502 });
      expect(exitTracked.listeners.size).toBe(0);

      const timeoutTracked = makeTrackedSignal();
      await expect(
        timeoutPool.open({ jobId: 'timeout', cliPath: timeoutCli, projectDir: dir, signal: timeoutTracked.signal }),
      ).rejects.toMatchObject({ status: 504 });
      expect(timeoutTracked.listeners.size).toBe(0);

      // 2) Resolve path detaches listener and late abort does not kill healthy child
      const healthyTracked = makeTrackedSignal();
      await pool.open({ jobId: 'healthy-tracked', cliPath: healthyCli, projectDir: dir, signal: healthyTracked.signal });
      expect(healthyTracked.listeners.size).toBe(0);

      const ac = new AbortController();
      await pool.open({
        jobId: 'healthy-ac',
        cliPath: healthyCli,
        projectDir: dir,
        env: { TEST_PID_FILE: pidFile },
        signal: ac.signal,
      });
      const pid = Number(await waitForFile(pidFile));
      ac.abort();
      await new Promise((r) => setTimeout(r, 120));
      expect(pool.touch('healthy-ac')).toBe(true);
      expect(isPidAlive(pid)).toBe(true);
    });

    it('[Batch6c] closing a job or pool during LRU eviction never spawns an orphaned Studio process', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wb-pool-evict-race-'));
      dirs.push(dir);
      const victimPidFile = join(dir, 'victim.pid');
      const orphanMarker = join(dir, 'orphan-spawned.txt');
      const cliPath = join(dir, 'evict-race.mjs');
      writeFileSync(
        cliPath,
        [
          "import { writeFileSync } from 'node:fs';",
          'if (process.env.MARKER_FILE) writeFileSync(process.env.MARKER_FILE, String(process.pid), "utf8");',
          'if (process.env.SLOW_CLOSE) process.on("SIGTERM", () => setTimeout(() => process.exit(0), 250));',
          'console.log(JSON.stringify({ ok: true, url: `http://127.0.0.1:${process.env.FAKE_PORT || 45795}` }));',
          'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8',
      );

      // 1) closeJob('j2') while open('j2') is awaiting LRU eviction of j1
      const pool1 = new StudioProcessPool(60_000, 5_000, 1, 0);
      pools.push(pool1);
      await pool1.open({
        jobId: 'j1',
        cliPath,
        projectDir: dir,
        env: { MARKER_FILE: victimPidFile, SLOW_CLOSE: '1', FAKE_PORT: '45795' },
      });
      await waitForFile(victimPidFile);

      const beforeSpawn = vi.fn();
      const openJ2 = pool1
        .open({
          jobId: 'j2',
          cliPath,
          projectDir: dir,
          env: { MARKER_FILE: orphanMarker, FAKE_PORT: '45796' },
          beforeSpawn,
        })
        .catch((err: unknown) => err);

      await new Promise((r) => setTimeout(r, 30));
      pool1.closeJob('j2');

      const err1 = await openJ2;
      expect(err1).toMatchObject({ name: 'StudioPoolError', status: 409 });
      expect(beforeSpawn).not.toHaveBeenCalled();
      expect(existsSync(orphanMarker)).toBe(false);
      expect(pool1.touch('j2')).toBe(false);

      // 2) closeAll() while open('j3') is awaiting LRU eviction of j-victim
      const victimPidFile2 = join(dir, 'victim2.pid');
      const orphanMarker2 = join(dir, 'orphan-spawned-2.txt');
      const pool2 = new StudioProcessPool(60_000, 5_000, 1, 0);
      pools.push(pool2);
      await pool2.open({
        jobId: 'j-victim',
        cliPath,
        projectDir: dir,
        env: { MARKER_FILE: victimPidFile2, SLOW_CLOSE: '1', FAKE_PORT: '45797' },
      });
      await waitForFile(victimPidFile2);

      const beforeSpawn2 = vi.fn();
      const openJ3 = pool2
        .open({
          jobId: 'j3',
          cliPath,
          projectDir: dir,
          env: { MARKER_FILE: orphanMarker2, FAKE_PORT: '45798' },
          beforeSpawn: beforeSpawn2,
        })
        .catch((err: unknown) => err);

      await new Promise((r) => setTimeout(r, 30));
      await pool2.closeAllAndWait(2000);

      const err2 = await openJ3;
      expect(err2).toMatchObject({ name: 'StudioPoolError', status: 503 });
      expect(beforeSpawn2).not.toHaveBeenCalled();
      expect(existsSync(orphanMarker2)).toBe(false);
      expect(pool2.touch('j3')).toBe(false);
    });

    it('[Batch6c] ORPHAN_TEMP_RE and sweepOrphanTempFiles remove *.tmp.mp4 and *.tmp-<uuid>.* without touching user files', () => {
      const shouldMatch = [
        'video.tmp.mp4',
        'ref-clip-clean.raw-abcd1234.tmp.mp4',
        'bgm.wav.tmp-deadbeef.wav',
        'out.mp4.tmp-a1b2c3d4.mp4',
        'out.mp4.tmp-550e8400-e29b-41d4-a716-446655440000.mp4',
        'out.tmp-550E8400-E29B-41D4-A716-446655440000.wav',
        '.upload-abc.tmp',
        'anchor-req-123.json',
        'cloned-preview-123.txt',
        'scratch.tmp',
      ];
      for (const name of shouldMatch) {
        expect(ORPHAN_TEMP_RE.test(name), `expected match: ${name}`).toBe(true);
      }

      const shouldNotMatch = [
        'video.mp4',
        'tmp.mp4',
        'my-tmp.mp4',
        'clip.tmp-notes.mp4',
        'clip.tmp-1234.mp4',
        'clip.tmp-abcdefg.mp4',
        'clip.tmp-deadbeef',
        'clip.tmp-deadbeef.',
        'clip.tmp-deadbeef.mp4.bak',
        'report-550e8400-e29b-41d4-a716-446655440000.mp4',
      ];
      for (const name of shouldNotMatch) {
        expect(ORPHAN_TEMP_RE.test(name), `expected no match: ${name}`).toBe(false);
      }

      const dir = mkdtempSync(join(tmpdir(), 'wb-orphan-sweep-'));
      dirs.push(dir);
      const sub = join(dir, 'job-1/inputs');
      mkdirSync(sub, { recursive: true });
      const paidAnchor = 'host-anchor.png.gen-0123456789abcdef.tmp';
      expect(PAID_ANCHOR_TMP_RE.test(paidAnchor)).toBe(true);

      writeFileSync(join(sub, 'ref-clip-clean.raw-abcd1234.tmp.mp4'), 'orphan');
      writeFileSync(join(sub, 'bgm.wav.tmp-deadbeef.wav'), 'orphan');
      writeFileSync(join(sub, 'out.tmp-550e8400-e29b-41d4-a716-446655440000.mp4'), 'orphan');
      writeFileSync(join(sub, paidAnchor), 'keep-paid');
      writeFileSync(join(sub, 'user-clip.mp4'), 'keep-user');
      writeFileSync(join(sub, 'clip.tmp-notes.mp4'), 'keep-notes');

      const removed = sweepOrphanTempFiles(dir);
      expect(removed).toBe(3);
      expect(existsSync(join(sub, 'ref-clip-clean.raw-abcd1234.tmp.mp4'))).toBe(false);
      expect(existsSync(join(sub, 'bgm.wav.tmp-deadbeef.wav'))).toBe(false);
      expect(existsSync(join(sub, 'out.tmp-550e8400-e29b-41d4-a716-446655440000.mp4'))).toBe(false);
      expect(existsSync(join(sub, paidAnchor))).toBe(true);
      expect(existsSync(join(sub, 'user-clip.mp4'))).toBe(true);
      expect(existsSync(join(sub, 'clip.tmp-notes.mp4'))).toBe(true);
    });
  });
});
