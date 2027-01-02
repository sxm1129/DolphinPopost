import { describe, expect, it } from 'vitest';
import { PaidGate, type PaidAccess, type PaidGateApi } from '../../src/cloud/paid-gate';
import { createTestRuntime } from '../../src/testing/memory';
import { checkRequests, lengthAdvice, makeMaterials, type Generator } from '../../src/video/generate/index';
import { createVideoCloud } from '../../src/video/preview/cloud';
import type { PreviewState } from '../../src/video/preview/protocol';
import { resolve } from '../../src/video/timeline/resolve';
import type { Project } from '../../src/video/types';

describe('Deep audit Batch 4 security, cloud, and PaidGate regressions', () => {
  it('checkRequests rejects out-of-project reference paths without probing outside project dir', async () => {
    const probed: string[] = [];
    const base = createTestRuntime({
      files: {
        '/secret/leak.png': 'png',
        '/secret/leak.mp4': 'mp4',
        '/secret/leak.wav': 'wav',
        '/work/P/assets/ok.png': 'png',
      },
    });
    const rt = {
      ...base,
      fs: {
        ...base.fs,
        stat: async (p: string) => {
          probed.push(p);
          return base.fs.stat(p);
        },
      },
    };

    const problems = await checkRequests(
      rt,
      [
        {
          file: 'assets/a.mp4',
          prompt: 'desk shot',
          cast: [],
          images: ['../../secret/leak.png'],
          videos: ['/secret/leak.mp4'],
          audios: ['../outside.wav'],
        },
        {
          file: 'assets/b.mp4',
          prompt: 'frame shot',
          cast: [],
          firstFrame: '../../secret/leak.png',
          lastFrame: '/secret/leak.png',
        },
        {
          file: 'assets/c.mp4',
          prompt: 'continue shot',
          cast: [],
          continues: '../../secret/leak.mp4',
        },
      ],
      '/work/P',
    );

    expect(probed.some((p) => p.includes('/secret/') || p.includes('outside.wav'))).toBe(false);
    const messages = problems.map((p) => `${p.at}: ${p.message}`).join('\n');
    expect(messages).toContain('[0].images[0]');
    expect(messages).toContain('[0].videos[0]');
    expect(messages).toContain('[0].audios[0]');
    expect(messages).toContain('[1].firstFrame');
    expect(messages).toContain('[1].lastFrame');
    expect(messages).toContain('[2].continues');
    expect(messages).toContain('lies outside the project directory');

    // lengthAdvice must not probe out-of-project r.file paths either
    probed.length = 0;
    await lengthAdvice(rt, [{ file: '../../secret/leak.mp4', prompt: 'x' }], '/work/P');
    expect(probed.some((p) => p.includes('/secret/'))).toBe(false);

    // Symlink escape detection via rt.fs.realpath (both existing symlink file & symlinked output ancestor dir)
    const symlinkRt = {
      ...base,
      fs: {
        ...base.fs,
        realpath: async (p: string) => {
          if (p === '/work/P') return '/work/P';
          if (p === '/work/P/assets/sym-leak.png') return '/secret/leak.png';
          if (p === '/work/P/assets/out-link') return '/secret';
          if (p === '/work/P/assets/ok.png') return '/work/P/assets/ok.png';
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
    };
    const symProblems = await checkRequests(
      symlinkRt,
      [
        { file: 'assets/out-link/new.mp4', prompt: 'escaped output', cast: [] },
        { file: 'assets/good.mp4', prompt: 'escaped ref', cast: [], images: ['assets/sym-leak.png'] },
      ],
      '/work/P',
    );
    const symMsg = symProblems.map((p) => `${p.at}: ${p.message}`).join('\n');
    expect(symMsg).toContain('[0].file: "assets/out-link/new.mp4" lies outside the project directory.');
    expect(symMsg).toContain('[1].images[0]');
    expect(symMsg).toContain('lies outside the project directory');
  });

  it('makeMaterials removes pre-written provenance receipt and clears entry.receipt if target rename fails, and cleans .tmp on writeJson failure', async () => {
    const base = createTestRuntime({
      files: { '/work/P/assets/ok.png': 'png' },
    });
    let sawReceiptBeforeTargetRename = false;
    const rt = {
      ...base,
      fs: {
        ...base.fs,
        rename: async (from: string, to: string) => {
          if (from.includes('.partial')) {
            sawReceiptBeforeTargetRename = (await base.fs.stat('/work/P/assets/shot.mp4.material.json')) !== null;
            throw new Error('simulated target rename failure');
          }
          return base.fs.rename(from, to);
        },
      },
    };
    const generator: Generator = {
      make: async (_kind, _req, out) => {
        await rt.fs.writeFile(out, 'video-bytes');
        return { credits: 1 };
      },
    };
    const report = await makeMaterials(rt, {
      dir: '/work/P',
      requests: [{ file: 'assets/shot.mp4', prompt: 'a quiet lamp', cast: [], seconds: 5 }],
      generator,
      provider: 'external',
      anchor: false,
    });
    expect(sawReceiptBeforeTargetRename).toBe(true);
    expect(report.materials[0]?.error).toContain('simulated target rename failure');
    expect(report.materials[0]?.receipt).toBeUndefined();
    expect(await rt.fs.stat('/work/P/assets/shot.mp4')).toBeNull();
    expect(await rt.fs.stat('/work/P/assets/shot.mp4.material.json')).toBeNull();

    // When writeJson's own atomic rename fails, .material.json.tmp must also be cleaned up
    const failTmpRt = {
      ...base,
      fs: {
        ...base.fs,
        rename: async () => {
          throw new Error('simulated atomic receipt rename failure');
        },
      },
    };
    const report2 = await makeMaterials(failTmpRt, {
      dir: '/work/P',
      requests: [{ file: 'assets/shot2.mp4', prompt: 'another lamp', cast: [], seconds: 5 }],
      generator: {
        make: async (_kind, _req, out) => {
          await failTmpRt.fs.writeFile(out, 'video-bytes');
          return { credits: 1 };
        },
      },
      provider: 'external',
      anchor: false,
    });
    expect(report2.materials[0]?.error).toContain('simulated atomic receipt rename failure');
    expect(report2.materials[0]?.receipt).toBeUndefined();
    expect(await failTmpRt.fs.stat('/work/P/assets/shot2.mp4.material.json.tmp')).toBeNull();
  });

  it('createVideoCloud recovers its serialization queue after a transient cloud.json write failure', async () => {
    let failWrites = true;
    const base = createTestRuntime({
      env: { POPOST_API_KEY: 'video-test-key' },
      files: { '/work/P/assets/card.png': 'picture-bytes' },
    });
    const rt = {
      ...base,
      fs: {
        ...base.fs,
        writeFile: async (p: string, data: string | Uint8Array) => {
          if (failWrites && /cloud\.json\.[^/\\]+\.tmp$/.test(p)) throw new Error('disk full');
          return base.fs.writeFile(p, data);
        },
      },
    };
    const p: Project = {
      version: 1,
      canvas: { width: 320, height: 180, fps: 30 },
      materials: [{ id: 'card', kind: 'image', file: 'assets/card.png' }],
      segments: [{ id: 'a', frames: 30, base: { color: '#111111' } }],
      tracks: [],
    };
    const state: PreviewState = {
      generation: 0,
      project: { dir: '/work/P', name: 'Video' },
      source: p,
      resolved: resolve(p),
      problems: [],
      measure: null,
      referenceMeasure: null,
      score: null,
      notes: null,
      reference: null,
      messages: [],
    };
    const cloud = createVideoCloud(rt, '/work/P', async () => state);
    // status() is read-only (SKL-OPT-05) and must not write cloud.json; push() hits the transient write failure and recovers.
    const initial = await cloud.status();
    expect(initial.mode).toBe('keyed');
    const failedPush = await cloud.push({ lang: 'zh' });
    expect(failedPush.state).toBe('failed');
    expect(failedPush.error?.message).toContain('disk full');
    failWrites = false;
    const recovered = await cloud.status();
    expect(recovered.mode).toBe('keyed');
    cloud.dispose();
  });

  it('PaidGate.load(true) chains a fresh check when a non-fresh load(false) is already in flight', async () => {
    const calls: boolean[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const api: PaidGateApi = {
      access: async (fresh): Promise<PaidAccess> => {
        calls.push(fresh);
        if (calls.length === 1) {
          await firstGate;
          return { state: 'free', connected: true, pricingUrl: 'https://popost.ai/pricing', canOpenExternal: true, canConnect: false };
        }
        return { state: 'paid', connected: true, pricingUrl: 'https://popost.ai/pricing', canOpenExternal: true, canConnect: false };
      },
    };
    const gate = new PaidGate<string>(api);
    const pStale = gate.load(false);
    const pFresh = gate.load(true);
    releaseFirst();
    await Promise.all([pStale, pFresh]);
    expect(calls).toEqual([false, true]);
    expect(gate.locked()).toBe(false);
    gate.dispose();

    // Disposing while load(false) is in flight must suppress chained load(true) and never call onUnlock
    const calls2: boolean[] = [];
    const unlocked: string[] = [];
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((r) => { releaseStale = r; });
    const gate2 = new PaidGate<string>(
      {
        access: async (fresh): Promise<PaidAccess> => {
          calls2.push(fresh);
          if (calls2.length === 1) {
            await staleGate;
            return { state: 'free', connected: true, pricingUrl: 'https://popost.ai/pricing', canOpenExternal: true, canConnect: false };
          }
          return { state: 'paid', connected: true, pricingUrl: 'https://popost.ai/pricing', canOpenExternal: true, canConnect: false };
        },
      },
      { onUnlock: (id) => unlocked.push(id) },
    );
    const p1 = gate2.load(false);
    gate2.request('pdf', () => unlocked.push('applied'));
    const p2 = gate2.load(true);
    gate2.dispose();
    releaseStale();
    await Promise.all([p1, p2]);
    expect(calls2).toEqual([false]);
    expect(unlocked).toEqual([]);
  });
});
