// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftExportResult, JobRecord } from '../../../shared/types.ts';
import { ConfirmDialogProvider } from '../components/ConfirmDialog.tsx';
import { Step4Deliver } from '../components/Step4Deliver.tsx';

let root: Root;
let container: HTMLElement;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  return {
    id: 'job-draft-ui',
    title: 'Draft UI',
    status: 'completed',
    stage: 'done',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 8,
    refVideoDurationSec: 8,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: {
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
    },
    estimate: null,
    result: {
      outputMp4Url: '/api/jobs/job-draft-ui/files/project/out/final.mp4',
      durationSec: 8,
      quality: {
        status: 'accepted',
        reasons: [],
        checkedAt: now,
        artifactHash: 'h1',
        issues: [],
      },
    },
    errorMessage: null,
    workDir: '/tmp/job-draft-ui',
    createdAt: now,
    updatedAt: now,
    assets: [],
    ...overrides,
  };
}

const findBtn = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(label));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Step4Deliver direct Jianying / CapCut draft export', () => {
  it('does not fetch targets on mount, detects on click, exports with companions, and reuses receiptId on open', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const savedResult: DraftExportResult = {
      version: 1,
      receiptId: '11111111-2222-4333-8444-555555555555',
      target: 'jianying',
      directory: '/Users/demo/Movies/JianyingPro/Popost-11111111',
      root: '/Users/demo/Movies/JianyingPro',
      name: 'Popost · demo',
      sourceHash: 'hash',
      clips: 2,
      audio: 1,
      captions: 3,
      productLabel: '剪映专业版',
      productRunning: true,
      canOpen: true,
      companions: {
        dirRelPath: 'extras',
        manifestRelPath: 'extras/popost-companions.json',
        readmeRelPath: 'extras/README-popost.txt',
        items: [
          {
            kind: 'voice_track',
            label: '独立克隆人声轨',
            copiedRelPath: 'extras/voice-track.m4a',
            includedInDraft: true,
            note: '已写入草稿音频轨并另存副本。',
          },
          {
            kind: 'end_card_cta',
            label: '品牌尾帧 CTA 卡片',
            includedInDraft: false,
            note: '成片 final.mp4 末尾已编码拼接 2s 尾卡，原片未改动。',
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, method: init?.method ?? 'GET', body: parsedBody });
      if (url.endsWith('/draft-targets')) {
        return new Response(
          JSON.stringify({
            applications: [
              { target: 'jianying', label: '剪映专业版', supported: true, usable: true, running: true },
              { target: 'capcut', label: 'CapCut', supported: true, usable: false, running: false },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/draft-export')) {
        const result = parsedBody?.open
          ? { ...savedResult, open: { ok: false, restarted: true, quitPending: true } }
          : savedResult;
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job: makeJob(), onError: vi.fn() }),
        ),
      );
    });
    expect(calls).toHaveLength(0);

    await act(async () => {
      findBtn('检测本机草稿箱')?.click();
    });
    expect(calls[0]).toMatchObject({ url: '/api/jobs/job-draft-ui/draft-targets', method: 'GET' });
    expect(container.textContent).toContain('剪映专业版：已安装 · 运行中');
    expect(container.textContent).toContain('CapCut：未安装或不可用');

    await act(async () => {
      findBtn('导出至剪映草稿')?.click();
    });
    expect(calls[1]?.url).toBe('/api/jobs/job-draft-ui/draft-export');
    expect(calls[1]?.method).toBe('POST');
    expect(calls[1]?.body?.target).toBe('jianying');
    expect(String(calls[1]?.body?.requestId)).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    expect(container.textContent).toContain('已保存 剪映专业版 草稿：Popost · demo');
    expect(container.textContent).toContain('片段 2 · 音轨 1 · 字幕 3');
    expect(container.textContent).toContain('独立克隆人声轨');
    expect(container.textContent).toContain('品牌尾帧 CTA 卡片');

    await act(async () => {
      findBtn('打开 / 重启剪映专业版')?.click();
    });
    expect(calls[2]?.body).toEqual({
      target: 'jianying',
      requestId: savedResult.receiptId,
      open: true,
    });
    expect(container.textContent).toContain('尚未完成退出');
  });

  it('shows errors inline and resets stale draft state when switching jobs', async () => {
    const onError = vi.fn();
    let resolveLate!: (res: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('job-a')) {
        return new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ error: '未检测到 CapCut' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job: makeJob({ id: 'job-a' }), onError }),
        ),
      );
    });
    act(() => {
      findBtn('导出至剪映草稿')?.click();
    });
    expect(findBtn('正在写入剪映草稿…')?.disabled).toBe(true);

    // Switch to job-b while job-a export is still in flight
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job: makeJob({ id: 'job-b' }), onError }),
        ),
      );
    });
    await act(async () => {
      resolveLate(
        new Response(
          JSON.stringify({
            version: 1,
            receiptId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            target: 'jianying',
            directory: '/drafts/late',
            root: '/drafts',
            name: 'Late Draft',
            sourceHash: 'h',
            clips: 1,
            audio: 0,
            captions: 0,
            productLabel: '剪映专业版',
            productRunning: false,
            canOpen: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    expect(container.textContent).not.toContain('Late Draft');

    await act(async () => {
      findBtn('导出至 CapCut 草稿')?.click();
    });
    expect(container.textContent).toContain('未检测到 CapCut');
    expect(onError).toHaveBeenCalledWith('未检测到 CapCut');
  });

  it('keeps target check independent from export, disables Studio sync while exporting, and clears stale receipt on relock', async () => {
    let resolveTargets!: (res: Response) => void;
    let resolveExport!: (res: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (url.endsWith('/draft-targets')) {
        return new Promise<Response>((resolve) => {
          resolveTargets = resolve;
        });
      }
      if (url.endsWith('/draft-export')) {
        return new Promise<Response>((resolve) => {
          resolveExport = resolve;
        });
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const baseJob = makeJob({
      result: {
        outputMp4Url: '/api/jobs/job-draft-ui/files/project/out/final.mp4',
        studioExportAvailable: true,
        durationSec: 8,
        quality: { status: 'accepted', reasons: [], checkedAt: '2026-12-31T00:00:00.000Z', artifactHash: 'h1', issues: [] },
      },
    });
    act(() => {
      root.render(
        createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job: baseJob, onError: vi.fn() })),
      );
    });

    // Double-clicking detect triggers only one request.
    act(() => {
      const detect = findBtn('检测本机草稿箱');
      detect?.click();
      detect?.click();
    });
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/draft-targets'))).toHaveLength(1);

    // Starting export while detect is still in flight disables Studio sync and keeps detect button recoverable.
    act(() => {
      findBtn('导出至剪映草稿')?.click();
    });
    expect(findBtn('同步 Studio 最新导出为成片')?.disabled).toBe(true);

    await act(async () => {
      resolveTargets(
        new Response(JSON.stringify({ applications: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    expect(findBtn('检测本机草稿箱')?.disabled).toBe(false);

    await act(async () => {
      resolveExport(
        new Response(
          JSON.stringify({
            version: 1,
            receiptId: '33333333-3333-4333-8333-333333333333',
            target: 'jianying',
            directory: '/drafts/r1',
            root: '/drafts',
            name: 'Receipt R1',
            sourceHash: 'h1',
            clips: 1,
            audio: 0,
            captions: 0,
            productLabel: '剪映专业版',
            productRunning: false,
            canOpen: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });
    expect(container.textContent).toContain('Receipt R1');

    // Re-run lock on the same job id clears stale draft receipt.
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job: baseJob, isLocked: true, onError: vi.fn() }),
        ),
      );
    });
    act(() => {
      root.render(
        createElement(
          ConfirmDialogProvider,
          null,
          createElement(Step4Deliver, { job: baseJob, isLocked: false, onError: vi.fn() }),
        ),
      );
    });
    expect(container.textContent).not.toContain('Receipt R1');
  });

  it('copies draft directory with inline feedback and falls back gracefully when clipboard API is unavailable or rejects', async () => {
    const savedResult: DraftExportResult = {
      version: 1,
      receiptId: '44444444-4444-4444-8444-444444444444',
      target: 'jianying',
      directory: '/Users/demo/Movies/JianyingPro/Popost-copy',
      root: '/Users/demo/Movies/JianyingPro',
      name: 'Copy Draft',
      sourceHash: 'h1',
      clips: 1,
      audio: 0,
      captions: 0,
      productLabel: '剪映专业版',
      productRunning: false,
      canOpen: false,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify(savedResult), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const writeText = vi.fn(async () => undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      act(() => {
        root.render(
          createElement(ConfirmDialogProvider, null, createElement(Step4Deliver, { job: makeJob(), onError: vi.fn() })),
        );
      });
      await act(async () => {
        findBtn('导出至剪映草稿')?.click();
      });
      expect(findBtn('复制路径')).toBeTruthy();

      await act(async () => {
        findBtn('复制路径')?.click();
      });
      expect(writeText).toHaveBeenCalledWith(savedResult.directory);
      expect(findBtn('已复制')).toBeTruthy();

      // Unavailable clipboard API falls back gracefully without throwing
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      await act(async () => {
        findBtn('已复制')?.click();
      });
      expect(findBtn('请手动复制')).toBeTruthy();

      // Rejected clipboard write also falls back gracefully
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn(async () => { throw new Error('denied'); }) },
      });
      await act(async () => {
        findBtn('请手动复制')?.click();
      });
      expect(findBtn('请手动复制')).toBeTruthy();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });
});
