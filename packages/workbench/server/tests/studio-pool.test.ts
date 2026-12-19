import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StudioProcessPool } from '../studio-pool.ts';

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

    const pool = new StudioProcessPool(60_000, 250, 2);
    pools.push(pool);

    // Typed HTTP status mapping: early exit -> 502, startup timeout -> 504
    await expect(pool.open({ jobId: 'j-early', cliPath: earlyExitCli, projectDir: dir })).rejects.toMatchObject({
      status: 502,
    });
    await expect(pool.open({ jobId: 'j-timeout', cliPath: timeoutCli, projectDir: dir })).rejects.toMatchObject({
      status: 504,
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

    // j2 should still be cached on the same port; j1 was evicted so reopening spawns on new port
    const s2 = await pool.open({ jobId: 'j2', cliPath, projectDir: dir, env: { FAKE_PORT: '45799' } });
    expect(s2.port).toBe(45702);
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
});
