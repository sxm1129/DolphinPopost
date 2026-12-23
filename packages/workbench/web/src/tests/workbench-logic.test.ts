import { describe, expect, it } from 'vitest';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import {
  CUSTOM_MODEL_OPTION,
  formatEstimatePrice,
  isSafeHttpUrl,
  normalizeModelPickerState,
  type PlanWithMeta,
} from '../api.ts';
import { fetchJobsUpToCount, JOBS_API_MAX_LIMIT } from '../App.tsx';
import {
  buildAssetReplaceConfirmMessage,
  getAssetReplaceConfirmMessage,
} from '../components/Step1Inputs.tsx';
import {
  computeConfirmBlockers,
  computeSecondaryShotDuration,
  MAX_ANCHOR_PROMPT_LEN,
  requiresMultiShotCostConfirm,
  validateSecondaryWindows,
} from '../components/Step2ReviewPlan.tsx';
import { getStep3ActionConfirmMessage } from '../components/Step3Progress.tsx';
import {
  getCloseStudioConfirmMessage,
  resolveDeliveredVoiceInfo,
} from '../components/Step4Deliver.tsx';
import {
  computeUploadPreflight,
  getAnchorStrategyBoundaryConfirmMessage,
  getTrimInvalidationWarning,
  MAX_UPLOAD_BYTES,
  shouldApplyServerJob,
  wouldCrossRawOriginalWithAnchor,
} from '../hooks/useJobDraft.ts';

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    title: '新爆款视频复刻',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    voiceMode: 'native_host',
    topic: '',
    trimStartSec: 0,
    trimEndSec: 10,
    refVideoDurationSec: 20,
    anchorStrategy: 'faithful_bg',
    refAudioText: '',
    models: {
      llm: 'gpt-4o',
      image: 'flux-pro',
      video: 'veo-2',
      videoResolution: '480P',
      tts: 'tts-1',
    },
    plan: null,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir: '/tmp/job-1',
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    assets: [],
    ...overrides,
  };
}

function makePlan(overrides: Partial<PlanWithMeta> = {}): PlanWithMeta {
  return {
    referenceDurationSec: 10,
    shotCount: 1,
    hasSplitScreen: false,
    anchorPrompt: 'indoor studio portrait',
    beats: [
      {
        index: 0,
        startSec: 0,
        endSec: 3,
        originalText: '原字幕',
        newText: '新字幕',
        maxCjk: 10,
        maxLatin: 20,
      },
    ],
    shots: [
      {
        id: 's1',
        kind: 'host_talk',
        seconds: 10,
        aspect: '9:16',
        prompt: 'host talks',
      },
    ],
    ...overrides,
  };
}

function makeConfig(overrides: Partial<WorkbenchPublicConfig> = {}): WorkbenchPublicConfig {
  return {
    baseUrl: 'https://maas.example',
    hasApiKey: true,
    maskedApiKey: 'sk-***',
    defaults: {
      llm: 'gpt-4o',
      image: 'flux-pro',
      video: 'veo-2',
      videoResolution: '480P',
      tts: 'tts-1',
    },
    tools: {
      cliBuilt: true,
      ffmpeg: true,
      asr: true,
      ocr: true,
      genAdapter: true,
      ttsAdapter: true,
    },
    ...overrides,
  };
}

describe('shouldApplyServerJob', () => {
  it('accepts incoming job when prev is null or belongs to a different job id', () => {
    const incoming = makeJob({ id: 'job-2', updatedAt: '2026-12-19T09:00:00.000Z' });
    expect(shouldApplyServerJob(null, incoming)).toBe(true);
    expect(shouldApplyServerJob(makeJob({ id: 'job-1', updatedAt: '2026-12-19T12:00:00.000Z' }), incoming)).toBe(true);
  });

  it('rejects stale SSE updates with older updatedAt and accepts equal or newer timestamps', () => {
    const current = makeJob({ updatedAt: '2026-12-19T10:05:00.000Z' });
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: '2026-12-19T10:04:59.999Z' }))).toBe(false);
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: '2026-12-19T10:05:00.000Z' }))).toBe(true);
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: '2026-12-19T10:05:01.000Z' }))).toBe(true);
  });

  it('falls back to lexicographic comparison when timestamps are non-ISO strings', () => {
    const current = makeJob({ updatedAt: 'v2' });
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: 'v1' }))).toBe(false);
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: 'v2' }))).toBe(true);
    expect(shouldApplyServerJob(current, makeJob({ updatedAt: 'v3' }))).toBe(true);
  });
});

describe('getTrimInvalidationWarning', () => {
  it('returns null when delta is within 0.01s or job has no plan/result', () => {
    const withPlan = makeJob({ trimStartSec: 1, trimEndSec: 10, plan: makePlan() });
    expect(getTrimInvalidationWarning(withPlan, 1.005, 9.995)).toBeNull();
    expect(getTrimInvalidationWarning(makeJob(), 2, 12)).toBeNull();
  });

  it('returns plan warning when job has a plan and trim changes', () => {
    const withPlan = makeJob({ trimStartSec: 0, trimEndSec: 10, plan: makePlan() });
    const msg = getTrimInvalidationWarning(withPlan, 0.5, 10);
    expect(msg).toContain('脚本方案');
    expect(msg).toContain('project/');
    expect(msg).toContain('定妆照');
    expect(msg).toContain('inputs/ref-clip.*');
    expect(msg).toContain('Studio');
  });

  it('returns stronger warning when job is completed or has outputMp4Url', () => {
    const completed = makeJob({
      status: 'completed',
      plan: makePlan(),
      assets: [
        {
          id: 'anc-1',
          jobId: 'job-1',
          role: 'anchor_image',
          filename: 'host-anchor.png',
          relPath: 'project/assets/host-anchor.png',
          mime: 'image/png',
          sizeBytes: 100,
          url: '/api/jobs/job-1/files/project/assets/host-anchor.png',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      result: { outputMp4Url: '/api/jobs/job-1/files/final.mp4' },
    });
    const msg = getTrimInvalidationWarning(completed, 0, 8);
    expect(msg).toContain('生成成片');
    expect(msg).toContain('Studio');
    expect(msg).toContain('定妆照');
    expect(msg).toContain('project/assets/host-anchor.png');
    expect(msg).toContain('final.mp4');
    expect(msg).toContain('project/.studio/exports');
    expect(msg).toContain('project/out.mp4');
    expect(msg).toContain('project/');
    expect(msg).toContain('草稿');

    const studioOnly = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      result: { studioExportAvailable: true },
    });
    const studioMsg = getTrimInvalidationWarning(studioOnly, 1, 10);
    expect(studioMsg).toContain('final.mp4');
    expect(studioMsg).toContain('Studio 精修导出');
  });
});

describe('wouldCrossRawOriginalWithAnchor', () => {
  const anchorAsset = {
    id: 'anc-1',
    jobId: 'job-1',
    role: 'anchor_image' as const,
    filename: 'host-anchor.png',
    relPath: 'project/assets/host-anchor.png',
    mime: 'image/png',
    sizeBytes: 123,
    url: '/api/jobs/job-1/files/project/assets/host-anchor.png',
    createdAt: '2026-12-20T00:00:00.000Z',
  };

  it('returns false/null when not crossing raw_original or when no anchor exists', () => {
    const withAnchor = makeJob({ assets: [anchorAsset] });
    expect(wouldCrossRawOriginalWithAnchor('faithful_bg', 'creative', withAnchor)).toBe(false);
    expect(wouldCrossRawOriginalWithAnchor('creative', 'faithful_bg', withAnchor)).toBe(false);
    expect(wouldCrossRawOriginalWithAnchor('raw_original', 'raw_original', withAnchor)).toBe(false);
    expect(getAnchorStrategyBoundaryConfirmMessage('faithful_bg', 'creative', withAnchor)).toBeNull();

    const withoutAnchor = makeJob({ assets: [], result: null });
    expect(wouldCrossRawOriginalWithAnchor('faithful_bg', 'raw_original', withoutAnchor)).toBe(false);
    expect(getAnchorStrategyBoundaryConfirmMessage('raw_original', 'creative', withoutAnchor)).toBeNull();
  });

  it('detects crossing raw_original in either direction when anchor asset or anchorImageUrl exists', () => {
    const withAsset = makeJob({ assets: [anchorAsset] });
    expect(wouldCrossRawOriginalWithAnchor('faithful_bg', 'raw_original', withAsset)).toBe(true);
    const toRawMsg = getAnchorStrategyBoundaryConfirmMessage('faithful_bg', 'raw_original', withAsset);
    expect(toRawMsg).toContain('Studio');
    expect(toRawMsg).toContain('host-anchor.png');
    expect(toRawMsg).toContain('永久删除');

    const withUrlOnly = makeJob({
      assets: [],
      result: { anchorImageUrl: '/api/jobs/job-1/files/project/assets/host-anchor.png' },
    });
    expect(wouldCrossRawOriginalWithAnchor('raw_original', 'creative', withUrlOnly)).toBe(true);
    const fromRawMsg = getAnchorStrategyBoundaryConfirmMessage('raw_original', 'creative', withUrlOnly);
    expect(fromRawMsg).toContain('Studio');
    expect(fromRawMsg).toContain('host-anchor.png');
  });
});

describe('computeUploadPreflight', () => {
  it('rejects empty files and files over 500 MB', () => {
    expect(computeUploadPreflight('ref_video', { name: 'clip.mp4', size: 0 }).ok).toBe(false);
    expect(computeUploadPreflight('ref_video', { name: 'clip.mp4', size: MAX_UPLOAD_BYTES + 1 }).ok).toBe(false);
  });

  it('validates allowed extensions case-insensitively per asset role', () => {
    expect(computeUploadPreflight('ref_video', { name: 'Demo.MOV', size: 1024 })).toEqual({ ok: true });
    expect(computeUploadPreflight('ref_video', { name: 'Demo.avi', size: 1024 }).ok).toBe(false);
    expect(computeUploadPreflight('person_image', { name: 'host.WEBP', size: 1024 })).toEqual({ ok: true });
    expect(computeUploadPreflight('person_image', { name: 'host.svg', size: 1024 }).ok).toBe(false);
    expect(computeUploadPreflight('ref_audio', { name: 'voice.m4a', size: 1024 })).toEqual({ ok: true });
    expect(computeUploadPreflight('ref_audio', { name: 'voice', size: 1024 }).ok).toBe(false);
  });
});

describe('computeConfirmBlockers', () => {
  it('blocks when person image exists without anchor image unless strategy is raw_original', () => {
    const blocked = computeConfirmBlockers({
      hasPersonImage: true,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(blocked.missingAnchor).toBe(true);
    expect(blocked.blockers).toContain('请先重新生成定妆照，或将定妆策略切换为原图直出');

    const rawAllowed = computeConfirmBlockers({
      hasPersonImage: true,
      hasAnchorAsset: false,
      anchorStrategy: 'raw_original',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(rawAllowed.missingAnchor).toBe(false);
    expect(rawAllowed.blockers).toEqual([]);
  });

  it('blocks when rewriteWarning is present and unacknowledged', () => {
    const plan = makePlan({ rewriteWarning: '部分句子回退到原文' });
    const unacked = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan,
      rewriteWarningAcked: false,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(unacked.blockers).toContain('请先勾选确认已检查回退/拼凑文案');

    const acked = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan,
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(acked.blockers).toEqual([]);
  });

  it('blocks when anchorPrompt exceeds 2000 characters and allows exactly 2000', () => {
    const tooLong = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan({ anchorPrompt: 'a'.repeat(MAX_ANCHOR_PROMPT_LEN + 1) }),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(tooLong.blockers.some((b) => b.includes('2000'))).toBe(true);

    const exact = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan({ anchorPrompt: 'a'.repeat(MAX_ANCHOR_PROMPT_LEN) }),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    });
    expect(exact.blockers).toEqual([]);
  });

  it('checks missing credentials, video model, and tts model for clone_narration', () => {
    const missingCreds = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'clone_narration',
      hasRefAudio: true,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig({
        baseUrl: '',
        hasApiKey: false,
        defaults: { llm: '', image: '', video: '', videoResolution: '480P', tts: '' },
      }),
      videoModel: '',
      ttsModel: '',
    });
    expect(missingCreds.blockers).toHaveLength(3);

    const nativeWithoutTts = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig({
        defaults: { llm: 'gpt-4o', image: 'flux', video: 'veo-2', videoResolution: '480P', tts: '' },
      }),
      videoModel: 'veo-2',
      ttsModel: '',
    });
    expect(nativeWithoutTts.blockers).toEqual([]);
  });

  it('flags requiresStudioOverwriteConfirm when studioModifiedAt is set', () => {
    const res = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'faithful_bg',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
      studioModifiedAt: '2026-12-19T11:00:00.000Z',
    });
    expect(res.requiresStudioOverwriteConfirm).toBe(true);
  });

  it('blocks when anchorPromptStale for non-raw_original with person & anchor assets', () => {
    const base = {
      hasPersonImage: true,
      hasAnchorAsset: true,
      anchorStrategy: 'faithful_bg' as const,
      voiceMode: 'native_host' as const,
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    };

    const stale = computeConfirmBlockers({ ...base, anchorPromptStale: true });
    expect(stale.anchorPromptStale).toBe(true);
    expect(stale.blockers).toContain('定妆提示词已修改，请先点击「重新生成定妆照」或恢复原提示词');

    const rawAllowed = computeConfirmBlockers({
      ...base,
      anchorStrategy: 'raw_original',
      anchorPromptStale: true,
    });
    expect(rawAllowed.anchorPromptStale).toBe(false);
    expect(rawAllowed.blockers).toEqual([]);

    const noPerson = computeConfirmBlockers({
      ...base,
      hasPersonImage: false,
      anchorPromptStale: true,
    });
    expect(noPerson.anchorPromptStale).toBe(false);
    expect(noPerson.blockers).toEqual([]);

    const noAnchor = computeConfirmBlockers({
      ...base,
      hasAnchorAsset: false,
      anchorPromptStale: true,
    });
    expect(noAnchor.anchorPromptStale).toBe(false);
    expect(noAnchor.missingAnchor).toBe(true);
    expect(noAnchor.blockers).toEqual(['请先重新生成定妆照，或将定妆策略切换为原图直出']);

    const fresh = computeConfirmBlockers({ ...base, anchorPromptStale: false });
    expect(fresh.anchorPromptStale).toBe(false);
    expect(fresh.blockers).toEqual([]);

    const omitted = computeConfirmBlockers(base);
    expect(omitted.anchorPromptStale).toBe(false);
    expect(omitted.blockers).toEqual([]);
  });

  it('blocks when switching savedAnchorStrategy from raw_original to non-raw even if old anchor asset exists', () => {
    const base = {
      hasPersonImage: true,
      hasAnchorAsset: true,
      savedAnchorStrategy: 'raw_original' as const,
      anchorStrategy: 'faithful_bg' as const,
      voiceMode: 'native_host' as const,
      hasRefAudio: false,
      plan: makePlan(),
      rewriteWarningAcked: true,
      config: makeConfig(),
      videoModel: 'veo-2',
      ttsModel: 'tts-1',
    };

    const switchedFaithful = computeConfirmBlockers({ ...base, anchorPromptStale: true });
    expect(switchedFaithful.missingAnchor).toBe(true);
    expect(switchedFaithful.anchorPromptStale).toBe(false);
    expect(switchedFaithful.blockers).toEqual(['请先重新生成定妆照，或将定妆策略切换为原图直出']);

    const switchedCreative = computeConfirmBlockers({ ...base, anchorStrategy: 'creative' });
    expect(switchedCreative.missingAnchor).toBe(true);
    expect(switchedCreative.blockers).toEqual(['请先重新生成定妆照，或将定妆策略切换为原图直出']);

    const stayedRaw = computeConfirmBlockers({ ...base, anchorStrategy: 'raw_original' });
    expect(stayedRaw.missingAnchor).toBe(false);
    expect(stayedRaw.blockers).toEqual([]);

    const noPerson = computeConfirmBlockers({ ...base, hasPersonImage: false });
    expect(noPerson.missingAnchor).toBe(false);
    expect(noPerson.blockers).toEqual([]);

    const alreadyFaithful = computeConfirmBlockers({ ...base, savedAnchorStrategy: 'faithful_bg' });
    expect(alreadyFaithful.missingAnchor).toBe(false);
    expect(alreadyFaithful.blockers).toEqual([]);
  });
});

describe('getAssetReplaceConfirmMessage', () => {
  const personAsset = {
    id: 'a-person',
    jobId: 'job-1',
    role: 'person_image' as const,
    filename: 'host.png',
    relPath: 'inputs/person.png',
    mime: 'image/png',
    sizeBytes: 123,
    url: '/api/jobs/job-1/files/inputs/person.png',
    createdAt: '2026-12-19T10:00:00.000Z',
  };
  const audioAsset = {
    id: 'a-audio',
    jobId: 'job-1',
    role: 'ref_audio' as const,
    filename: 'voice.wav',
    relPath: 'inputs/ref-audio.wav',
    mime: 'audio/wav',
    sizeBytes: 456,
    url: '/api/jobs/job-1/files/inputs/ref-audio.wav',
    createdAt: '2026-12-19T10:00:00.000Z',
  };
  const anchorAsset = {
    id: 'a-anchor',
    jobId: 'job-1',
    role: 'anchor_image' as const,
    filename: 'anchor.png',
    relPath: 'inputs/host-anchor.png',
    mime: 'image/png',
    sizeBytes: 789,
    url: '/api/jobs/job-1/files/inputs/host-anchor.png',
    createdAt: '2026-12-19T10:00:00.000Z',
  };

  it('warns about permanent deletion of final.mp4 and Studio exports and status reset when replacing person_image or ref_audio on completed jobs', () => {
    const completedPerson = makeJob({
      status: 'completed',
      plan: makePlan(),
      assets: [personAsset, audioAsset],
      result: { outputMp4Url: '/api/jobs/job-1/files/final.mp4' },
    });

    const personMsg = getAssetReplaceConfirmMessage(completedPerson, 'person_image');
    expect(personMsg).toContain('永久删除');
    expect(personMsg).toContain('final.mp4');
    expect(personMsg).toContain('project/.studio/exports');
    expect(personMsg).toContain('project/out.mp4');
    expect(personMsg).toContain('Studio');
    expect(personMsg).toContain('步骤②');

    const audioMsg = getAssetReplaceConfirmMessage(completedPerson, 'ref_audio');
    expect(audioMsg).toContain('永久删除');
    expect(audioMsg).toContain('final.mp4');
    expect(audioMsg).toContain('project/.studio/exports');
    expect(audioMsg).toContain('project/out.mp4');
    expect(audioMsg).toContain('Studio');
    expect(audioMsg).toContain('步骤②');

    const completedNoPlan = makeJob({
      status: 'completed',
      plan: null,
      assets: [personAsset],
      result: { studioModifiedAt: '2026-12-19T11:00:00.000Z' },
    });
    expect(getAssetReplaceConfirmMessage(completedNoPlan, 'person_image')).toContain('草稿');

    const studioOnly = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      assets: [audioAsset],
      result: { studioExportAvailable: true },
    });
    const studioOnlyMsg = getAssetReplaceConfirmMessage(studioOnly, 'ref_audio');
    expect(studioOnlyMsg).toContain('project/.studio/exports');
    expect(studioOnlyMsg).not.toContain('回退至');
  });

  it('warns on first upload of person_image or ref_audio when deliverables or voice_track exist, using add wording', () => {
    const voiceTrackAsset = {
      id: 'a-voice',
      jobId: 'job-1',
      role: 'voice_track' as const,
      filename: 'voice-track.wav',
      relPath: 'audio/voice-track.wav',
      mime: 'audio/wav',
      sizeBytes: 1024,
      url: '/api/jobs/job-1/files/audio/voice-track.wav',
      createdAt: '2026-12-20T00:00:00.000Z',
    };
    const finalAsset = {
      id: 'a-final',
      jobId: 'job-1',
      role: 'final_mp4' as const,
      filename: 'final.mp4',
      relPath: 'out/final.mp4',
      mime: 'video/mp4',
      sizeBytes: 2048,
      url: '/api/jobs/job-1/files/out/final.mp4',
      createdAt: '2026-12-20T00:00:00.000Z',
    };

    const completedNoOptionalAssets = makeJob({
      status: 'completed',
      plan: makePlan(),
      assets: [finalAsset],
      result: { outputMp4Url: '/api/jobs/job-1/files/final.mp4', studioExportAvailable: true },
    });
    const personMsg = getAssetReplaceConfirmMessage(completedNoOptionalAssets, 'person_image');
    expect(personMsg).toContain('添加人物参考图');
    expect(personMsg).toContain('确定继续添加吗？');
    expect(personMsg).not.toContain('替换');
    expect(personMsg).not.toContain('清除已生成的旧定妆照');
    expect(personMsg).toContain('永久删除');
    expect(personMsg).toContain('final.mp4');
    expect(personMsg).toContain('project/.studio/exports');
    expect(personMsg).toContain('project/out.mp4');
    expect(personMsg).toContain('步骤②');

    const audioMsg = getAssetReplaceConfirmMessage(completedNoOptionalAssets, 'ref_audio');
    expect(audioMsg).toContain('添加参考干声');
    expect(audioMsg).toContain('确定继续添加吗？');
    expect(audioMsg).not.toContain('替换');
    expect(audioMsg).not.toContain('清除旧的克隆试听音频');
    expect(audioMsg).toContain('永久删除');
    expect(audioMsg).toContain('final.mp4');
    expect(audioMsg).toContain('project/.studio/exports');
    expect(audioMsg).toContain('project/out.mp4');
    expect(audioMsg).toContain('步骤②');

    const completedNoPlan = makeJob({
      status: 'completed',
      plan: null,
      assets: [],
      result: { studioModifiedAt: '2026-12-20T01:00:00.000Z' },
    });
    expect(getAssetReplaceConfirmMessage(completedNoPlan, 'person_image')).toContain('草稿');
    expect(getAssetReplaceConfirmMessage(completedNoPlan, 'ref_audio')).toContain('草稿');

    const voiceTrackOnly = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      assets: [voiceTrackAsset],
    });
    const voiceOnlyMsg = getAssetReplaceConfirmMessage(voiceTrackOnly, 'ref_audio');
    expect(voiceOnlyMsg).toContain('添加参考干声');
    expect(voiceOnlyMsg).not.toContain('替换');
    expect(voiceOnlyMsg).toContain('清除旧的克隆试听音频与克隆音轨');
    expect(voiceOnlyMsg).toContain('永久删除');
    expect(voiceOnlyMsg).toContain('final.mp4');
    expect(voiceOnlyMsg).toContain('project/.studio/exports');
    expect(voiceOnlyMsg).toContain('project/out.mp4');
    expect(voiceOnlyMsg).not.toContain('回退至');

    const noDeliverablesNoOptional = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      assets: [],
    });
    expect(getAssetReplaceConfirmMessage(noDeliverablesNoOptional, 'person_image')).toBeNull();
    expect(getAssetReplaceConfirmMessage(noDeliverablesNoOptional, 'ref_audio')).toBeNull();
  });

  it('keeps standard warning without final.mp4 deletion when no deliverables exist', () => {
    const preDeliver = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      assets: [personAsset, anchorAsset, audioAsset],
    });
    const personMsg = getAssetReplaceConfirmMessage(preDeliver, 'person_image');
    expect(personMsg).toContain('定妆照');
    expect(personMsg).not.toContain('final.mp4');

    const audioMsg = getAssetReplaceConfirmMessage(preDeliver, 'ref_audio');
    expect(audioMsg).toContain('试听音频');
    expect(audioMsg).not.toContain('final.mp4');
  });

  it('[Batch3-R2][P2-2] warns explicitly about Studio exports, project/, and draft reset when replacing ref_video with deliverables', () => {
    const completedWithRef = makeJob({
      status: 'completed',
      plan: makePlan(),
      assets: [
        {
          id: 'rv-1',
          jobId: 'job-1',
          role: 'ref_video',
          filename: 'ref.mp4',
          relPath: 'inputs/ref.mp4',
          mime: 'video/mp4',
          sizeBytes: 10,
          url: '/api/jobs/job-1/files/inputs/ref.mp4',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      result: { studioExportAvailable: true },
    });
    const refMsg = getAssetReplaceConfirmMessage(completedWithRef, 'ref_video');
    expect(refMsg).toContain('final.mp4');
    expect(refMsg).toContain('project/.studio/exports');
    expect(refMsg).toContain('project/out.mp4');
    expect(refMsg).toContain('project/');
    expect(refMsg).toContain('草稿');
  });
});

describe('resolveDeliveredVoiceInfo', () => {
  it('derives deliveredIsClone from renderedVoiceMode rather than live voiceMode and emits mismatch notice', () => {
    const toggledToNative = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      result: {
        renderedVoiceMode: 'clone_narration',
        clonedWavUrl: '/api/jobs/job-1/files/cloned.wav',
      },
    });
    expect(toggledToNative.deliveredIsClone).toBe(true);
    expect(toggledToNative.deliveredVoiceUrl).toBe('/api/jobs/job-1/files/cloned.wav');
    expect(toggledToNative.previewVoiceUrl).toBeUndefined();
    expect(toggledToNative.showSeparatePreviewWav).toBe(false);
    expect(toggledToNative.voiceModeMismatchNotice).toContain('真人口播模式');
    expect(toggledToNative.voiceModeMismatchNotice).toContain('克隆旁白模式');
    expect(toggledToNative.voiceModeMismatchNotice).toContain('重新生成成片');

    const toggledToClone = resolveDeliveredVoiceInfo({
      voiceMode: 'clone_narration',
      result: {
        renderedVoiceMode: 'native_host',
        clonedWavUrl: '/api/jobs/job-1/files/stale.wav',
        previewWavUrl: '/api/jobs/job-1/files/preview.wav',
      },
    });
    expect(toggledToClone.deliveredIsClone).toBe(false);
    expect(toggledToClone.deliveredVoiceUrl).toBeUndefined();
    expect(toggledToClone.previewVoiceUrl).toBe('/api/jobs/job-1/files/preview.wav');
    expect(toggledToClone.showSeparatePreviewWav).toBe(true);
    expect(toggledToClone.voiceModeMismatchNotice).toContain('克隆旁白模式');
    expect(toggledToClone.voiceModeMismatchNotice).toContain('真人口播模式');

    const matched = resolveDeliveredVoiceInfo({
      voiceMode: 'clone_narration',
      result: {
        renderedVoiceMode: 'clone_narration',
        clonedWavUrl: '/api/jobs/job-1/files/cloned.wav',
        previewWavUrl: '/api/jobs/job-1/files/cloned.wav?v=2',
      },
    });
    expect(matched.deliveredIsClone).toBe(true);
    expect(matched.showSeparatePreviewWav).toBe(false);
    expect(matched.voiceModeMismatchNotice).toBeNull();
  });

  it('falls back to clonedWavUrl presence only when renderedVoiceMode is absent and never leaks it into previewVoiceUrl', () => {
    const legacy = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/cloned.wav',
      },
    });
    expect(legacy.deliveredIsClone).toBe(true);
    expect(legacy.deliveredVoiceUrl).toBe('/api/jobs/job-1/files/cloned.wav');
    expect(legacy.previewVoiceUrl).toBeUndefined();
    expect(legacy.showSeparatePreviewWav).toBe(false);
    expect(legacy.voiceModeMismatchNotice).toBeNull();

    const noAudio = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      result: {
        previewWavUrl: '/api/jobs/job-1/files/preview.wav',
      },
    });
    expect(noAudio.deliveredIsClone).toBe(false);
    expect(noAudio.deliveredVoiceUrl).toBeUndefined();
    expect(noAudio.showSeparatePreviewWav).toBe(true);
    expect(noAudio.voiceModeMismatchNotice).toBeNull();
  });

  it('downgrades legacy cloned-preview URLs and unbacked native_host clonedWavUrl to preview audio', () => {
    const voiceTrackAsset = {
      id: 'vt-1',
      jobId: 'job-1',
      role: 'voice_track' as const,
      filename: 'voice.m4a',
      relPath: 'project/assets/voice.m4a',
      mime: 'audio/mp4',
      sizeBytes: 100,
      url: '/api/jobs/job-1/files/project/assets/voice.m4a',
      createdAt: '2026-12-20T00:00:00.000Z',
    };

    const previewInCloned = resolveDeliveredVoiceInfo({
      voiceMode: 'clone_narration',
      assets: [voiceTrackAsset],
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/inputs/cloned-preview.wav?v=1',
      },
    });
    expect(previewInCloned.deliveredIsClone).toBe(false);
    expect(previewInCloned.deliveredVoiceUrl).toBeUndefined();
    expect(previewInCloned.previewVoiceUrl).toBe('/api/jobs/job-1/files/inputs/cloned-preview.wav?v=1');
    expect(previewInCloned.showSeparatePreviewWav).toBe(true);

    const hashedPreviewWithOwnPreview = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/inputs/cloned-preview-deadbeef.wav',
        previewWavUrl: '/api/jobs/job-1/files/inputs/other-preview.wav',
      },
    });
    expect(hashedPreviewWithOwnPreview.deliveredIsClone).toBe(false);
    expect(hashedPreviewWithOwnPreview.deliveredVoiceUrl).toBeUndefined();
    expect(hashedPreviewWithOwnPreview.previewVoiceUrl).toBe('/api/jobs/job-1/files/inputs/other-preview.wav');

    const unbackedNative = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      assets: [],
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/project/assets/voice.m4a',
      },
    });
    expect(unbackedNative.deliveredIsClone).toBe(false);
    expect(unbackedNative.deliveredVoiceUrl).toBeUndefined();
    expect(unbackedNative.previewVoiceUrl).toBe('/api/jobs/job-1/files/project/assets/voice.m4a');
    expect(unbackedNative.showSeparatePreviewWav).toBe(true);

    const backedByAsset = resolveDeliveredVoiceInfo({
      voiceMode: 'native_host',
      assets: [voiceTrackAsset],
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/project/assets/voice.m4a',
      },
    });
    expect(backedByAsset.deliveredIsClone).toBe(true);
    expect(backedByAsset.deliveredVoiceUrl).toBe('/api/jobs/job-1/files/project/assets/voice.m4a');

    const legacyCloneMode = resolveDeliveredVoiceInfo({
      voiceMode: 'clone_narration',
      assets: [],
      result: {
        clonedWavUrl: '/api/jobs/job-1/files/project/assets/voice.m4a',
      },
    });
    expect(legacyCloneMode.deliveredIsClone).toBe(true);
    expect(legacyCloneMode.deliveredVoiceUrl).toBe('/api/jobs/job-1/files/project/assets/voice.m4a');
  });
});

describe('getCloseStudioConfirmMessage', () => {
  it('warns that closing stops Studio and interrupts unfinished exports or unsaved edits', () => {
    const inlineMsg = getCloseStudioConfirmMessage(false);
    expect(inlineMsg).toContain('停止');
    expect(inlineMsg).toContain('未完成的导出');
    expect(inlineMsg).not.toContain('外部标签页');

    const externalMsg = getCloseStudioConfirmMessage(true);
    expect(externalMsg).toContain('外部标签页');
    expect(externalMsg).toContain('未完成的导出');
  });
});

describe('isSafeHttpUrl', () => {
  it('allows only http and https URLs', () => {
    expect(isSafeHttpUrl('http://127.0.0.1:4173/studio')).toBe(true);
    expect(isSafeHttpUrl('https://popost.ai/workspace')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);
    expect(isSafeHttpUrl('not a url')).toBe(false);
  });
});

describe('formatEstimatePrice', () => {
  it('never stamps yen sign when currency is non-CNY or missing', () => {
    expect(formatEstimatePrice(12.345, 'CNY')).toBe('¥12.35');
    expect(formatEstimatePrice(4.5, 'USD')).toBe('USD 4.50');
    expect(formatEstimatePrice(4.5, null)).toBe('4.50 (币种未知)');
    expect(formatEstimatePrice(null, 'CNY')).toBe('待计费');
    expect(formatEstimatePrice(Number.NaN, 'CNY', '按量计费')).toBe('按量计费');
  });
});

describe('normalizeModelPickerState', () => {
  it('distinguishes empty, known option, and custom model IDs', () => {
    const opts = ['model-a', 'model-b'];
    expect(normalizeModelPickerState(opts, '')).toEqual({
      selectValue: '',
      isCustom: false,
      hasCurrentInOptions: false,
    });
    expect(normalizeModelPickerState(opts, 'model-a')).toEqual({
      selectValue: 'model-a',
      isCustom: false,
      hasCurrentInOptions: true,
    });
    expect(normalizeModelPickerState(opts, 'custom-org/model-x')).toEqual({
      selectValue: CUSTOM_MODEL_OPTION,
      isCustom: true,
      hasCurrentInOptions: false,
    });
  });
});

describe('fetchJobsUpToCount', () => {
  it('pages in <=200 chunks until reaching targetCount beyond 200', async () => {
    const allJobs = Array.from({ length: 320 }, (_, i) => makeJob({ id: `job-${i}` }));
    const calls: Array<{ limit: number; offset: number }> = [];
    const listJobs = async (params: { limit: number; offset: number }) => {
      calls.push(params);
      const clampedLimit = Math.min(JOBS_API_MAX_LIMIT, params.limit);
      return {
        jobs: allJobs.slice(params.offset, params.offset + clampedLimit),
        total: allJobs.length,
      };
    };

    const result = await fetchJobsUpToCount(listJobs, 260);
    expect(calls).toEqual([
      { limit: 200, offset: 0 },
      { limit: 60, offset: 200 },
    ]);
    expect(result.total).toBe(320);
    expect(result.jobs).toHaveLength(260);
    expect(result.jobs[0]?.id).toBe('job-0');
    expect(result.jobs[259]?.id).toBe('job-259');
  });

  it('handles server clamps below 200, deduplicates overlapping rows, and stops at total or empty page', async () => {
    const allJobs = Array.from({ length: 250 }, (_, i) => makeJob({ id: `job-${i}` }));
    const calls: Array<{ limit: number; offset: number }> = [];
    const clampedRes = await fetchJobsUpToCount(
      async (params) => {
        calls.push(params);
        const clamped = Math.min(100, params.limit);
        return {
          jobs: allJobs.slice(params.offset, params.offset + clamped),
          total: allJobs.length,
        };
      },
      260,
    );
    expect(calls).toEqual([
      { limit: 200, offset: 0 },
      { limit: 160, offset: 100 },
      { limit: 60, offset: 200 },
    ]);
    expect(clampedRes.jobs).toHaveLength(250);
    expect(clampedRes.total).toBe(250);

    const dupRes = await fetchJobsUpToCount(
      async ({ offset }) => ({
        jobs: offset === 0 ? [makeJob({ id: 'a' }), makeJob({ id: 'b' })] : [makeJob({ id: 'b' })],
        total: 3,
      }),
      3,
    );
    expect(dupRes.jobs.map((j) => j.id)).toEqual(['a', 'b']);

    const emptyRes = await fetchJobsUpToCount(async () => ({ jobs: [], total: 0 }), 50);
    expect(emptyRes).toEqual({ jobs: [], total: 0 });
  });
});

describe('buildAssetReplaceConfirmMessage', () => {
  const refVideoAsset = {
    id: 'vid-1',
    jobId: 'job-1',
    role: 'ref_video' as const,
    filename: 'ref.mp4',
    relPath: 'inputs/ref.mp4',
    mime: 'video/mp4',
    sizeBytes: 1024,
    url: '/api/jobs/job-1/files/inputs/ref.mp4',
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const personAsset = {
    id: 'img-1',
    jobId: 'job-1',
    role: 'person_image' as const,
    filename: 'person.png',
    relPath: 'inputs/person.png',
    mime: 'image/png',
    sizeBytes: 1024,
    url: '/api/jobs/job-1/files/inputs/person.png',
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  const audioAsset = {
    id: 'aud-1',
    jobId: 'job-1',
    role: 'ref_audio' as const,
    filename: 'voice.wav',
    relPath: 'inputs/voice.wav',
    mime: 'audio/wav',
    sizeBytes: 1024,
    url: '/api/jobs/job-1/files/inputs/voice.wav',
    createdAt: '2026-12-20T00:00:00.000Z',
  };

  it('appends default-range overwrite note for ref_video when trimDirty even without deliverables', () => {
    const planOnlyJob = makeJob({ plan: makePlan(), assets: [refVideoAsset] });
    const withTrim = buildAssetReplaceConfirmMessage(planOnlyJob, 'ref_video', true);
    expect(withTrim).toContain('新视频的默认区间覆盖');
    expect(buildAssetReplaceConfirmMessage(planOnlyJob, 'ref_video', false)).toBe(
      getAssetReplaceConfirmMessage(planOnlyJob, 'ref_video'),
    );
  });

  it('appends trim-discard note for person_image/ref_audio whenever trimDirty && hasDeliverables', () => {
    const completedNoPlan = makeJob({
      status: 'completed',
      plan: null,
      assets: [personAsset, audioAsset],
      result: { outputMp4Url: '/api/jobs/job-1/files/final.mp4' },
    });
    expect(buildAssetReplaceConfirmMessage(completedNoPlan, 'person_image', true)).toContain(
      '当前未提交的裁切修改不会随本次上传保存',
    );
    expect(buildAssetReplaceConfirmMessage(completedNoPlan, 'ref_audio', true)).toContain(
      '当前未提交的裁切修改不会随本次上传保存',
    );

    const studioExportOnly = makeJob({
      status: 'failed',
      plan: makePlan(),
      assets: [personAsset, audioAsset],
      result: { studioExportAvailable: true },
    });
    expect(buildAssetReplaceConfirmMessage(studioExportOnly, 'person_image', true)).toContain(
      '当前未提交的裁切修改不会随本次上传保存',
    );

    const planOnly = makeJob({
      status: 'awaiting_confirm',
      plan: makePlan(),
      assets: [personAsset],
    });
    expect(buildAssetReplaceConfirmMessage(planOnly, 'person_image', true)).toBe(
      getAssetReplaceConfirmMessage(planOnly, 'person_image'),
    );
  });
});

describe('getStep3ActionConfirmMessage', () => {
  it('warns before startProduce/startAnalyze when studioModifiedAt exists and before reanalyze when plan exists', () => {
    const plainJob = makeJob({ plan: null, result: null });
    expect(getStep3ActionConfirmMessage('retry_produce', plainJob)).toBeNull();
    expect(getStep3ActionConfirmMessage('retry_analyze', plainJob)).toBeNull();
    expect(getStep3ActionConfirmMessage('reanalyze', plainJob)).toBeNull();

    const planJob = makeJob({ plan: makePlan(), result: null });
    expect(getStep3ActionConfirmMessage('retry_produce', planJob)).toBeNull();
    expect(getStep3ActionConfirmMessage('retry_analyze', planJob)).toContain('脚本方案');
    expect(getStep3ActionConfirmMessage('reanalyze', planJob)).toContain('脚本方案');

    const studioJob = makeJob({
      plan: makePlan(),
      result: { studioModifiedAt: '2026-12-21T08:00:00.000Z' },
    });
    expect(getStep3ActionConfirmMessage('retry_produce', studioJob)).toContain('Studio');
    expect(getStep3ActionConfirmMessage('retry_analyze', studioJob)).toContain('Studio');
    expect(getStep3ActionConfirmMessage('retry_analyze', studioJob)).toContain('脚本方案');
    expect(getStep3ActionConfirmMessage('reanalyze', studioJob)).toContain('Studio');
  });
});

describe('[S05] multi-segment gates and cost confirmation modal trigger', () => {
  it('requires multi-shot confirm modal only for >1 host segments or active secondary shots', () => {
    const singleHost = makePlan({
      referenceDurationSec: 12,
      hasSplitScreen: false,
      shots: [{ id: 'host-talk', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h' }],
    });
    expect(requiresMultiShotCostConfirm(singleHost)).toBe(false);

    const twoHosts = makePlan({
      referenceDurationSec: 24,
      hasSplitScreen: false,
      shots: [
        { id: 'host-seg-01', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h1', segmentIndex: 0 },
        { id: 'host-seg-02', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h2', segmentIndex: 1 },
      ],
    });
    expect(requiresMultiShotCostConfirm(twoHosts)).toBe(true);

    const withCutaway = makePlan({
      referenceDurationSec: 12,
      hasSplitScreen: false,
      shots: [
        { id: 'host-talk', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h' },
        { id: 'cutaway-01', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: 'c', splitStartSec: 2, splitEndSec: 5 },
      ],
    });
    expect(requiresMultiShotCostConfirm(withCutaway)).toBe(true);
  });

  it('allows 60s 4x15s plans and blocks >60s, >6 segments, or overlapping secondary windows', () => {
    const plan60 = makePlan({
      referenceDurationSec: 60,
      hasSplitScreen: true,
      shots: [0, 1, 2, 3].map((i) => ({
        id: `host-seg-0${i + 1}`,
        kind: 'host_talk' as const,
        seconds: 15,
        aspect: '9:16',
        prompt: 'h',
        segmentIndex: i,
      })),
    });
    const okGate = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'raw_original',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: plan60,
      rewriteWarningAcked: true,
      config: null,
      videoModel: 'v',
      ttsModel: '',
    });
    expect(okGate.planExceedsMaxClip).toBe(false);
    expect(okGate.blockers).toEqual([]);

    const plan61 = makePlan({
      ...plan60,
      referenceDurationSec: 61,
    });
    const blocked61 = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'raw_original',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: plan61,
      rewriteWarningAcked: true,
      config: null,
      videoModel: 'v',
      ttsModel: '',
    });
    expect(blocked61.planExceedsMaxClip).toBe(true);

    const overlapPlan = makePlan({
      referenceDurationSec: 20,
      hasSplitScreen: true,
      shots: [
        { id: 'host-seg-01', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h1' },
        { id: 'host-seg-02', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h2' },
        { id: 'b1', kind: 'broll', mode: 'overlay', seconds: 4, aspect: '9:16', prompt: 'b1', splitStartSec: 2, splitEndSec: 6 },
        { id: 's1', kind: 'split_screen', mode: 'split_screen', seconds: 4, aspect: '9:16', prompt: 's1', splitStartSec: 5, splitEndSec: 9 },
      ],
    });
    expect(validateSecondaryWindows(overlapPlan).length).toBeGreaterThan(0);
    expect(computeSecondaryShotDuration(2, 14, 15)).toBe(13);

    const tooLongWin = makePlan({
      referenceDurationSec: 25,
      hasSplitScreen: true,
      shots: [
        { id: 'host-seg-01', kind: 'host_talk', seconds: 13, aspect: '9:16', prompt: 'h1' },
        { id: 'host-seg-02', kind: 'host_talk', seconds: 12, aspect: '9:16', prompt: 'h2' },
        { id: 'b1', kind: 'broll', mode: 'overlay', seconds: 15, aspect: '9:16', prompt: 'b1', splitStartSec: 1, splitEndSec: 18 },
      ],
    });
    expect(validateSecondaryWindows(tooLongWin).some((e) => e.includes('单段上限'))).toBe(true);

    const noHost = makePlan({
      referenceDurationSec: 10,
      hasSplitScreen: false,
      shots: [],
    });
    const noHostGate = computeConfirmBlockers({
      hasPersonImage: false,
      hasAnchorAsset: false,
      anchorStrategy: 'raw_original',
      voiceMode: 'native_host',
      hasRefAudio: false,
      plan: noHost,
      rewriteWarningAcked: true,
      config: null,
      videoModel: 'v',
      ttsModel: '',
    });
    expect(noHostGate.missingHostShot).toBe(true);
    expect(noHostGate.planExceedsMaxClip).toBe(false);
    expect(noHostGate.blockers.some((b) => b.includes('host_talk'))).toBe(true);
  });
});
