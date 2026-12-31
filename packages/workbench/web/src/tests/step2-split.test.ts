// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupedModels, JobRecord } from '../../../shared/types.ts';
import type { PlanWithMeta } from '../api.ts';
import * as step2ReviewPlan from '../components/Step2ReviewPlan.tsx';
import * as step2Validation from '../components/step2-validation.ts';
import { Step2BeatsEditor } from '../components/Step2BeatsEditor.tsx';
import {
  Step2ShotStrategySection,
  Step2StrategySection,
} from '../components/Step2StrategySection.tsx';

function makePlan(overrides: Partial<PlanWithMeta> = {}): PlanWithMeta {
  return {
    referenceDurationSec: 12,
    shotCount: 2,
    hasSplitScreen: true,
    splitStartSec: 2,
    splitEndSec: 6,
    anchorPrompt: '清晰棚拍人物首帧',
    beats: [
      {
        index: 0,
        startSec: 0,
        endSec: 3,
        originalText: '原句一',
        newText: '这是*重点词*文案',
        maxChars: 12,
      },
    ],
    shots: [
      {
        id: 'host-1',
        kind: 'host_talk',
        seconds: 12,
        aspect: '9:16',
        prompt: '口播主镜头',
        timelineStartSec: 0,
        timelineEndSec: 12,
      },
      {
        id: 'broll-1',
        kind: 'split_screen',
        mode: 'split_screen',
        seconds: 5,
        aspect: '9:16',
        prompt: '副轨展示镜头',
        splitStartSec: 2,
        splitEndSec: 6,
      },
    ],
    ...overrides,
  };
}

function makeJob(plan: PlanWithMeta, overrides: Partial<JobRecord> = {}): JobRecord {
  const now = '2026-12-31T00:00:00.000Z';
  return {
    id: 'job-step2-split',
    title: 'Step2 Split Test',
    status: 'draft',
    stage: 'plan',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 12,
    refVideoDurationSec: 12,
    anchorStrategy: 'faithful_bg',
    voiceMode: 'native_host',
    refAudioText: '',
    models: { llm: '', image: 'img-v1', video: 'vid-v1', videoResolution: '720P', tts: '' },
    plan,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-step2-split',
    assets: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const MODELS: GroupedModels = {
  llm: ['llm-v1'],
  image: ['img-v1', 'img-v2'],
  video: ['vid-v1'],
  tts: ['tts-v1'],
  all: ['llm-v1', 'img-v1', 'img-v2', 'vid-v1', 'tts-v1'],
};

describe('Step2ReviewPlan split module parity & subcomponents', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('re-exports identical validation symbols from Step2ReviewPlan.tsx', () => {
    expect(step2ReviewPlan.MAX_ANCHOR_PROMPT_LEN).toBe(step2Validation.MAX_ANCHOR_PROMPT_LEN);
    expect(step2ReviewPlan.MAX_TOTAL_DURATION_SEC).toBe(step2Validation.MAX_TOTAL_DURATION_SEC);
    expect(step2ReviewPlan.MAX_HOST_SEGMENTS).toBe(step2Validation.MAX_HOST_SEGMENTS);
    expect(step2ReviewPlan.MAX_BROLL_CLIPS).toBe(step2Validation.MAX_BROLL_CLIPS);
    expect(step2ReviewPlan.extractCaptionHighlightChips).toBe(step2Validation.extractCaptionHighlightChips);
    expect(step2ReviewPlan.getBeatCapacityStatus).toBe(step2Validation.getBeatCapacityStatus);
    expect(step2ReviewPlan.requiresMultiShotCostConfirm).toBe(step2Validation.requiresMultiShotCostConfirm);
    expect(step2ReviewPlan.computeSecondaryShotDuration).toBe(step2Validation.computeSecondaryShotDuration);
    expect(step2ReviewPlan.validateSecondaryWindows).toBe(step2Validation.validateSecondaryWindows);
    expect(step2ReviewPlan.computeConfirmBlockers).toBe(step2Validation.computeConfirmBlockers);
  });

  it('computes plan fingerprints, edit track gaps, and matrix shot fallbacks cleanly', () => {
    expect(step2Validation.getPlanFingerprint(null)).toBe('');
    expect(step2Validation.getPlanFingerprint(makePlan({ planVersion: 'pv-42' }))).toBe('v:pv-42');
    const fpA = step2Validation.getPlanFingerprint(makePlan({ anchorPrompt: 'prompt A' }));
    const fpB = step2Validation.getPlanFingerprint(makePlan({ anchorPrompt: 'prompt B' }));
    expect(fpA).toBe(fpB);

    expect(step2Validation.computeEditTrackGaps(makePlan())).toEqual([]);
    expect(
      step2Validation.computeEditTrackGaps(
        makePlan({
          referenceDurationSec: 10,
          editTrack: {
            label: 1,
            fps: 1,
            points: [
              { t: 0, box: null, others: [] },
              { t: 2, box: [0.1, 0.1, 0.2, 0.2], others: [] },
              { t: 7, box: null, others: [] },
            ],
          },
        }),
      ),
    ).toEqual(['0.00–2.00 秒', '7.00–10.00 秒']);

    expect(step2Validation.resolveShotStrategyMatrixShots(makePlan({ shots: [makePlan().shots[0]!] }), [])).toEqual([]);
    expect(
      step2Validation.resolveShotStrategyMatrixShots(
        makePlan({
          referenceShots: [
            { shot: 1, fromSec: 0, toSec: 5, clipIds: ['host-1'], cue: '开场' },
            { shot: 2, fromSec: 5, toSec: 12, clipIds: ['host-1'], cue: '展示' },
          ],
          shots: [{ ...makePlan().shots[0]!, speakingOnCamera: true }],
        }),
        [],
      ),
    ).toEqual([
      { shotIndex: 0, fromSec: 0, toSec: 5, cue: '开场', speakingOnCamera: true },
      { shotIndex: 1, fromSec: 5, toSec: 12, cue: '展示', speakingOnCamera: true },
    ]);
    expect(step2Validation.resolveShotStrategyMatrixShots(makePlan(), [])).toHaveLength(2);
    expect(
      step2Validation.resolveShotStrategyMatrixShots(
        makePlan({
          shots: [makePlan().shots[0]!],
          director: {
            scenes: [
              { startSec: 0, endSec: 4, role: 'hook', prompt: 'a' },
              { startSec: 4, endSec: 12, role: 'body', prompt: 'b' },
            ],
          } as unknown as PlanWithMeta['director'],
        }),
        [],
      ),
    ).toHaveLength(2);
    expect(
      step2Validation.resolveShotStrategyMatrixShots(
        makePlan({ shots: [makePlan().shots[0]!] }),
        [
          { id: 'q1', fromSec: 0, toSec: 6, ok: true },
          { id: 'q2', fromSec: 6, toSec: 12, ok: true },
        ] as unknown as Parameters<typeof step2Validation.resolveShotStrategyMatrixShots>[1],
      ),
    ).toHaveLength(2);
  });

  it('renders Step2BeatsEditor beats, highlight chips, and shot editing interactions', () => {
    const plan = makePlan();
    const job = makeJob(plan);
    const gate = step2Validation.computeConfirmBlockers({
      hasPersonImage: true,
      hasAnchorAsset: true,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan,
      rewriteWarningAcked: true,
      videoModel: 'vid-v1',
      ttsModel: '',
    });
    const onSavePlan = vi.fn();
    const onUpdateBeat = vi.fn();
    const onUpdateShotPrompt = vi.fn();
    const onUpdateShotPatch = vi.fn();

    function Wrapper() {
      const [drafts, setDrafts] = useState<Record<string, string>>({});
      const [redoSel, setRedoSel] = useState<string[]>([]);
      return createElement(Step2BeatsEditor, {
        job,
        plan,
        gate,
        maxClipSec: 15,
        hostShots: [plan.shots[0]!],
        hostShot: plan.shots[0],
        activeClips: plan.shots,
        editableShots: plan.shots,
        canRedo: false,
        redoClipIds: redoSel,
        isDirty: true,
        metaDirty: false,
        saving: false,
        regenLoading: false,
        producing: false,
        isLocked: false,
        editDisabled: false,
        secondaryTimeDrafts: drafts,
        setSecondaryTimeDrafts: setDrafts,
        setRedoSelection: setRedoSel,
        onSavePlan,
        onUpdateBeat,
        onUpdateShotPrompt,
        onUpdateShotPatch,
      });
    }

    act(() => {
      root.render(createElement(Wrapper));
    });

    expect(container.textContent).toContain('逐句卡点新文案（共 1 句 · 2 镜头）');
    expect(container.textContent).toContain('重点词');
    expect(container.textContent).toContain('未保存');
    expect(container.textContent).toContain('分镜画面提示词 · 2 段素材');

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存修改'),
    );
    expect(saveBtn).toBeDefined();
    act(() => {
      saveBtn!.click();
    });
    expect(onSavePlan).toHaveBeenCalledTimes(1);

    const startInput = container.querySelector('#step2-start-broll-1') as HTMLInputElement;
    expect(startInput).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeSetter.call(startInput, '');
      startInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(startInput.value).toBe('');
    expect(onUpdateShotPatch).not.toHaveBeenCalled();
  });

  it('renders Step2StrategySection and Step2ShotStrategySection states', () => {
    const plan = makePlan({ layerStrategyResolved: 'layered_mux', editShotSpans: [{ shotIndex: 0, fromSec: 0, toSec: 6 }, { shotIndex: 1, fromSec: 6, toSec: 12 }] });
    const job = makeJob(plan, { anchorStrategy: 'source_edit' });
    const gate = step2Validation.computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan,
      rewriteWarningAcked: true,
      videoModel: 'vid-v1',
      ttsModel: '',
    });
    const onImageModelChange = vi.fn();
    const onAnchorStrategyChange = vi.fn();
    const onAnchorPromptChange = vi.fn();
    const onRegenAnchor = vi.fn();

    act(() => {
      root.render(
        createElement(Step2StrategySection, {
          plan,
          models: MODELS,
          gate,
          hasPersonImage: false,
          imageModel: 'img-v1',
          anchorStrategy: 'faithful_bg',
          anchorPreviewSrc: undefined,
          editDisabled: false,
          regenLoading: false,
          saving: false,
          producing: false,
          isLocked: false,
          onImageModelChange,
          onAnchorStrategyChange,
          onAnchorPromptChange,
          onRegenAnchor,
        }),
      );
    });

    expect(container.textContent).toContain('人物首帧 · 核对定妆照');
    expect(container.textContent).toContain('未上传人物图');
    const regenBtn = container.querySelector('button.wb-btn') as HTMLButtonElement;
    expect(regenBtn.disabled).toBe(true);

    const strategySelect = container.querySelector('#step2-anchor-strategy') as HTMLSelectElement;
    act(() => {
      strategySelect.value = 'creative';
      strategySelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onAnchorStrategyChange).toHaveBeenCalledWith('creative');

    act(() => {
      root.render(
        createElement(Step2ShotStrategySection, {
          job,
          plan: makePlan({ shots: [makePlan().shots[0]!] }),
          isLocked: false,
          saving: false,
          producing: false,
          onBusyChange: () => undefined,
          onJobUpdated: () => undefined,
          onError: () => undefined,
        }),
      );
    });
    expect(container.innerHTML).toBe('');

    act(() => {
      root.render(
        createElement(Step2ShotStrategySection, {
          job,
          plan,
          isLocked: false,
          saving: false,
          producing: false,
          onBusyChange: () => undefined,
          onJobUpdated: () => undefined,
          onError: () => undefined,
        }),
      );
    });
    expect(container.textContent).toContain('独立分层并行合成');
    expect(container.textContent).toContain('layerStrategyResolved: layered_mux');
  });
});
