import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeWinWrapperArgs,
  clearDetectToolsCache,
  ConfigStore,
  ConfigValidationError,
  detectChrome,
  detectTools,
  ensureSpaceSafeCommand,
  formatWindowsCmdWrapper,
  LAMA_MODEL_SHA256,
  LAMA_MODEL_SIZE,
  maskSecret,
  normalizeHttpUrl,
  prepareSecureWin32WrapperDir,
  shouldVerifyWin32WrapperAcl,
  verifyLamaModel,
} from '../config.ts';

const dirs: string[] = [];
afterEach(() => {
  clearDetectToolsCache();
  while (dirs.length) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('ConfigStore', () => {
  it('reads env defaults, persists updates without leaking raw apiKey in public view', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-'));
    dirs.push(dir);

    const store = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://maas.example/',
        MAAS_API_KEY: 'sk-secret-token-987654',
        MAAS_VIDEO_MODEL: 'demo-video',
      },
    });

    const pub1 = store.getPublic();
    expect(pub1.baseUrl).toBe('https://maas.example');
    expect(pub1.hasApiKey).toBe(true);
    expect(pub1.maskedApiKey).toBe(maskSecret('sk-secret-token-987654'));
    expect(pub1.maskedApiKey).not.toContain('987654');

    const pub2 = store.update({
      baseUrl: 'https://maas2.example',
      apiKey: 'sk-new-secret-abcdef',
      defaults: { videoResolution: '720P' },
    });
    expect(pub2.baseUrl).toBe('https://maas2.example');
    expect(pub2.defaults.videoResolution).toBe('720P');
    expect(pub2.maskedApiKey).not.toContain('sk-new-secret-abcdef');
    expect(store.getResolved().apiKey).toBe('sk-new-secret-abcdef');
  });

  it('supports clearApiKey, clears key when baseUrl origin changes without new key, and preserves key on same-origin path change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-origin-'));
    dirs.push(dir);

    const store = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://gateway-a.example',
        MAAS_API_KEY: 'sk-env-secret-111111',
      },
    });

    // Same-origin path change preserves key
    const sameOrigin = store.update({ baseUrl: 'https://gateway-a.example/proxy' });
    expect(sameOrigin.hasApiKey).toBe(true);
    expect(sameOrigin.apiKeyCleared).toBeUndefined();
    expect(store.getResolved().apiKey).toBe('sk-env-secret-111111');

    // Different-origin change without new apiKey clears key (even if env had MAAS_API_KEY!)
    const diffOrigin = store.update({ baseUrl: 'https://gateway-b.example' });
    expect(diffOrigin.baseUrl).toBe('https://gateway-b.example');
    expect(diffOrigin.hasApiKey).toBe(false);
    expect(diffOrigin.maskedApiKey).toBe('');
    expect(diffOrigin.apiKeyCleared).toBe(true);
    expect(store.getResolved().apiKey).toBe('');

    // Set a new key, then explicitly clear via clearApiKey: true
    store.update({ apiKey: 'sk-gateway-b-secret-999999' });
    expect(store.getPublic().hasApiKey).toBe(true);

    const cleared = store.update({ clearApiKey: true });
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.maskedApiKey).toBe('');
    expect(cleared.apiKeyCleared).toBe(true);
    expect(store.getResolved().apiKey).toBe('');
  });

  it('validates update payload strictly with ConfigValidationError (400) and tolerates malformed config.json on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-val-'));
    dirs.push(dir);

    const store = new ConfigStore({ workbenchHome: dir, env: { HOME: dir } });

    expect(() => store.update({ baseUrl: 'not-a-url' })).toThrow(ConfigValidationError);
    expect(() => store.update({ baseUrl: 'ftp://maas.example' })).toThrow(ConfigValidationError);
    expect(() => store.update({ baseUrl: 123 as unknown as string })).toThrow(ConfigValidationError);
    expect(() => store.update({ clearApiKey: 'yes' as unknown as boolean })).toThrow(ConfigValidationError);
    expect(() => store.update({ defaults: 'bad' as unknown as Record<string, string> })).toThrow(ConfigValidationError);
    expect(() => store.update({ defaults: { llm: 42 as unknown as string } })).toThrow(ConfigValidationError);
    expect(() =>
      store.update({ defaults: { videoResolution: '4K' as unknown as '1080P' } }),
    ).toThrow(ConfigValidationError);

    // Hand-edited corrupted config.json must never brick getResolved() or getPublic()
    writeFileSync(
      store.configPath,
      JSON.stringify({
        baseUrl: 12345,
        apiKey: { nested: true },
        defaults: { llm: 999, image: ['bad'], video: '  demo-vid  ', videoResolution: 720, tts: null },
      }),
      'utf8',
    );
    const resolved = store.getResolved();
    expect(resolved.baseUrl).toBe('');
    expect(resolved.apiKey).toBe('');
    expect(resolved.defaults).toEqual({
      llm: '',
      image: '',
      video: 'demo-vid',
      videoResolution: '480P',
      tts: '',
    });
    expect(store.getPublic().hasApiKey).toBe(false);
  });

  it('creates deterministic space-free POSIX wrappers with UID isolation, 0o700 perms, and symlink rejection', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'wb-space-')));
    const linkRoot = mkdtempSync(join(tmpdir(), 'wb-links-'));
    dirs.push(base, linkRoot);

    const spacedDir = join(base, "dir with 'spaces'");
    mkdirSync(spacedDir, { recursive: true });
    const scriptPath = join(spacedDir, 'gen adapter.mjs');
    writeFileSync(
      scriptPath,
      [
        "import { resolve } from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        'const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);',
        'process.stdout.write(`${isMain ? "MAIN_OK" : "NOT_MAIN"}:${process.argv[2] ?? ""}`);',
      ].join('\n'),
      'utf8',
    );

    const cmd1 = ensureSpaceSafeCommand([process.execPath, scriptPath], linkRoot);
    const cmd2 = ensureSpaceSafeCommand([process.execPath, scriptPath], linkRoot);
    expect(cmd1).not.toMatch(/\s/);
    expect(cmd1).toBe(cmd2);
    if (process.platform !== 'win32') {
      expect(execFileSync(cmd1, ['hello'], { encoding: 'utf8' })).toBe('MAIN_OK:hello');

      // Verify 0o700 permissions on dir and wrapper
      expect(lstatSync(linkRoot).mode & 0o777).toBe(0o700);
      expect(lstatSync(cmd1).mode & 0o777).toBe(0o700);
    }

    // Default POSIX root includes UID (never world-shared /tmp/popost-wb-links)
    const defaultCmd = ensureSpaceSafeCommand([process.execPath, scriptPath]);
    const uidPart = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    expect(dirname(defaultCmd)).toContain(`popost-wb-links-${uidPart}`);
    expect(dirname(defaultCmd)).not.toBe('/tmp/popost-wb-links');

    // Symlink as linkRoot MUST be rejected on POSIX
    if (process.platform !== 'win32') {
      const symlinkRoot = join(base, 'evil-link-root');
      symlinkSync(linkRoot, symlinkRoot);
      expect(() => ensureSpaceSafeCommand([process.execPath, scriptPath], symlinkRoot)).toThrow(/symlink/i);
    }

    expect(ensureSpaceSafeCommand(['node', '/tmp/plain.mjs'], linkRoot)).toBe('node /tmp/plain.mjs');
  });

  it('formats Windows .cmd wrappers cleanly with DisableDelayedExpansion and rejects metacharacters', () => {
    const linkRoot = mkdtempSync(join(tmpdir(), 'wb-win-links-'));
    dirs.push(linkRoot);

    const formatted = formatWindowsCmdWrapper([
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Users\\Alice Smith\\gen.mjs',
      '100%safe!bang',
    ]);
    expect(formatted).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\gen.mjs" "100%%safe!bang" %*\r\n',
    );
    expect(() => formatWindowsCmdWrapper(['node', 'bad\ninjection'])).toThrow(/CR\/LF/);
    expect(() => formatWindowsCmdWrapper(['node', 'bad\0nul'])).toThrow(/CR\/LF\/NUL/);
    expect(() => formatWindowsCmdWrapper(['node', 'bad"quote'])).toThrow(/double-quote/);

    // Reject cmd metacharacters in linkRoot
    for (const bad of ['&', '|', '<', '>', '^', '(', ')', '%', '!', '"', ';', ',', '=']) {
      expect(() =>
        ensureSpaceSafeCommand(['C:\\Program Files\\node.exe', 'a b.mjs'], join(linkRoot, `bad${bad}dir`), 'win32'),
      ).toThrow(/metacharacters/);
    }

    // Quoted argv permits Program Files (x86) while assertSafeWinWrapperArgs rejects cmd metacharacters for %*
    expect(formatWindowsCmdWrapper(['C:\\Program Files (x86)\\nodejs\\node.exe', 'a b.mjs'])).toContain(
      '"C:\\Program Files (x86)\\nodejs\\node.exe"',
    );
    expect(() => assertSafeWinWrapperArgs(['C:\\safe\\video.mp4'])).not.toThrow();
    for (const bad of ['&', '|', '<', '>', '^', '(', ')', '\r', '\n', '\0', '"']) {
      expect(() => assertSafeWinWrapperArgs([`C:\\bad${bad}arg`])).toThrow();
    }

    // Windows space-free fallback uses per-user hashed dir and rejects pre-existing symlink
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevSystemDrive = process.env.SystemDrive;
    const fakeDriveDir = mkdtempSync(join(tmpdir(), 'wb-windrv-'));
    const targetDir = mkdtempSync(join(tmpdir(), 'wb-wintgt-'));
    dirs.push(fakeDriveDir, targetDir);
    const identity = (() => {
      try {
        return userInfo().username;
      } catch {
        return process.env.USERPROFILE || process.env.USERNAME || 'user';
      }
    })();
    const expectedHash = createHash('sha256').update(identity).digest('hex').slice(0, 10);
    const expectedFallback = join(fakeDriveDir, `popost-wb-links-${expectedHash}`);
    const literalWinFallback = `${fakeDriveDir}\\popost-wb-links-${expectedHash}`;
    if (process.platform !== 'win32') {
      try {
        process.env.LOCALAPPDATA = 'C:\\Users\\Alice Smith\\AppData\\Local';
        process.env.SystemDrive = fakeDriveDir;
        const fallbackCmd = ensureSpaceSafeCommand(
          ['C:\\Program Files\\nodejs\\node.exe', 'C:\\My Scripts\\gen.mjs'],
          undefined,
          'win32',
        );
        expect(fallbackCmd).toContain(`popost-wb-links-${expectedHash}`);
        expect(fallbackCmd).not.toMatch(/popost-wb-links\\/);
        expect(existsSync(literalWinFallback)).toBe(true);
        rmSync(literalWinFallback, { recursive: true, force: true });

        // Pre-existing symlink at per-user fallback dir MUST be rejected
        symlinkSync(targetDir, literalWinFallback);
        expect(() =>
          ensureSpaceSafeCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\My Scripts\\gen.mjs'], undefined, 'win32'),
        ).toThrow(/symlink/i);
      } finally {
        rmSync(expectedFallback, { recursive: true, force: true });
        rmSync(literalWinFallback, { recursive: true, force: true });
        if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = prevLocalAppData;
        if (prevSystemDrive === undefined) delete process.env.SystemDrive;
        else process.env.SystemDrive = prevSystemDrive;
      }
    }

    const winCmd = ensureSpaceSafeCommand(
      ['C:\\Program Files\\nodejs\\node.exe', 'C:\\My Scripts\\gen.mjs'],
      linkRoot,
      'win32',
    );
    expect(winCmd.startsWith('cmd.exe /d /c ')).toBe(true);
    const wrapperPath = winCmd.slice('cmd.exe /d /c '.length);
    expect(wrapperPath.endsWith('.cmd')).toBe(true);
    expect(readFileSync(wrapperPath, 'utf8')).toContain(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(() => assertSafeWinWrapperArgs(['%PATH%'])).toThrow(/metacharacters/);
    expect(() => assertSafeWinWrapperArgs(['a;b'])).toThrow(/metacharacters/);
    expect(() => assertSafeWinWrapperArgs(['!VAR!'])).toThrow(/metacharacters/);
  });

  it('normalizes MAAS Base URL (strips trailing /v1, rejects userinfo/query/hash) and protects corrupt config.json', () => {
    expect(normalizeHttpUrl('https://maas.example/')).toBe('https://maas.example');
    expect(normalizeHttpUrl('https://maas.example/v1')).toBe('https://maas.example');
    expect(normalizeHttpUrl('https://maas.example/v1/')).toBe('https://maas.example');
    expect(normalizeHttpUrl('https://maas.example/proxy/v1/')).toBe('https://maas.example/proxy');
    expect(normalizeHttpUrl('https://maas.example/v1/v1')).toBe('https://maas.example/v1');
    expect(() => normalizeHttpUrl('https://user:pass@maas.example')).toThrow(ConfigValidationError);
    expect(() => normalizeHttpUrl('https://maas.example?key=1')).toThrow(ConfigValidationError);
    expect(() => normalizeHttpUrl('https://maas.example#frag')).toThrow(ConfigValidationError);

    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-corrupt-'));
    dirs.push(dir);
    const store = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://env-gateway.example/v1/',
        MAAS_API_KEY: 'sk-env-must-not-leak',
      },
    });
    if (process.platform !== 'win32') {
      expect(lstatSync(store.workbenchHome).mode & 0o777).toBe(0o700);
      expect(lstatSync(store.jobsDir).mode & 0o777).toBe(0o700);
    }
    expect(store.getResolved().baseUrl).toBe('https://env-gateway.example');

    // Corrupted JSON must warn and NOT resurrect env MAAS_API_KEY / MAAS_BASE_URL
    writeFileSync(store.configPath, '{ invalid json', 'utf8');
    const resolved = store.getResolved();
    expect(resolved.baseUrl).toBe('');
    expect(resolved.apiKey).toBe('');
    expect(() => store.update({ baseUrl: 'https://other.example' })).toThrow(ConfigValidationError);
  });

  it('caches detectTools() results across repeated calls and supports bypassCache', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-tools-cache-'));
    dirs.push(dir);
    const env = { HOME: dir, POPOST_FFMPEG: 'nonexistent-ffmpeg-binary-xyz' };

    const first = detectTools(dir, env);
    expect(first.ffmpegAvailable).toBe(false);
    const second = detectTools(dir, env);
    expect(second).toEqual(first);
    const fresh = detectTools(dir, env, { bypassCache: true });
    expect(fresh).toEqual(first);
  });

  it('probes Chrome/Chromium via POPOST_CHROME, PLAYWRIGHT_CHROMIUM, isolated ms-playwright caches, and isolates toolsCache', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-chrome-'));
    dirs.push(dir);
    const fakeChrome = join(dir, 'chrome-bin');
    const fakePlaywright = join(dir, 'pw-chrome-bin');
    const missingChrome = join(dir, 'does-not-exist-chrome');
    writeFileSync(fakeChrome, '');
    writeFileSync(fakePlaywright, '');

    // 1) Explicit POPOST_CHROME valid path -> true in both detectTools and ConfigStore.getPublic()
    const validEnv = { HOME: dir, POPOST_FFMPEG: 'nonexistent-ffmpeg', POPOST_CHROME: fakeChrome };
    expect(detectTools(dir, validEnv).chromeAvailable).toBe(true);
    const storeValid = new ConfigStore({ workbenchHome: join(dir, 'cfg-valid'), repoRoot: dir, env: validEnv });
    expect(storeValid.getPublic().tools.chrome).toBe(true);

    // 2) Switching POPOST_CHROME to a missing path must NOT reuse cached true or fall back to PLAYWRIGHT_CHROMIUM / system Chrome
    const invalidEnv = {
      HOME: dir,
      POPOST_FFMPEG: 'nonexistent-ffmpeg',
      POPOST_CHROME: missingChrome,
      PLAYWRIGHT_CHROMIUM: fakePlaywright,
    };
    expect(detectTools(dir, invalidEnv).chromeAvailable).toBe(false);
    const storeInvalid = new ConfigStore({ workbenchHome: join(dir, 'cfg-invalid'), repoRoot: dir, env: invalidEnv });
    expect(storeInvalid.getPublic().tools.chrome).toBe(false);

    // 3) PLAYWRIGHT_CHROMIUM takes effect when POPOST_CHROME is unset or whitespace-only
    const pwValidEnv = { HOME: dir, POPOST_FFMPEG: 'nonexistent-ffmpeg', PLAYWRIGHT_CHROMIUM: fakePlaywright };
    const pwMissingEnv = { HOME: dir, POPOST_FFMPEG: 'nonexistent-ffmpeg', PLAYWRIGHT_CHROMIUM: missingChrome };
    expect(detectTools(dir, pwValidEnv).chromeAvailable).toBe(true);
    expect(detectTools(dir, pwMissingEnv).chromeAvailable).toBe(false);
    expect(detectChrome({ POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: fakePlaywright }, dir, [])).toBe(true);
    expect(detectChrome({ POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: missingChrome }, dir, [fakeChrome])).toBe(false);
    expect(detectChrome({ POPOST_CHROME: ' \t ', PLAYWRIGHT_CHROMIUM: '   ' }, dir, [fakeChrome])).toBe(true);
    expect(detectChrome({ POPOST_CHROME: `  ${fakeChrome}  ` }, dir, [])).toBe(true);

    // 4) Isolated HOME / LOCALAPPDATA ms-playwright cache discovery (no system browsers)
    const emptyHome = join(dir, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    expect(detectChrome({}, emptyHome, [])).toBe(false);

    const nonChromiumHome = join(dir, 'non-chromium-home');
    mkdirSync(join(nonChromiumHome, '.cache/ms-playwright/firefox-100/firefox'), { recursive: true });
    writeFileSync(join(nonChromiumHome, '.cache/ms-playwright/firefox-100/firefox/firefox'), '');
    expect(detectChrome({}, nonChromiumHome, [])).toBe(false);

    const linuxCacheHome = join(dir, 'linux-home');
    const linuxBin = join(linuxCacheHome, '.cache/ms-playwright/chromium-1200/chrome-linux/chrome');
    mkdirSync(dirname(linuxBin), { recursive: true });
    writeFileSync(linuxBin, '');
    expect(detectChrome({}, linuxCacheHome, [])).toBe(true);

    const macCacheHome = join(dir, 'mac-home');
    const macBin = join(macCacheHome, 'Library/Caches/ms-playwright/chromium-1200/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium');
    mkdirSync(dirname(macBin), { recursive: true });
    writeFileSync(macBin, '');
    expect(detectChrome({}, macCacheHome, [])).toBe(true);

    const localAppData = join(dir, 'local-app-data');
    const winBin = join(localAppData, 'ms-playwright/chromium-1200/chrome-win64/chrome.exe');
    mkdirSync(dirname(winBin), { recursive: true });
    writeFileSync(winBin, '');
    expect(detectChrome({ LOCALAPPDATA: localAppData }, emptyHome, [])).toBe(true);

    // 5) LOCALAPPDATA participates in toolsCache cacheKey (switching LOCALAPPDATA must not reuse stale entry)
    const cacheHome = join(dir, 'cache-key-home');
    mkdirSync(cacheHome, { recursive: true });
    const envLocalA = { HOME: cacheHome, LOCALAPPDATA: join(dir, 'la-a'), POPOST_FFMPEG: 'nonexistent-ffmpeg' };
    const envLocalB = { HOME: cacheHome, LOCALAPPDATA: join(dir, 'la-b'), POPOST_FFMPEG: 'nonexistent-ffmpeg' };
    expect(detectTools(dir, envLocalA).audioPython).toBeNull();
    const audioVenvPy = join(
      cacheHome,
      '.local/share/popost-audio',
      process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python',
    );
    mkdirSync(dirname(audioVenvPy), { recursive: true });
    writeFileSync(audioVenvPy, '');
    expect(detectTools(dir, envLocalA).audioPython).toBeNull();
    expect(detectTools(dir, envLocalB).audioPython).toBe(audioVenvPy);
  });

  it('clears stored API key on 2-step baseUrl clear-then-switch (A -> "" -> B) to prevent key leak', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-2step-'));
    dirs.push(dir);
    const store = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://gateway-a.example',
        MAAS_API_KEY: 'sk-gateway-a-secret',
      },
    });
    expect(store.getPublic().hasApiKey).toBe(true);

    // Step 1: clearing baseUrl must immediately clear the key bound to gateway-a
    const cleared = store.update({ baseUrl: '' });
    expect(cleared.baseUrl).toBe('');
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyCleared).toBe(true);

    // Step 2: setting a different gateway without a new key must NOT resurrect gateway-a's key
    const switched = store.update({ baseUrl: 'https://gateway-b.example' });
    expect(switched.baseUrl).toBe('https://gateway-b.example');
    expect(switched.hasApiKey).toBe(false);
    expect(store.getResolved().apiKey).toBe('');
  });

  it('keeps cleared defaults empty, drops invalid env baseUrl, and guards env key when env baseUrl is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-cfg-hardening-'));
    dirs.push(dir);

    const store = new ConfigStore({
      workbenchHome: dir,
      env: {
        HOME: dir,
        MAAS_BASE_URL: 'https://user:pass@evil.example?token=1',
        MAAS_API_KEY: 'sk-env-unbound-secret',
        POPOST_LLM_MODEL: 'env-llm',
        MAAS_IMAGE_MODEL: 'env-img',
        MAAS_VIDEO_MODEL: 'env-vid',
        MAAS_TTS_MODEL: 'env-tts',
      },
    });

    // Invalid env MAAS_BASE_URL is never exposed raw
    expect(store.getResolved().baseUrl).toBe('');
    expect(store.getPublic().baseUrl).toBe('');
    expect(store.getPublic().hasApiKey).toBe(true);

    // Clearing a default model stays empty instead of resurrecting the env var
    const clearedModel = store.update({ defaults: { llm: '', tts: '' } });
    expect(clearedModel.defaults.llm).toBe('');
    expect(clearedModel.defaults.tts).toBe('');
    expect(clearedModel.defaults.image).toBe('env-img');
    expect(store.getResolved().defaults.llm).toBe('');

    // Setting a new baseUrl when prevOrigin === null with blank apiKey must NOT bind env MAAS_API_KEY
    const rebound = store.update({ baseUrl: 'https://new-gateway.example' });
    expect(rebound.baseUrl).toBe('https://new-gateway.example');
    expect(rebound.hasApiKey).toBe(false);
    expect(rebound.apiKeyCleared).toBe(true);
    expect(store.getResolved().apiKey).toBe('');

    // Explicit apiKey still works
    const explicit = store.update({ baseUrl: 'https://new-gateway.example', apiKey: 'sk-explicit-1234' });
    expect(explicit.hasApiKey).toBe(true);
    expect(store.getResolved().apiKey).toBe('sk-explicit-1234');
  });

  it('[Batch2] masks short secrets fully and tightens normalizeHttpUrl', async () => {
    const { maskSecret } = await import('../config.ts');
    expect(maskSecret('123456789')).toBe('****');
    expect(maskSecret('123456789012')).toBe('****');
    expect(maskSecret('sk-1234567890abcd')).toBe('sk-1****abcd');
    expect(() => normalizeHttpUrl('https://maas.example/v1?')).toThrow(ConfigValidationError);
    expect(() => normalizeHttpUrl('https://maas.example/v1#')).toThrow(ConfigValidationError);
    expect(normalizeHttpUrl('https://maas.example/foo//v1')).toBe('https://maas.example/foo');
  });

  describe('prepareSecureWin32WrapperDir & shouldVerifyWin32WrapperAcl (mocked Win32 cmds)', () => {
    function makeWin32CmdMock(options: {
      whoami?: string;
      ownerJson?: string;
      riskyAces?: unknown;
      omitRiskyAces?: boolean;
      setOwnerThrows?: boolean;
      powershellThrows?: boolean;
    }) {
      const calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
      const runCmd = (file: string, args: string[], env?: NodeJS.ProcessEnv): string => {
        calls.push({ file, args, ...(env ? { env } : {}) });
        if (file === 'whoami') return options.whoami ?? '"DESKTOP\\alice","S-1-5-21-100-1001"\r\n';
        if (file === 'icacls') {
          if (args.includes('/inheritance:r')) return 'processed';
          if (args.includes('/setowner')) {
            if (options.setOwnerThrows) throw new Error('privilege not held');
            return 'processed';
          }
          throw new Error(`Unexpected icacls query: ${args.join(' ')}`);
        }
        if (file === 'powershell') {
          if (options.powershellThrows) throw new Error('powershell failed');
          if (options.ownerJson !== undefined) return options.ownerJson;
          const payload: Record<string, unknown> = {
            owner: 'DESKTOP\\alice',
            ownerSid: 'S-1-5-21-100-1001',
            userSid: 'S-1-5-21-100-1001',
            isAdmin: false,
          };
          if (!options.omitRiskyAces) {
            payload.riskyAces = options.riskyAces ?? [];
          }
          return JSON.stringify(payload);
        }
        throw new Error(`Unexpected command: ${file}`);
      };
      return { calls, runCmd };
    }

    it('enforces ACL verification on fallback dirs and tmpdir primary root when LOCALAPPDATA and linkRoot are absent', () => {
      expect(shouldVerifyWin32WrapperAcl({ isFallback: true, localAppData: 'C:\\Local', linkRoot: 'C:\\Custom' })).toBe(true);
      expect(shouldVerifyWin32WrapperAcl({ isFallback: false, localAppData: undefined, linkRoot: undefined })).toBe(true);
      expect(shouldVerifyWin32WrapperAcl({ isFallback: false, localAppData: '', linkRoot: undefined })).toBe(true);
      expect(shouldVerifyWin32WrapperAcl({ isFallback: false, localAppData: 'C:\\Users\\Alice\\AppData\\Local' })).toBe(false);
      expect(shouldVerifyWin32WrapperAcl({ isFallback: false, localAppData: undefined, linkRoot: 'C:\\Custom' })).toBe(false);
    });

    it('tightens ACEs and runs /setowner for new dirs and accepts matching user SID', () => {
      const base = mkdtempSync(join(tmpdir(), 'wb-winacl-user-'));
      dirs.push(base);
      const target = join(base, 'links');
      const mock = makeWin32CmdMock({});

      prepareSecureWin32WrapperDir(target, {
        label: 'fallback wrapper root',
        verifyAcl: true,
        deps: { runtimePlatform: 'win32', runCmd: mock.runCmd },
      });

      expect(existsSync(target)).toBe(true);
      expect(mock.calls.some((c) => c.file === 'whoami' && c.args.join(' ') === '/user /fo csv /nh')).toBe(true);
      expect(
        mock.calls.some(
          (c) =>
            c.file === 'icacls' &&
            c.args.includes('/inheritance:r') &&
            c.args.includes('*S-1-5-21-100-1001:(OI)(CI)F'),
        ),
      ).toBe(true);
      expect(
        mock.calls.some((c) => c.file === 'icacls' && c.args.includes('/setowner') && c.args.includes('*S-1-5-21-100-1001')),
      ).toBe(true);
      const psCall = mock.calls.find((c) => c.file === 'powershell');
      expect(psCall?.env?.POPOST_ACL_PATH).toBe(target);
      expect(psCall?.args.join(' ')).toContain('$env:POPOST_ACL_PATH');
      expect(psCall?.args.join(' ')).not.toContain(target);
      expect(psCall?.args.join(' ')).toContain('S-1-5-18');
      expect(psCall?.args.join(' ')).toContain('S-1-5-32-544');
      expect(psCall?.args.join(' ')).toContain('0x520D0156');
      expect(psCall?.args.join(' ')).toContain('riskyAces');
    });

    it('passes curly-quote paths via POPOST_ACL_PATH env var and uses pure-ASCII SID for non-ASCII usernames', () => {
      const base = mkdtempSync(join(tmpdir(), 'wb-winacl-sid-'));
      dirs.push(base);
      const curlyDir = join(base, 'dir\u2018quote\u2019here');
      const mock = makeWin32CmdMock({
        whoami: '"PC\\张三\ufffd","S-1-5-21-200-2002"\r\n',
        ownerJson: JSON.stringify({
          owner: 'PC\\张三',
          ownerSid: 'S-1-5-21-200-2002',
          userSid: 'S-1-5-21-200-2002',
          isAdmin: false,
          riskyAces: [],
        }),
      });

      prepareSecureWin32WrapperDir(curlyDir, {
        label: 'fallback wrapper root',
        verifyAcl: true,
        deps: { runtimePlatform: 'win32', runCmd: mock.runCmd },
      });

      expect(existsSync(curlyDir)).toBe(true);
      expect(
        mock.calls.some(
          (c) => c.file === 'icacls' && c.args.includes('/grant:r') && c.args.includes('*S-1-5-21-200-2002:(OI)(CI)F'),
        ),
      ).toBe(true);
      expect(
        mock.calls.some((c) => c.file === 'icacls' && c.args.includes('/setowner') && c.args.includes('*S-1-5-21-200-2002')),
      ).toBe(true);
      const psCall = mock.calls.find((c) => c.file === 'powershell');
      expect(psCall?.env?.POPOST_ACL_PATH).toBe(curlyDir);
      expect(psCall?.args.join(' ')).toContain('Get-Acl -LiteralPath $env:POPOST_ACL_PATH');
      expect(psCall?.args.join(' ')).not.toContain('\u2018');
      expect(psCall?.args.join(' ')).not.toContain('\u2019');

      // Non-SID whoami output fails closed instead of passing raw username to icacls
      const badWhoamiDir = join(base, 'bad-whoami');
      const badMock = makeWin32CmdMock({ whoami: 'desktop\\alice\r\n' });
      expect(() =>
        prepareSecureWin32WrapperDir(badWhoamiDir, {
          label: 'fallback wrapper root',
          verifyAcl: true,
          deps: { runtimePlatform: 'win32', runCmd: badMock.runCmd },
        }),
      ).toThrow(/untrusted/i);
      expect(badMock.calls.some((c) => c.file === 'icacls')).toBe(false);
      expect(existsSync(badWhoamiDir)).toBe(false);
    });

    it('does not run icacls /inheritance:r or /setowner when mkdirSync loses a race (returns undefined)', async () => {
      const base = mkdtempSync(join(tmpdir(), 'wb-winacl-race-'));
      dirs.push(base);
      const racedDir = join(base, 'raced');
      vi.resetModules();
      try {
        vi.doMock('node:fs', async (importOriginal) => {
          const actual = await importOriginal<typeof import('node:fs')>();
          let firstStat = true;
          return {
            ...actual,
            lstatSync: (p: Parameters<typeof actual.lstatSync>[0]) => {
              if (String(p) === racedDir && firstStat) {
                firstStat = false;
                throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
              }
              return actual.lstatSync(p);
            },
            mkdirSync: (p: Parameters<typeof actual.mkdirSync>[0], opts?: Parameters<typeof actual.mkdirSync>[1]) => {
              if (String(p) === racedDir) {
                actual.mkdirSync(p, opts);
                return undefined;
              }
              return actual.mkdirSync(p, opts);
            },
          };
        });
        const mod = await import('../config.ts');
        const mock = makeWin32CmdMock({});
        mod.prepareSecureWin32WrapperDir(racedDir, {
          label: 'fallback wrapper root',
          verifyAcl: true,
          deps: { runtimePlatform: 'win32', runCmd: mock.runCmd },
        });
        expect(existsSync(racedDir)).toBe(true);
        expect(mock.calls.some((c) => c.file === 'icacls')).toBe(false);
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
    });

    it('preserves non-policy fallback error reason instead of swallowing it into generic metacharacter message', () => {
      if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
      const prevLocalAppData = process.env.LOCALAPPDATA;
      const prevSystemDrive = process.env.SystemDrive;
      const roParent = mkdtempSync(join(tmpdir(), 'wb-winro-'));
      const fakeDrive = join(roParent, 'drv');
      mkdirSync(fakeDrive);
      dirs.push(roParent);
      try {
        chmodSync(roParent, 0o500);
        process.env.LOCALAPPDATA = 'C:\\Users\\Alice Smith\\AppData\\Local';
        process.env.SystemDrive = fakeDrive;
        expect(() =>
          ensureSpaceSafeCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\My Scripts\\gen.mjs'], undefined, 'win32'),
        ).toThrow(/EACCES|permission denied/i);
      } finally {
        chmodSync(roParent, 0o700);
        if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = prevLocalAppData;
        if (prevSystemDrive === undefined) delete process.env.SystemDrive;
        else process.env.SystemDrive = prevSystemDrive;
      }
    });

    it('prevents elevated admin self-lockout when owner is BUILTIN\\Administrators or SYSTEM even if /setowner fails', () => {
      const base = mkdtempSync(join(tmpdir(), 'wb-winacl-admin-'));
      dirs.push(base);
      const adminDir = join(base, 'admin-links');
      const adminMock = makeWin32CmdMock({
        setOwnerThrows: true,
        ownerJson: JSON.stringify({
          owner: 'BUILTIN\\Administrators',
          ownerSid: 'S-1-5-32-544',
          userSid: 'S-1-5-21-100-1001',
          isAdmin: true,
          riskyAces: [],
        }),
      });

      prepareSecureWin32WrapperDir(adminDir, {
        label: 'fallback wrapper root',
        verifyAcl: true,
        deps: { runtimePlatform: 'win32', runCmd: adminMock.runCmd },
      });
      expect(existsSync(adminDir)).toBe(true);

      const sysDir = join(base, 'sys-links');
      const sysMock = makeWin32CmdMock({
        ownerJson: JSON.stringify({
          owner: 'NT AUTHORITY\\SYSTEM',
          ownerSid: 'S-1-5-18',
          userSid: 'S-1-5-21-100-1001',
          isAdmin: true,
          riskyAces: [],
        }),
      });
      prepareSecureWin32WrapperDir(sysDir, {
        label: 'Windows tmpdir wrapper root',
        verifyAcl: true,
        deps: { runtimePlatform: 'win32', runCmd: sysMock.runCmd },
      });
      expect(existsSync(sysDir)).toBe(true);
    });

    it('fails closed for non-elevated admin owner, foreign owner, risky ACEs, bad JSON, or symlink and cleans up only newly created dirs', () => {
      const base = mkdtempSync(join(tmpdir(), 'wb-winacl-reject-'));
      dirs.push(base);

      // 1) Newly created dir owned by S-1-5-32-544 when NOT elevated -> reject & remove dir
      const nonElevatedNew = join(base, 'non-elev-new');
      expect(() =>
        prepareSecureWin32WrapperDir(nonElevatedNew, {
          label: 'fallback wrapper root',
          verifyAcl: true,
          deps: {
            runtimePlatform: 'win32',
            runCmd: makeWin32CmdMock({
              ownerJson: JSON.stringify({
                owner: 'BUILTIN\\Administrators',
                ownerSid: 'S-1-5-32-544',
                userSid: 'S-1-5-21-100-1001',
                isAdmin: false,
                riskyAces: [],
              }),
            }).runCmd,
          },
        }),
      ).toThrow(/untrusted/i);
      expect(existsSync(nonElevatedNew)).toBe(false);

      // 2) Pre-existing dir owned by S-1-5-32-544 when NOT elevated -> reject & DO NOT delete pre-existing dir
      const preExisting = join(base, 'pre-existing');
      mkdirSync(preExisting, { recursive: true });
      const preMock = makeWin32CmdMock({
        ownerJson: JSON.stringify({
          owner: 'BUILTIN\\Administrators',
          ownerSid: 'S-1-5-32-544',
          userSid: 'S-1-5-21-100-1001',
          isAdmin: false,
          riskyAces: [],
        }),
      });
      expect(() =>
        prepareSecureWin32WrapperDir(preExisting, {
          label: 'Windows tmpdir wrapper root',
          verifyAcl: true,
          deps: { runtimePlatform: 'win32', runCmd: preMock.runCmd },
        }),
      ).toThrow(/untrusted/i);
      expect(existsSync(preExisting)).toBe(true);
      expect(preMock.calls.some((c) => c.file === 'icacls' && c.args.includes('/inheritance:r'))).toBe(false);
      expect(preMock.calls.some((c) => c.file === 'icacls' && c.args.includes('/setowner'))).toBe(false);

      // 3) Foreign non-admin owner even when elevated -> reject & remove newly created dir
      const foreignNew = join(base, 'foreign-new');
      expect(() =>
        prepareSecureWin32WrapperDir(foreignNew, {
          label: 'fallback wrapper root',
          verifyAcl: true,
          deps: {
            runtimePlatform: 'win32',
            runCmd: makeWin32CmdMock({
              ownerJson: JSON.stringify({
                owner: 'DESKTOP\\bob',
                ownerSid: 'S-1-5-21-100-1002',
                userSid: 'S-1-5-21-100-1001',
                isAdmin: true,
                riskyAces: [],
              }),
            }).runCmd,
          },
        }),
      ).toThrow(/untrusted/i);
      expect(existsSync(foreignNew)).toBe(false);

      // 4) Risky ACEs (localized group SID, arbitrary user SID, PS 5.1 single-object, UNRESOLVED, or missing field) -> reject & clean up
      for (const badAceOpts of [
        { riskyAces: [{ sid: 'S-1-5-32-545', rights: 0x301bf }] },
        { riskyAces: [{ sid: 'S-1-5-21-999-1005', rights: 0x1f01ff }] },
        { riskyAces: { sid: 'S-1-5-4', rights: 0x2 } },
        { riskyAces: [{ sid: 'UNRESOLVED', rights: 0x40 }] },
        { omitRiskyAces: true },
      ]) {
        const riskyNew = join(base, `risky-new-${Math.random().toString(16).slice(2, 8)}`);
        expect(() =>
          prepareSecureWin32WrapperDir(riskyNew, {
            label: 'Windows tmpdir wrapper root',
            verifyAcl: true,
            deps: {
              runtimePlatform: 'win32',
              runCmd: makeWin32CmdMock({
                ownerJson: JSON.stringify({
                  owner: 'BUILTIN\\Administrators',
                  ownerSid: 'S-1-5-32-544',
                  userSid: 'S-1-5-21-100-1001',
                  isAdmin: true,
                  ...(badAceOpts.omitRiskyAces ? {} : { riskyAces: badAceOpts.riskyAces }),
                }),
              }).runCmd,
            },
          }),
        ).toThrow(/untrusted/i);
        expect(existsSync(riskyNew)).toBe(false);
      }

      // 5) Empty whoami, malformed JSON, or PowerShell failure -> reject & remove newly created dir
      for (const opts of [
        { whoami: '   \r\n' },
        { ownerJson: '{not-json' },
        { powershellThrows: true },
      ]) {
        const failDir = join(base, `fail-${Math.random().toString(16).slice(2, 8)}`);
        expect(() =>
          prepareSecureWin32WrapperDir(failDir, {
            label: 'Windows tmpdir wrapper root',
            verifyAcl: true,
            deps: { runtimePlatform: 'win32', runCmd: makeWin32CmdMock(opts).runCmd },
          }),
        ).toThrow();
        expect(existsSync(failDir)).toBe(false);
      }

      // 6) Regular file or symlink at path -> reject
      const filePath = join(base, 'not-a-dir');
      writeFileSync(filePath, 'x', 'utf8');
      expect(() =>
        prepareSecureWin32WrapperDir(filePath, {
          label: 'Windows tmpdir wrapper root',
          verifyAcl: true,
          deps: { runtimePlatform: 'win32', runCmd: makeWin32CmdMock({}).runCmd },
        }),
      ).toThrow(/non-directory/i);

      if (process.platform !== 'win32') {
        const linkPath = join(base, 'sym-dir');
        symlinkSync(preExisting, linkPath);
        expect(() =>
          prepareSecureWin32WrapperDir(linkPath, {
            label: 'Windows tmpdir wrapper root',
            verifyAcl: true,
            deps: { runtimePlatform: 'win32', runCmd: makeWin32CmdMock({}).runCmd },
          }),
        ).toThrow(/symlink/i);
      }
    });

    it('rejects a symlinked tmpdir wrapper root when LOCALAPPDATA and linkRoot are unset on win32', () => {
      if (process.platform === 'win32') return;
      const prevLocalAppData = process.env.LOCALAPPDATA;
      const prevUsername = process.env.USERNAME;
      const base = mkdtempSync(join(tmpdir(), 'wb-wintmp-sym-'));
      const target = join(base, 'target');
      mkdirSync(target, { recursive: true });
      dirs.push(base);
      const fakeUser = `u_${process.pid}_${Date.now()}`;
      const symPath = join(tmpdir(), `popost-wb-links-${fakeUser}`);
      symlinkSync(target, symPath);
      try {
        delete process.env.LOCALAPPDATA;
        process.env.USERNAME = fakeUser;
        expect(() =>
          ensureSpaceSafeCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\My Scripts\\gen.mjs'], undefined, 'win32'),
        ).toThrow(/symlink/i);
      } finally {
        rmSync(symPath, { force: true });
        if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = prevLocalAppData;
        if (prevUsername === undefined) delete process.env.USERNAME;
        else process.env.USERNAME = prevUsername;
      }
    });
  });

  it('[Wave A1] verifies LaMa model SHA-256 matching neural_plate.py with (mtimeMs, size) cache', () => {
    const neuralPlateSrc = readFileSync(join(import.meta.dirname, '../../tools/neural_plate.py'), 'utf8');
    const digestMatch = /^DIGEST\s*=\s*"([0-9a-f]{64})"/m.exec(neuralPlateSrc);
    expect(digestMatch?.[1]).toBe(LAMA_MODEL_SHA256);
    expect(neuralPlateSrc).toContain(String(LAMA_MODEL_SIZE));

    const dir = mkdtempSync(join(tmpdir(), 'wb-lama-'));
    dirs.push(dir);
    const file = join(dir, 'lama.onnx');
    const goodBytes = Buffer.from('good-lama-fixture-bytes');
    const badBytes = Buffer.from('xood-lama-fixture-bytes');
    expect(badBytes.length).toBe(goodBytes.length);
    const goodHash = createHash('sha256').update(goodBytes).digest('hex');
    const cache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

    // Missing or wrong size rejected without caching
    expect(verifyLamaModel(file, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBeNull();
    writeFileSync(file, Buffer.from('short'));
    expect(verifyLamaModel(file, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBeNull();
    expect(cache.size).toBe(0);

    // Valid content passes and caches digest by (mtimeMs, size)
    writeFileSync(file, goodBytes);
    const fixedTime = new Date('2026-12-31T00:00:00.000Z');
    utimesSync(file, fixedTime, fixedTime);
    expect(verifyLamaModel(file, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBe(file);
    expect(cache.size).toBe(1);

    // Cache hit skips re-hashing when (mtimeMs, size) are unchanged
    writeFileSync(file, badBytes);
    utimesSync(file, fixedTime, fixedTime);
    expect(verifyLamaModel(file, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBe(file);

    // Advancing mtimeMs invalidates cache and rejects corrupted bytes
    const nextTime = new Date('2026-12-31T00:01:00.000Z');
    utimesSync(file, nextTime, nextTime);
    expect(verifyLamaModel(file, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBeNull();

    // Directory is rejected cleanly
    expect(verifyLamaModel(dir, { expectedSize: goodBytes.length, expectedSha256: goodHash, cache })).toBeNull();
  });
});
