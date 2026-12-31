import { describe, expect, it } from 'vitest';
import { main } from '../../src/commands/video';
import { createTestRuntime } from '../../src/testing/memory';
import { draftSourceHash, type PreparedDraft } from '../../src/video/draft/export';
import { installNativeDraft } from '../../src/video/draft/native';
import { detectDraftApplication } from '../../src/video/draft/targets';
import type { Project } from '../../src/video/types';

const FIRST_UUID = '12345678-1234-4234-8234-123456789abc';
const SECOND_UUID = '22345678-1234-4234-8234-123456789abc';

const BASE_PROJECT: Project = {
  version: 1,
  canvas: { width: 180, height: 320, fps: 30 },
  materials: [],
  segments: [{ id: 'a', frames: 30, base: { color: '#222222' } }],
  tracks: [],
};

async function runCli(rt: ReturnType<typeof createTestRuntime>, argv: string[]) {
  let stdout = '';
  let stderr = '';
  const captured = {
    ...rt,
    stdout: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  };
  const code = await main(argv, captured);
  let json: Record<string, unknown> | undefined;
  try {
    json = stdout.trim() ? (JSON.parse(stdout.trim()) as Record<string, unknown>) : undefined;
  } catch {
    json = undefined;
  }
  return { code, stdout, stderr, json };
}

async function createMacRuntime(opts: { running?: boolean; blockQuit?: boolean; throwTarget?: 'capcut' } = {}) {
  const calls: string[][] = [];
  const state = { running: opts.running ?? false, blockQuit: opts.blockQuit ?? false };
  const rt = createTestRuntime({
    platform: 'darwin',
    homeDir: '/home/example',
    sleep: async () => undefined,
    programs: {
      parallelism: 1,
      tempDir: async () => '/scratch',
      run: async (argv) => {
        calls.push([...argv]);
        let stdout = '';
        if (argv[0] === 'mdfind') {
          stdout = argv[1]?.includes('lvoverseas')
            ? '/Applications/CapCut.app'
            : '/Applications/VideoFusion-macOS.app';
        }
        if (argv[0] === 'plutil') {
          stdout =
            argv[2] === 'CFBundleIdentifier'
              ? argv.at(-1)?.includes('CapCut')
                ? 'com.lemon.lvoverseas'
                : 'com.lemon.lvpro'
              : argv.at(-1)?.includes('CapCut')
                ? 'CapCut'
                : 'VideoFusion-macOS';
        }
        if (argv[0] === 'ps') {
          stdout = state.running
            ? '123 /Applications/VideoFusion-macOS.app/Contents/MacOS/VideoFusion-macOS\n'
            : '';
        }
        if (argv[0] === 'kill' && !state.blockQuit) state.running = false;
        if (argv[0] === 'open') state.running = true;
        return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
      },
    },
  });
  await rt.fs.mkdir('/Applications/VideoFusion-macOS.app');
  await rt.fs.mkdir('/Applications/CapCut.app');
  if (opts.throwTarget === 'capcut') {
    await rt.fs.writeFile(
      '/home/example/Movies/CapCut/User Data/Config/globalSetting',
      'currentCustomDraftPath = relative/path/invalid\n',
    );
  }
  await rt.fs.writeFile('/project/video.json', JSON.stringify(BASE_PROJECT));
  await rt.fs.writeFile('/project/cache/media/video-001.mp4', new Uint8Array([1, 2, 3]));
  await rt.fs.writeFile('/project/cache/cover.jpg', new Uint8Array([4, 5, 6]));
  const prepared: PreparedDraft = {
    directory: '/project/cache',
    sourceHash: await draftSourceHash(rt, '/project', BASE_PROJECT),
    width: 180,
    height: 320,
    fps: 30,
    duration: 1e6,
    videos: [{ id: 'v1', file: 'media/video-001.mp4', start: 0, duration: 1e6, width: 180, height: 320 }],
    audio: [],
    captions: [{ text: '测试字幕', start: 0, duration: 1e6 }],
    cover: '/project/cache/cover.jpg',
  };
  return { rt, calls, state, prepared };
}

describe('popost video draft CLI', () => {
  it('registers draft targets and export in popost video help', async () => {
    const rt = createTestRuntime({ platform: 'linux', homeDir: '/home/example' });
    const help = await runCli(rt, ['draft', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('targets');
    expect(help.stdout).toContain('export');
    const missingLegacy = await runCli(rt, ['draft', 'missing.mp4', '--out', '/tmp/draft-out']);
    expect(missingLegacy.code).toBe(2);
    expect(missingLegacy.stdout).not.toContain('targets');
  });

  it('lists installed targets and isolates per-target detection errors', async () => {
    const { rt } = await createMacRuntime({ running: true, throwTarget: 'capcut' });
    const res = await runCli(rt, ['draft', 'targets']);
    expect(res.code).toBe(0);
    expect(res.json?.ok).toBe(true);
    const apps = res.json?.applications as Array<{ target: string; usable: boolean; running: boolean; error?: string }>;
    expect(apps).toHaveLength(2);
    expect(apps.find((a) => a.target === 'jianying')).toMatchObject({ usable: true, running: true });
    expect(apps.find((a) => a.target === 'capcut')).toMatchObject({ usable: false, running: false });
    expect(apps.find((a) => a.target === 'capcut')?.error).toContain('absolute');
  });

  it('reports unsupported platforms cleanly without throwing', async () => {
    const rt = createTestRuntime({ platform: 'linux', homeDir: '/home/example' });
    const res = await runCli(rt, ['draft', 'targets']);
    expect(res.code).toBe(0);
    const apps = res.json?.applications as Array<{ supported: boolean; usable: boolean }>;
    expect(apps.every((a) => !a.supported && !a.usable)).toBe(true);
  });

  it('validates target, request-id, and project video.json with exit code 2 JSON errors', async () => {
    const { rt } = await createMacRuntime();
    const badTarget = await runCli(rt, ['draft', 'export', '/project', '--target', 'premiere', '--request-id', FIRST_UUID]);
    expect(badTarget.code).toBe(2);
    expect(badTarget.json?.ok).toBe(false);

    const badId = await runCli(rt, ['draft', 'export', '/project', '--target', 'jianying', '--request-id', '../evil']);
    expect(badId.code).toBe(2);
    expect(badId.json?.ok).toBe(false);

    const missingProject = await runCli(rt, ['draft', 'export', '/missing', '--target', 'jianying', '--request-id', FIRST_UUID]);
    expect(missingProject.code).toBe(2);
    expect(String(missingProject.json?.error)).toContain('video.json');

    await rt.fs.writeFile('/bad-json/video.json', '{broken');
    const badJson = await runCli(rt, ['draft', 'export', '/bad-json', '--target', 'jianying', '--request-id', FIRST_UUID]);
    expect(badJson.code).toBe(2);
    expect(String(badJson.json?.error)).toContain('valid JSON');

    await rt.fs.writeFile('/bad-schema/video.json', JSON.stringify({ version: 99 }));
    const badSchema = await runCli(rt, ['draft', 'export', '/bad-schema', '--target', 'jianying', '--request-id', FIRST_UUID]);
    expect(badSchema.code).toBe(2);
    expect(badSchema.json?.ok).toBe(false);
  });

  it('reconciles a saved native draft receipt and supports --open including quitPending', async () => {
    const { rt, calls, prepared } = await createMacRuntime({ running: false });
    const app = await detectDraftApplication(rt, 'jianying');
    const installed = await installNativeDraft(rt, '/project', prepared, app, FIRST_UUID);

    const exported = await runCli(rt, [
      'draft',
      'export',
      '/project',
      '--target',
      'jianying',
      '--request-id',
      FIRST_UUID,
      '--open',
    ]);
    expect(exported.code).toBe(0);
    expect(exported.json).toMatchObject({
      ok: true,
      target: 'jianying',
      receiptId: FIRST_UUID,
      directory: installed.directory,
      clips: 1,
      captions: 1,
      open: { ok: true, restarted: false },
    });
    expect(calls.some((c) => c[0] === 'open')).toBe(true);

    // Changed timeline with the same receipt returns exit code 2 JSON error.
    await rt.fs.writeFile(
      '/project/video.json',
      JSON.stringify({
        ...BASE_PROJECT,
        tracks: [{ id: 'title', type: 'text', text: 'Updated', box: [0, 0, 1, 0.1], during: { segment: 'a' } }],
      }),
    );
    const stale = await runCli(rt, [
      'draft',
      'export',
      '/project',
      '--target',
      'jianying',
      '--request-id',
      FIRST_UUID,
    ]);
    expect(stale.code).toBe(2);
    expect(String(stale.json?.error)).toContain('changed');

    // quitPending preserves exit code 0 because the draft itself is saved.
    const blocked = await createMacRuntime({ running: true, blockQuit: true });
    const blockedApp = await detectDraftApplication(blocked.rt, 'jianying');
    await installNativeDraft(blocked.rt, '/project', blocked.prepared, blockedApp, SECOND_UUID);
    const openPending = await runCli(blocked.rt, [
      'draft',
      'export',
      '/project',
      '--target',
      'jianying',
      '--request-id',
      SECOND_UUID,
      '--open',
    ]);
    expect(openPending.code).toBe(0);
    expect(openPending.json?.open).toEqual({ ok: false, restarted: true, quitPending: true });

    // If openNativeDraft throws (e.g., ps fails after draft save), preserve exit code 0 and saved receipt.
    const failingPs = await createMacRuntime({ running: false });
    const psApp = await detectDraftApplication(failingPs.rt, 'jianying');
    const savedBeforePsFail = await installNativeDraft(failingPs.rt, '/project', failingPs.prepared, psApp, SECOND_UUID);
    let psCalls = 0;
    const baseRun = failingPs.rt.programs!.run;
    const flakyRt = {
      ...failingPs.rt,
      programs: {
        ...failingPs.rt.programs!,
        run: async (argv: readonly string[]) => {
          if (argv[0] === 'ps') {
            psCalls += 1;
            if (psCalls >= 3) {
              return { code: 1, stdout: new Uint8Array(), stderr: 'ps unavailable' };
            }
          }
          return baseRun(argv);
        },
      },
    };
    const openThrew = await runCli(flakyRt, [
      'draft',
      'export',
      '/project',
      '--target',
      'jianying',
      '--request-id',
      SECOND_UUID,
      '--open',
    ]);
    expect(openThrew.code).toBe(0);
    expect(openThrew.json?.directory).toBe(savedBeforePsFail.directory);
    expect(openThrew.json?.receiptId).toBe(SECOND_UUID);
    expect(openThrew.json?.open).toMatchObject({ ok: false, restarted: false });
    expect(String((openThrew.json?.open as { message?: string })?.message)).toContain('running');
  });

  it('ignores prototype-inherited subcommand names cleanly with exit code 2', async () => {
    const rt = createTestRuntime({ platform: 'linux', homeDir: '/home/example' });
    const draftCtor = await runCli(rt, ['draft', 'constructor', '--out', '/tmp/draft-out']);
    expect(draftCtor.code).toBe(2);
    expect(draftCtor.json?.ok).toBe(false);

    const draftCtorNoOut = await runCli(rt, ['draft', 'constructor']);
    expect(draftCtorNoOut.code).toBe(2);
    expect(draftCtorNoOut.stderr).toContain('--out');

    const measureToString = await runCli(rt, ['measure', 'toString']);
    expect(measureToString.code).toBe(2);
    expect(measureToString.json?.ok).toBe(false);

    for (const argv of [['valueOf'], ['constructor'], ['voice', 'valueOf']]) {
      const res = await runCli(rt, argv);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('invalid choice');
    }
  });

  it('hashes ..-prefixed local assets and skips malformed percent or null-byte links in scenes', async () => {
    const rt = createTestRuntime({ platform: 'linux', homeDir: '/home/example' });
    const baseStat = rt.fs.stat.bind(rt.fs);
    const statPaths: string[] = [];
    const trackedRt = {
      ...rt,
      fs: {
        ...rt.fs,
        stat: async (p: string) => {
          statPaths.push(p);
          return baseStat(p);
        },
      },
    };
    const project: Project = {
      ...BASE_PROJECT,
      segments: [{ id: 'a', frames: 30, base: { scene: 'scenes/intro.html' } }],
    };
    await rt.fs.writeFile('/outside.png', new Uint8Array([9, 9, 9]));
    await rt.fs.writeFile('/proj/..draft.png', new Uint8Array([1, 2, 3]));
    await rt.fs.writeFile(
      '/proj/scenes/intro.html',
      [
        '<img src="100%.svg">',
        '<img src="bad%00.png">',
        '<img src="../..draft.png">',
        '<img src="../../outside.png">',
      ].join('\n'),
    );

    const first = await draftSourceHash(trackedRt, '/proj', project);
    expect(statPaths.some((p) => p.includes('\0'))).toBe(false);

    await rt.fs.writeFile('/proj/..draft.png', new Uint8Array([1, 2, 4]));
    const afterPrefixedChange = await draftSourceHash(trackedRt, '/proj', project);
    expect(afterPrefixedChange).not.toBe(first);

    await rt.fs.writeFile('/outside.png', new Uint8Array([8, 8, 8]));
    const afterOutsideChange = await draftSourceHash(trackedRt, '/proj', project);
    expect(afterOutsideChange).toBe(afterPrefixedChange);
  });
});
