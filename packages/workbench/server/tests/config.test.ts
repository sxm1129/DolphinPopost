import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore, maskSecret } from '../config.ts';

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
});
