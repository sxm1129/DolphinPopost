/** `popost update`: npm installs the newest package, the NEW package's `popost install` refreshes the Skill copies. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_REGISTRY } from '../src/update/check';
import { STALE_MS, ownsLock, releaseLock, takeLock, updatePaths } from '../src/update/state';
import { npmRegistry } from '../src/update/verify';
import { VERSION } from '../src/version';
import { HOME, NEWER_MAJOR, NEWER_PATCH, NODE, NPM_CLI, OLDER, PREFIX, ROOT, STATE, installed, machine, stagingOf, stepOf, working, workingExcept, type Machine } from './update-helpers';

const MODULES = `${PREFIX}/lib/node_modules`;
const INSTALL = [NODE, `${ROOT}/dist/cli.js`, 'install', '--existing'];
const REPORT = { ok: true, version: NEWER_PATCH, dryRun: false, installed: [{ agent: 'claude-code', skillDir: `${HOME}/.claude/skills/popost`, status: 'updated', previousVersion: VERSION, files: 3 }], skipped: [{ agent: 'codex', reason: 'Codex is not installed here' }], next: 'a long text about how to use popost' };

const QUIET = ['--no-fund', '--no-audit', '--loglevel=error'];
/** The programs of an update, in order, for a staging directory. */
const steps = (staging: string, spec: string, version: string) => {
  const file = `${staging}/pack/popost-${version}.tgz`;
  return {
    view: [NODE, NPM_CLI, 'view', spec, 'name', 'version', 'deprecated', 'dist', '--json', '--loglevel=error'],
    pack: [NODE, NPM_CLI, 'pack', `popost@${version}`, '--pack-destination', `${staging}/pack`, '--json', '--loglevel=error'],
    file,
    registry: [NODE, NPM_CLI, 'config', 'get', 'registry'],
    npm: [NODE, NPM_CLI, 'install', '-g', '--ignore-scripts', '--prefix', staging, file, ...QUIET],
    version: [NODE, `${staging}/lib/node_modules/popost/dist/cli.js`, '--version'],
  };
};

const expectRun = (m: Machine, spec = 'popost@latest', version = NEWER_PATCH) => {
  const staging = stagingOf(m.programs.calls.find((argv) => stepOf(argv) === 'npm-install')!);
  expect(staging).toMatch(new RegExp(`^${MODULES}/\\.popost-update-[0-9a-f]{8}$`));
  const run = steps(staging, spec, version);
  expect(m.programs.calls).toEqual([run.registry, run.view, run.pack, run.npm, run.version, INSTALL]);
};

describe('popost update --check', () => {
  it('compares the running version with the published one and changes nothing', async () => {
    const m = machine({ latest: NEWER_PATCH });
    const r = await m.cli('update', '--check');
    expect(r.code).toBe(0);
    expect(m.rt.json()).toEqual({ ok: true, current: VERSION, latest: NEWER_PATCH, updateAvailable: true, install: 'global', canUpdate: true, command: 'popost update', auto: { enabled: true } });
    expect(m.programs.calls).toEqual([]);
    expect(m.spawned).toEqual([]);
    for (const name of ['check.json', 'attempt.json', 'settings.json', 'update.lock']) expect(await m.state(name)).toBeNull();
  });
  it('says so when this is the newest, and marks a major version', async () => {
    const same = machine();
    await same.cli('update', '--check');
    expect(same.rt.json()).toMatchObject({ ok: true, current: VERSION, latest: VERSION, updateAvailable: false });
    const major = machine({ latest: NEWER_MAJOR });
    await major.cli('update', '--check');
    expect(major.rt.json()).toMatchObject({ updateAvailable: true, major: true });
  });
  it('reports the versions for a source checkout too, and that it cannot be updated', async () => {
    const m = machine({ latest: NEWER_PATCH, root: '/home/u/code/popost/skills/popost' });
    expect((await m.cli('update', '--check')).code).toBe(0);
    expect(m.rt.json()).toMatchObject({ ok: true, latest: NEWER_PATCH, install: 'source', canUpdate: false });
    expect(m.rt.json().reason).toContain('source checkout');
    expect(m.rt.json()).not.toHaveProperty('command');
  });
  it('fails clearly when the registry cannot be asked', async () => {
    const m = machine({ latest: new Error('getaddrinfo ENOTFOUND') });
    expect((await m.cli('update', '--check')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, current: VERSION });
    expect(m.rt.json().error).toContain('https://registry.npmjs.org');
  });
});

describe('popost update --dry-run', () => {
  it('shows the steps and runs none', async () => {
    const m = machine({ latest: NEWER_PATCH });
    expect((await m.cli('update', '--dry-run')).code).toBe(0);
    const out = m.rt.json() as { wouldRun: { step: string; command?: string[]; file?: string; from?: string; to?: string }[] };
    expect(out).toMatchObject({ ok: true, dryRun: true, current: VERSION, latest: NEWER_PATCH, updateAvailable: true });
    const staging = stagingOf(out.wouldRun[3]!.command!);
    const run = steps(staging, 'popost@latest', NEWER_PATCH);
    expect(out.wouldRun.map((step) => step.command ?? step.file ?? [step.from, step.to])).toEqual([run.view, run.pack, run.file, run.npm, run.version, [`${staging}/lib/node_modules/popost`, ROOT], INSTALL]);
    expect(m.programs.calls).toEqual([]);
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });
  it('uses the npm on PATH when the running Node has none beside it', async () => {
    const m = machine({ latest: NEWER_PATCH });
    await m.rt.fs.rm(NPM_CLI);
    await m.cli('update', '--dry-run');
    expect((m.rt.json().wouldRun as { command: string[] }[])[3]!.command.slice(0, 3)).toEqual(['npm', 'install', '-g']);
  });
});

describe('popost update', () => {
  it('stages the new package with npm, swaps it in, runs the new package\'s install, and reports both versions', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH, REPORT);
    const r = await m.cli('update');
    expect(r.code).toBe(0);
    expectRun(m);
    const { next: _next, skipped: _skipped, ...report } = REPORT;
    expect(m.rt.json()).toEqual({ ok: true, previous: VERSION, version: NEWER_PATCH, updated: true, checked: 'integrity+signature', install: { ...report, skipped: ['codex'] }, next: 'Restart the agent or start a new chat if it does not see the new Skill.' });
    expect(JSON.parse(r.stdout)).toEqual(m.rt.json()); // one JSON document
    expect(await installed(m)).toEqual({ version: NEWER_PATCH, cli: `cli ${NEWER_PATCH}`, entries: ['npm', 'popost'] }); // swapped in, nothing left beside it
    expect(await m.rt.fs.stat(`${ROOT}/node_modules/dep/index.js`)).not.toBeNull(); // with its dependencies
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });

  it('installs only the package popost, whatever the registry answer names', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    await m.cli('update');
    expect(m.programs.calls.flat().join(' ')).not.toContain('evil.example');
    expect(m.programs.calls.flat().filter((a) => a.startsWith('popost'))).toEqual(['popost@latest', `popost@${NEWER_PATCH}`]);
  });

  it('skips npm when this is already the newest, and still makes the Skill copies match', async () => {
    const m = machine();
    working(m, VERSION);
    expect((await m.cli('update')).code).toBe(0);
    expect(m.programs.calls).toEqual([INSTALL]);
    expect(m.rt.json()).toMatchObject({ ok: true, previous: VERSION, version: VERSION, updated: false });
  });

  it('lets npm decide when the registry cannot be asked from here (a proxy only npm knows)', async () => {
    const m = machine({ latest: new Error('offline') });
    working(m, NEWER_PATCH);
    expect((await m.cli('update')).code).toBe(0);
    expectRun(m);
    expect((await installed(m)).version).toBe(NEWER_PATCH);
  });

  it('never replaces the installed package by an older or equal one', async () => {
    for (const version of [OLDER, VERSION]) {
      const m = machine({ latest: new Error('offline') });
      working(m, version);
      expect((await m.cli('update')).code).toBe(0);
      expect(m.rt.json()).toMatchObject({ ok: true, version: VERSION, updated: false });
      expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
      expect(m.programs.calls.map(stepOf)).toEqual(['registry', 'view', 'skill-install']); // nothing was downloaded
    }
  });

  it('leaves the installation untouched when npm fails, and reports it with the manual commands', async () => {
    const m = machine({ latest: NEWER_PATCH });
    workingExcept(m, NEWER_PATCH, 'npm-install', async (argv) => {
      await m.rt.fs.writeFile(`${stagingOf(argv)}/lib/node_modules/popost/package.json`, '{"name":"popost","version":"9'); // half an install
      return { code: 243, stderr: 'npm ERR! code EACCES\nnpm ERR! syscall mkdir\n' };
    });
    expect((await m.cli('update')).code).toBe(1);
    expect(m.programs.calls.map(stepOf)).toEqual(['registry', 'view', 'pack', 'npm-install']); // nothing after it
    const out = m.rt.json();
    expect(out).toMatchObject({ ok: false, current: VERSION, manual: 'npm install -g popost@latest && popost install --existing' });
    expect(out.error).toContain('cannot be written by this user');
    expect(out.error).toContain('EACCES');
    expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
    expect(await m.rt.fs.stat(`${STATE}/update.lock`)).toBeNull();
  });

  it('leaves the installation untouched when the new command line does not start with this Node', async () => {
    const m = machine({ latest: NEWER_PATCH });
    workingExcept(m, NEWER_PATCH, 'version', () => ({ code: 1, stderr: 'SyntaxError: Unexpected token' }));
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain(`popost ${NEWER_PATCH} does not start with this Node: SyntaxError`);
    expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
  });

  it('leaves the installation untouched when what npm installed is not popost', async () => {
    const m = machine({ latest: NEWER_PATCH });
    workingExcept(m, NEWER_PATCH, 'npm-install', async (argv) => {
      await m.rt.fs.writeFile(`${stagingOf(argv)}/lib/node_modules/popost/package.json`, JSON.stringify({ name: 'not-popost', version: '9.9.9' }));
      return { code: 0 };
    });
    expect((await m.cli('update')).code).toBe(1);
    expect((await installed(m)).version).toBe(VERSION);
  });

  describe('checks the package against the registry before the swap', () => {
    const refused = async (m: Machine, text: string, ran: string[]) => {
      expect((await m.cli('update')).code).toBe(1);
      expect(m.rt.json()).toMatchObject({ ok: false, current: VERSION });
      expect(m.rt.json().error).toContain(text);
      expect(m.programs.calls.map(stepOf)).toEqual(ran);
      expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] }); // untouched, staging removed
    };

    it('refuses a downloaded file whose hash is not the registry\'s integrity, before npm installs anything', async () => {
      const m = machine({ latest: NEWER_PATCH });
      working(m, NEWER_PATCH);
      m.registry.tampered = true;
      await refused(m, `the downloaded popost ${NEWER_PATCH} does not match the registry's integrity`, ['registry', 'view', 'pack']);
    });

    it('says so when npm itself finds the download does not match (EINTEGRITY)', async () => {
      const m = machine({ latest: NEWER_PATCH });
      workingExcept(m, NEWER_PATCH, 'pack', () => ({ code: 1, stderr: `npm ERR! code EINTEGRITY\nnpm ERR! sha512-${'A'.repeat(86)}== integrity checksum failed when using sha512: wanted sha512-${'A'.repeat(86)}== but got sha512-${'B'.repeat(86)}==. (6973662 bytes)\n\nnpm ERR! A complete log of this run can be found in:\nnpm ERR!     ${HOME}/.npm/_logs/2026-12-02T14_51_53_823Z-debug-0.log\n` }));
      await refused(m, 'npm refused the download: it does not match the registry\'s integrity (EINTEGRITY)', ['registry', 'view', 'pack']);
      expect(m.rt.json().error).not.toContain('_logs');
    });

    it('refuses when the registry names no integrity', async () => {
      const m = machine({ latest: NEWER_PATCH });
      working(m, NEWER_PATCH);
      m.registry.integrity = false;
      await refused(m, 'names no sha512 integrity', ['registry', 'view']);
    });

    it.each([
      ['has no registry signature', 'missing', 'gives no registry signature'],
      ['has a signature that is not valid for the registry\'s keys', 'wrong', 'is not valid for the keys'],
    ] as const)('refuses a version that %s', async (_name, signature, text) => {
      const m = machine({ latest: NEWER_PATCH });
      working(m, NEWER_PATCH);
      m.registry.signature = signature;
      await refused(m, text, ['registry', 'view', 'pack']);
    });

    it('refuses with the official registry when its key list is missing; uses npm\'s published keys when it cannot be reached', async () => {
      const none = machine({ latest: NEWER_PATCH });
      working(none, NEWER_PATCH);
      none.registry.keys = 'none';
      await refused(none, 'signing keys of https://registry.npmjs.org could not be read', ['registry', 'view', 'pack']);
      const offline = machine({ latest: NEWER_PATCH });
      working(offline, NEWER_PATCH);
      offline.registry.keys = 'unreachable'; // the test key is not one of npm's: the signature does not hold
      await refused(offline, 'is not valid for the keys', ['registry', 'view', 'pack']);
    });

    it('checks the integrity only for a registry of the user\'s own that has no key list, and the signature when it has one', async () => {
      const mirror = machine({ latest: NEWER_PATCH, env: { npm_config_registry: 'https://mirror.example/npm' } });
      working(mirror, NEWER_PATCH);
      Object.assign(mirror.registry, { url: 'https://mirror.example/npm/', keys: 'none', signature: 'missing' });
      expect((await mirror.cli('update')).code).toBe(0);
      expect(mirror.rt.json()).toMatchObject({ ok: true, version: NEWER_PATCH, checked: 'integrity' });
      expect(mirror.requests).toContain('https://mirror.example/npm/-/npm/v1/keys');
      const tampered = machine({ latest: NEWER_PATCH });
      working(tampered, NEWER_PATCH);
      Object.assign(tampered.registry, { url: 'https://mirror.example/npm/', keys: 'none', tampered: true });
      await refused(tampered, 'does not match the registry\'s integrity', ['registry', 'view', 'pack']);
      const signing = machine({ latest: NEWER_PATCH });
      working(signing, NEWER_PATCH);
      Object.assign(signing.registry, { url: 'https://company.example/', signature: 'missing' });
      await refused(signing, 'https://company.example gives no registry signature', ['registry', 'view', 'pack']);
      const unreachable = machine({ latest: NEWER_PATCH });
      working(unreachable, NEWER_PATCH);
      Object.assign(unreachable.registry, { url: 'https://mirror.example/', keys: 'unreachable', signature: 'missing' });
      await refused(unreachable, 'signing keys of https://mirror.example could not be read', ['registry', 'view', 'pack']);
      const plainHttp = machine({ latest: NEWER_PATCH });
      working(plainHttp, NEWER_PATCH);
      Object.assign(plainHttp.registry, { url: 'http://mirror.example/npm/', keys: 'none', signature: 'missing' });
      expect((await plainHttp.cli('update')).code).toBe(1);
      expect(plainHttp.rt.json()).toMatchObject({ ok: false });
      expect(plainHttp.rt.json().error).toContain('http://mirror.example/npm');
      expect(plainHttp.rt.json().error).toContain('must use https');
      expect(plainHttp.programs.calls.map(stepOf)).toEqual(['registry']);
      expect(await installed(plainHttp)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
      const quotedHttp = machine({ latest: NEWER_PATCH });
      working(quotedHttp, NEWER_PATCH);
      Object.assign(quotedHttp.registry, { url: '"http://mirror.example/npm/"', keys: 'none', signature: 'missing' });
      expect((await quotedHttp.cli('update')).code).toBe(1);
      expect(quotedHttp.rt.json()).toMatchObject({ ok: false });
      expect(quotedHttp.rt.json().error).toContain('http://mirror.example/npm');
      expect(quotedHttp.rt.json().error).toContain('must use https');
      expect(quotedHttp.programs.calls.map(stepOf)).toEqual(['registry']);
      expect(await installed(quotedHttp)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
      const envHttp = machine({ latest: NEWER_PATCH, env: { npm_config_registry: 'http://mirror.example/npm/' } });
      working(envHttp, NEWER_PATCH);
      envHttp.programs.run = async () => ({ code: 1, stdout: new Uint8Array(), stderr: '' });
      expect((await envHttp.cli('update')).code).toBe(1);
      expect(envHttp.rt.json()).toMatchObject({ ok: false, current: VERSION, manual: 'npm install -g popost@latest && popost install --existing' });
      expect(envHttp.rt.json().error).toContain('http://mirror.example/npm');
      expect(envHttp.rt.json().error).toContain('must use https');
      expect(envHttp.requests).toEqual([]);
      expect(envHttp.programs.calls).toEqual([]);
      expect(await installed(envHttp)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });

      // Invalid explicit registry returns structured current/manual with redacted error across check, dry-run, update, and background.
      const envCheck = machine({ latest: NEWER_PATCH, env: { npm_config_registry: 'http://user:s3cr3t@mirror.example/npm/' } });
      for (const args of [['update', '--check'], ['update', '--dry-run'], ['update']] as const) {
        expect((await envCheck.cli(...args)).code).toBe(1);
        expect(envCheck.rt.json()).toMatchObject({ ok: false, current: VERSION, manual: 'npm install -g popost@latest && popost install --existing' });
        expect(envCheck.rt.json().error).toContain('http://mirror.example/npm');
        expect(envCheck.rt.json().error).toContain('must use https');
        expect(envCheck.rt.json().error).not.toContain('s3cr3t');
        expect(envCheck.requests).toEqual([]);
        expect(envCheck.programs.calls).toEqual([]);
      }

      const badHome = machine({ latest: NEWER_PATCH });
      working(badHome, NEWER_PATCH);
      badHome.registry.url = `file://${HOME}/private-repo`;
      expect((await badHome.cli('update')).code).toBe(1);
      expect(badHome.rt.json()).toMatchObject({ ok: false, current: VERSION, manual: 'npm install -g popost@latest && popost install --existing' });
      expect(badHome.rt.json().error).toContain('~/private-repo');
      expect(badHome.rt.json().error).not.toContain(HOME);
      expect(await badHome.state('update.lock')).toBeNull();
      expect(await installed(badHome)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });

      const bgBadNpm = machine({ latest: NEWER_PATCH });
      working(bgBadNpm, NEWER_PATCH);
      bgBadNpm.registry.url = 'http://user:s3cr3t@mirror.example/npm/';
      await bgBadNpm.putState('attempt.json', { version: NEWER_PATCH, from: VERSION, startedAt: new Date(bgBadNpm.clock.now).toISOString(), status: 'started' });
      expect((await bgBadNpm.cli('update', '--background', '--to', NEWER_PATCH)).code).toBe(1);
      const attempt = await bgBadNpm.state<{ status: string; finishedAt?: string; reason?: string; reported?: boolean }>('attempt.json');
      expect(attempt).toMatchObject({ status: 'failed', reported: false });
      expect(typeof attempt?.finishedAt).toBe('string');
      expect(attempt?.reason).toContain('http://mirror.example/npm');
      expect(attempt?.reason).toContain('must use https');
      expect(attempt?.reason).not.toContain('s3cr3t');
      expect(await bgBadNpm.state('update.lock')).toBeNull();
      expect(await installed(bgBadNpm)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });

      const bgBadEnv = machine({ latest: NEWER_PATCH, env: { npm_config_registry: 'http://user:s3cr3t@mirror.example/npm/' } });
      bgBadEnv.programs.run = async () => ({ code: 1, stdout: new Uint8Array(), stderr: '' });
      await bgBadEnv.putState('attempt.json', { version: NEWER_PATCH, from: VERSION, startedAt: new Date(bgBadEnv.clock.now).toISOString(), status: 'started' });
      expect((await bgBadEnv.cli('update', '--background', '--to', NEWER_PATCH)).code).toBe(1);
      const envAttempt = await bgBadEnv.state<{ status: string; finishedAt?: string; reason?: string; reported?: boolean }>('attempt.json');
      expect(envAttempt).toMatchObject({ status: 'failed', reported: false });
      expect(typeof envAttempt?.finishedAt).toBe('string');
      expect(envAttempt?.reason).toContain('http://mirror.example/npm');
      expect(envAttempt?.reason).not.toContain('s3cr3t');
      expect(await bgBadEnv.state('update.lock')).toBeNull();

      // 501 key-list endpoint yields 'none' (integrity allowed), while malformed 200 JSON ({}) fails closed.
      const r501 = machine({ latest: NEWER_PATCH });
      working(r501, NEWER_PATCH);
      Object.assign(r501.registry, { url: 'https://mirror.example/', signature: 'missing' });
      const origFetch501 = r501.rt.fetch;
      (r501.rt as { fetch: typeof fetch }).fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/-/npm/v1/keys') ? new Response('not implemented', { status: 501 }) : origFetch501(input, init);
      expect((await r501.cli('update')).code).toBe(0);
      expect(r501.rt.json()).toMatchObject({ ok: true, version: NEWER_PATCH, checked: 'integrity' });

      const badKeysJson = machine({ latest: NEWER_PATCH });
      working(badKeysJson, NEWER_PATCH);
      Object.assign(badKeysJson.registry, { url: 'https://mirror.example/', signature: 'missing' });
      const origFetchBad = badKeysJson.rt.fetch;
      (badKeysJson.rt as { fetch: typeof fetch }).fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/-/npm/v1/keys')
          ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
          : origFetchBad(input, init);
      await refused(badKeysJson, 'signing keys of https://mirror.example could not be read', ['registry', 'view', 'pack']);
    });

    it('ends an npm that does not finish, and says so', async () => {
      const m = machine({ latest: NEWER_PATCH });
      workingExcept(m, NEWER_PATCH, 'pack', () => {
        throw Object.assign(new Error('npm did not end within 600 s and was stopped'), { code: 'ETIMEDOUT' });
      });
      await refused(m, 'npm did not finish within 10 minutes and was stopped', ['registry', 'view', 'pack']);
      expect(m.programs.options.find((o) => o.step === 'pack')).toMatchObject({ timeoutMs: 600_000 });
    });
  });

  it('puts the old package back when the swap fails half way', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    const rename = m.rt.fs.rename.bind(m.rt.fs);
    m.rt.fs.rename = async (from, to) => {
      if (to === ROOT && from.includes('.popost-update-')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return rename(from, to);
    };
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('could not be replaced: EPERM: operation not permitted; it is unchanged');
    expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
  });

  it('clears what an interrupted update left behind', async () => {
    const m = machine({ latest: NEWER_PATCH });
    await m.rt.fs.writeFile(`${MODULES}/.popost-update-deadbeef/lib/x`, 'x');
    await m.rt.fs.writeFile(`${MODULES}/.popost-old-deadbeef/package.json`, '{}');
    working(m, NEWER_PATCH);
    await m.cli('update');
    expect((await installed(m)).entries).toEqual(['npm', 'popost']);
  });

  it('says that npm is missing', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.programs.run = () => {
      throw Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' });
    };
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('npm was not found');
    expect(m.rt.json().manual).toBe('npm install -g popost@latest && popost install --existing');
  });

  it('says what to run when the command line was updated and the Skill copies were not', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH, { ok: false, error: 'the Skill could not be installed', failed: [{ agent: 'claude-code', error: 'EACCES' }] }, 1);
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, previous: VERSION, version: NEWER_PATCH, updated: true, manual: 'popost install --existing' });
    expect(m.rt.json().error).toContain(`popost ${NEWER_PATCH} is installed`);
    expect(m.rt.json().error).toContain('run: popost install --existing');
    expect((await installed(m)).version).toBe(NEWER_PATCH);
  });

  it('refuses while another popost process of this installation is running, and --force overrides', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    m.alive.add(555);
    await m.putState('running/555.json', { pid: 555, root: ROOT, command: 'serve', at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, current: VERSION, running: [{ pid: 555, command: 'serve' }] });
    expect(m.rt.json().error).toContain('another popost process of this installation is running (popost serve, process 555)');
    expect(m.rt.json().error).toContain('--force');
    expect(m.programs.calls).toEqual([]); // nothing downloaded
    expect(await m.state('update.lock')).toBeNull();
    expect((await installed(m)).version).toBe(VERSION);
    expect((await m.cli('update', '--force')).code).toBe(0);
    expect((await installed(m)).version).toBe(NEWER_PATCH);
  });

  it('is not held back by a process of another installation, or by one that is gone', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    m.alive.add(555);
    await m.putState('running/555.json', { pid: 555, root: '/opt/other/lib/node_modules/popost', command: 'serve', at: new Date(m.clock.now).toISOString() });
    await m.putState('running/556.json', { pid: 556, root: ROOT, command: 'present', at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(0);
  });

  it('leaves the installation alone when an editor started while npm was downloading', async () => {
    const late = machine({ latest: NEWER_PATCH });
    working(late, NEWER_PATCH);
    const inner = late.programs.run;
    late.programs.run = async (argv) => {
      if (stepOf(argv) === 'npm-install') {
        late.alive.add(555);
        await late.putState('running/555.json', { pid: 555, root: ROOT, command: 'present', at: new Date(late.clock.now).toISOString() });
      }
      return inner(argv);
    };
    expect((await late.cli('update')).code).toBe(1);
    expect(late.rt.json().error).toContain('popost present, process 555');
    expect(await installed(late)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
  });

  it('does not run beside another update', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.alive.add(777);
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('another popost update is running (process 777)');
    expect(m.programs.calls).toEqual([]);
    expect(await m.state('update.lock')).toMatchObject({ pid: 777 });
  });

  it('replaces the lock of a process that is gone', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() });
    expect((await m.cli('update')).code).toBe(0);
  });

  it('stands down when another update took the leftover lock first', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() }); // process 777 is gone
    // Between judging the lock a leftover and moving it away, process 888 replaced it with its own.
    const rename = m.rt.fs.rename.bind(m.rt.fs);
    m.rt.fs.rename = async (from, to) => {
      if (from === `${STATE}/update.lock`) {
        m.alive.add(888);
        await m.putState('update.lock', { pid: 888, at: new Date(m.clock.now).toISOString() });
      }
      return rename(from, to);
    };
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('another popost update is running (process 888)');
    expect(await m.state('update.lock')).toMatchObject({ pid: 888 }); // put back as it was
    expect(m.programs.calls).toEqual([]);
    expect((await m.rt.fs.readdir(STATE)).filter((name) => name.includes('stale'))).toEqual([]);
  });

  it('does not swap when the lock no longer names this process', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    const inner = m.programs.run;
    m.programs.run = async (argv) => {
      if (stepOf(argv) === 'npm-install') await m.putState('update.lock', { pid: 888, at: new Date(m.clock.now).toISOString() });
      return inner(argv);
    };
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json().error).toContain('another popost update took over');
    expect(await installed(m)).toEqual({ version: VERSION, cli: 'cli', entries: ['npm', 'popost'] });
    expect(await m.state('update.lock')).toMatchObject({ pid: 888 }); // not this process's to remove
  });

  it('allows at most one winner when concurrent updaters reclaim a stale lock, and the loser cannot release it', async () => {
    for (const scenario of ['dead', 'expired-live'] as const) {
      const m = machine({ latest: NEWER_PATCH });
      const paths = updatePaths(m.rt)!;
      const staleAt = scenario === 'expired-live' ? m.clock.now - STALE_MS - 1_000 : m.clock.now;
      if (scenario === 'expired-live') m.alive.add(777);
      await m.putState('update.lock', { pid: 777, at: new Date(staleAt).toISOString() });
      m.alive.add(101);
      m.alive.add(102);

      // Pause inside rename once so both contenders overlap right as reclamation starts.
      const baseRename = m.rt.fs.rename.bind(m.rt.fs);
      let paused = false;
      m.rt.fs.rename = async (from, to) => {
        if (!paused && from === paths.lock) {
          paused = true;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return baseRename(from, to);
      };

      const makePeer = (pid: number) => ({ ...m.rt, install: { ...m.rt.install!, pid } });
      const rtB = makePeer(101);
      const rtC = makePeer(102);
      const [gotB, gotC] = await Promise.all([takeLock(rtB, paths), takeLock(rtC, paths)]);
      expect(Number(gotB) + Number(gotC)).toBe(1);

      const winner = gotB ? rtB : rtC;
      const loser = gotB ? rtC : rtB;
      expect(await ownsLock(winner, paths)).toBe(true);
      expect(await ownsLock(loser, paths)).toBe(false);
      await releaseLock(loser, paths);
      expect(await ownsLock(winner, paths)).toBe(true);
      expect(await m.state('update.lock')).toMatchObject({ pid: winner.install!.pid });

      await releaseLock(winner, paths);
      expect(await m.state('update.lock')).toBeNull();
      expect((await m.rt.fs.readdir(STATE)).filter((name) => name.includes('stale') || name.includes('reclaim'))).toEqual([]);
    }
  });

  it('never leaves an abandoned token when a stale lock disappears mid-reclaim, and does not restore dead replacements', async () => {
    const m = machine({ latest: NEWER_PATCH });
    const paths = updatePaths(m.rt)!;
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() }); // dead pid 777
    m.alive.add(101);
    m.alive.add(102);

    // Drop the stale lock right before A's rename while B tries to take the lock concurrently.
    const baseRename = m.rt.fs.rename.bind(m.rt.fs);
    let dropped = false;
    let triggerB: (() => void) | undefined;
    const bStarted = new Promise<void>((resolve) => {
      triggerB = resolve;
    });
    m.rt.fs.rename = async (from, to) => {
      if (!dropped && from === paths.lock) {
        dropped = true;
        await m.rt.fs.rm(paths.lock).catch(() => undefined);
        triggerB?.();
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return baseRename(from, to);
    };
    const makePeer = (pid: number) => ({ ...m.rt, install: { ...m.rt.install!, pid } });
    const rtA = makePeer(101);
    const rtB = makePeer(102);
    const pA = takeLock(rtA, paths);
    const pB = bStarted.then(() => takeLock(rtB, paths));
    const [gotA, gotB] = await Promise.all([pA, pB]);
    expect(Number(gotA) + Number(gotB)).toBe(1);
    const winner = gotA ? rtA : rtB;
    expect(await ownsLock(winner, paths)).toBe(true);
    await releaseLock(winner, paths);
    expect(await m.state('update.lock')).toBeNull();

    // Dead replacement injected right before rename must not be restored.
    await m.putState('update.lock', { pid: 777, at: new Date(m.clock.now).toISOString() });
    let replacedDead = false;
    m.rt.fs.rename = async (from, to) => {
      if (!replacedDead && from === paths.lock) {
        replacedDead = true;
        await m.putState('update.lock', { pid: 778, at: new Date(m.clock.now).toISOString() }); // dead pid 778
      }
      return baseRename(from, to);
    };
    expect(await takeLock(rtA, paths)).toBe(true);
    expect(await ownsLock(rtA, paths)).toBe(true);
    await releaseLock(rtA, paths);
    expect(await m.state('update.lock')).toBeNull();
  });

  it('ignores release when the lock owner token was replaced, even with the same pid', async () => {
    const m = machine({ latest: NEWER_PATCH });
    const paths = updatePaths(m.rt)!;
    m.alive.add(m.rt.install!.pid);
    expect(await takeLock(m.rt, paths)).toBe(true);
    const original = await m.state<{ pid: number; token?: string }>('update.lock');
    expect(typeof original?.token).toBe('string');

    // Replaced with the same PID and a different token.
    await m.putState('update.lock', { pid: m.rt.install!.pid, at: new Date(m.clock.now).toISOString(), token: 'other-owner-token' });
    expect(await ownsLock(m.rt, paths)).toBe(false);
    await releaseLock(m.rt, paths);
    expect(await m.state('update.lock')).toMatchObject({ pid: m.rt.install!.pid, token: 'other-owner-token' });

    // Tokenless lock with the same PID is also not owned or removed by this runtime.
    await m.putState('update.lock', { pid: m.rt.install!.pid, at: new Date(m.clock.now).toISOString() });
    expect(await ownsLock(m.rt, paths)).toBe(false);
    await releaseLock(m.rt, paths);
    expect(await m.state('update.lock')).toMatchObject({ pid: m.rt.install!.pid });
  });

  it('fails closed in npmRegistry on invalid or plaintext remote registries and defaults only when unset', async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    for (const bad of ['http://mirror.example/npm/', 'file:///etc/passwd', 'ftp://mirror.example/', 'not-a-url', 'https://169.254.169.254/', 'null']) {
      const m = machine();
      m.programs.run = async () => ({ code: 0, stdout: encode(`${bad}\n`), stderr: '' });
      await expect(npmRegistry(m.rt, ['npm'], HOME)).rejects.toThrow(new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/$/, '')));
      expect(m.requests).toEqual([]);
    }

    // Fallback path when npm config get registry fails: explicit invalid env or ~/.npmrc still fails closed.
    const badEnv = machine({ env: { npm_config_registry: 'file:///etc/passwd' } });
    badEnv.programs.run = async () => ({ code: 1, stdout: new Uint8Array(), stderr: '' });
    await expect(npmRegistry(badEnv.rt, ['npm'], HOME)).rejects.toThrow(/npm_config_registry.*file:\/\/\/etc\/passwd/);
    expect(badEnv.requests).toEqual([]);

    const badNpmrc = machine({ files: { [`${HOME}/.npmrc`]: 'registry=http://insecure.example/npm/\n' } });
    badNpmrc.programs.run = async () => ({ code: 1, stdout: new Uint8Array(), stderr: '' });
    await expect(npmRegistry(badNpmrc.rt, ['npm'], HOME)).rejects.toThrow(/\.npmrc registry.*http:\/\/insecure\.example\/npm/);
    expect(badNpmrc.requests).toEqual([]);

    // Loopback http stays allowed.
    const loopback = machine();
    loopback.programs.run = async () => ({ code: 0, stdout: encode('http://127.0.0.1:4873/\n'), stderr: '' });
    expect(await npmRegistry(loopback.rt, ['npm'], HOME)).toBe('http://127.0.0.1:4873');

    // Empty/unset registry defaults to DEFAULT_REGISTRY.
    for (const stdout of ['', 'undefined\n']) {
      const unset = machine();
      unset.programs.run = async () => ({ code: 0, stdout: encode(stdout), stderr: '' });
      expect(await npmRegistry(unset.rt, ['npm'], HOME)).toBe(DEFAULT_REGISTRY);
    }
    const npmFailed = machine();
    npmFailed.programs.run = async () => ({ code: 1, stdout: new Uint8Array(), stderr: '' });
    expect(await npmRegistry(npmFailed.rt, ['npm'], HOME)).toBe(DEFAULT_REGISTRY);
  });

  it('shows the end of what npm printed: short, without tokens and without the home directory', async () => {
    const m = machine({ latest: NEWER_PATCH, env: { POPOST_API_KEY: 'pk_live_secret_value_1234' } });
    const noise = 'npm http fetch GET 200 https://registry.npmjs.org/some-package 12ms (cache hit)\n'.repeat(40);
    workingExcept(m, NEWER_PATCH, 'npm-install', () => ({
      code: 1,
      stderr: `${noise}npm ERR! code E401\nnpm ERR! Unable to authenticate, need: Bearer abcdefghijklmnop\nnpm ERR! //registry.npmjs.org/:_authToken=npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\nnpm ERR! https://user:hunter2@mirror.example/popost key pk_live_secret_value_1234\nnpm ERR! A complete log of this run can be found in: ${HOME}/.npm/_logs/2026-12-02-debug-0.log\n`,
    }));
    expect((await m.cli('update')).code).toBe(1);
    const error = m.rt.json().error as string;
    expect(error).toContain('npm ended with code 1: …');
    expect(error).toContain('https://[REDACTED]@mirror.example/popost'); // the end of what npm said, not the name of its log file
    expect(error).not.toContain('_logs');
    for (const secret of ['npm_AbCd', 'abcdefghijklmnop', 'hunter2', 'pk_live_secret_value_1234', HOME]) expect(error).not.toContain(secret);
    expect(error.length).toBeLessThan(400);
  });

  it.each([
    ['a source checkout', { root: '/home/u/code/popost/skills/popost' }, 'source', 'source checkout'],
    ['a supplied build', { files: { [`${ROOT}/dist/distribution.json`]: '{"origin":"https://example.test"}' } }, 'pinned', 'supplied build'],
    ['a copy inside a project', { root: '/home/u/project/node_modules/popost' }, 'local', 'inside a project'],
    ['a host', { host: true }, 'host', 'inside a host'],
  ])('refuses for %s, with the reason, also as a dry run', async (_name, options, kind, text) => {
    for (const flags of [[], ['--dry-run']]) {
      const m = machine({ ...options, latest: NEWER_PATCH });
      expect((await m.cli('update', ...flags)).code).toBe(1);
      expect(m.rt.json()).toMatchObject({ ok: false, install: kind, current: VERSION });
      expect(m.rt.json().error).toContain(text);
      expect(m.programs.calls).toEqual([]);
    }
  });

  it('refuses for a global copy whose version was never published (a tarball installed by hand)', async () => {
    const m = machine({ latest: NEWER_PATCH });
    m.registry.published.clear();
    expect((await m.cli('update')).code).toBe(1);
    expect(m.rt.json()).toMatchObject({ ok: false, install: 'pinned' });
    expect(m.rt.json().error).toContain('not a version on the npm registry');
    expect(m.programs.calls).toEqual([]);
  });

  it('does not check or announce anything about itself', async () => {
    const m = machine({ latest: NEWER_PATCH });
    working(m, NEWER_PATCH);
    const r = await m.cli('update');
    expect(r.stderr).toBe('');
    expect(m.rt.json()).not.toHaveProperty('update');
    expect(await m.state('check.json')).toBeNull();
  });
});
