import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore, ensureSpaceSafeCommand, maskSecret } from '../config.ts';

const dirs: string[] = [];
afterEach(() => {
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

  it('creates deterministic space-free wrapper scripts that preserve ESM isMain for paths with spaces', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'wb-space-')));
    const linkRoot = mkdtempSync(join('/tmp', 'wb-links-'));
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
    expect(execFileSync(cmd1, ['hello'], { encoding: 'utf8' })).toBe('MAIN_OK:hello');

    expect(ensureSpaceSafeCommand(['node', '/tmp/plain.mjs'], linkRoot)).toBe('node /tmp/plain.mjs');
  });
});
