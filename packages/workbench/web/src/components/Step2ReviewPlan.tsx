import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnchorStrategy, GroupedModels, JobRecord, VoiceMode } from '../../../shared/types.ts';
import { api, buildModelOptions, type BeatWithMeta, type PlanWithMeta, withCacheBuster } from '../api.ts';

const WIDE_CHAR_RE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303f}\u{3040}-\u{30ff}\u{3100}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}\u{fe30}-\u{fe4f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f300}-\u{1faff}\u{20000}-\u{3134f}]/u;

function unmarkCaptionText(line: string): string {
  const chars = Array.from(line.trim());
  const runs: [number, number][] = [];
  chars.forEach((c, i) => {
    if (c !== '*') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  });
  const paired = runs.slice(0, runs.length - (runs.length % 2));
  if (paired.length === 0) return chars.join('');
  const drop = new Set<number>();
  for (const [a, b] of paired) {
    for (let j = a; j < b; j++) drop.add(j);
  }
  return chars
    .filter((_c, i) => !drop.has(i))
    .join('')
    .trim();
}

export function getBeatCapacityStatus(beat: BeatWithMeta): { charCount: number; isOver: boolean; summary: string } {
  const visible = unmarkCaptionText(beat.newText);
  const chars = Array.from(visible);
  const charCount = chars.length;

  const hasDual =
    typeof beat.maxCjk === 'number' &&
    beat.maxCjk > 0 &&
    typeof beat.maxLatin === 'number' &&
    beat.maxLatin > 0;

  if (hasDual) {
    let wide = 0;
    for (const ch of chars) {
      if (WIDE_CHAR_RE.test(ch)) wide += 1;
    }
    const narrow = charCount - wide;
    const usage = (wide ? wide / beat.maxCjk! : 0) + (narrow ? narrow / beat.maxLatin! : 0);
    const pct = Math.round(usage * 100);
    const isOver = charCount > 0 && usage > 1 + 1e-9;
    return {
      charCount,
      isOver,
      summary: `${charCount} 字 · 占宽 ${pct}%（中文上限 ${beat.maxCjk} / 拉丁上限 ${beat.maxLatin}${isOver ? '，已超容' : ''}）`,
    };
  }

  const hasMax = typeof beat.maxChars === 'number' && beat.maxChars > 0;
  const isOver = hasMax && charCount > (beat.maxChars as number);
  return {
    charCount,
    isOver,
    summary: hasMax
      ? `${charCount} / ${beat.maxChars} 字${isOver ? `（超出 ${charCount - (beat.maxChars as number)} 字）` : ''}`
      : `${charCount} 字`,
  };
}

interface Props {
  job: JobRecord;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  registerBeforeLeave?: (fn: (() => Promise<boolean>) | null) => void;
}

function getPlanFingerprint(plan: PlanWithMeta | null): string {
  if (!plan) return '';
  if (plan.planVersion) return `v:${plan.planVersion}`;
  // Exclude anchorPrompt from fallback fingerprint so regenerateAnchor (which only updates anchorPrompt)
  // never clobbers unsaved local beat edits when planVersion is absent.
  return `json:${JSON.stringify({
    referenceDurationSec: plan.referenceDurationSec,
    shotCount: plan.shotCount,
    hasSplitScreen: plan.hasSplitScreen,
    splitStartSec: plan.splitStartSec ?? null,
    splitEndSec: plan.splitEndSec ?? null,
    canvasWidth: plan.canvasWidth ?? null,
    canvasHeight: plan.canvasHeight ?? null,
    aspect: plan.aspect ?? null,
    maxClipSec: plan.maxClipSec ?? null,
    rewriteWarning: plan.rewriteWarning ?? null,
    beats: plan.beats.map((b) => [
      b.index,
      b.startSec,
      b.endSec,
      b.originalText,
      b.newText,
      b.maxChars ?? null,
      b.maxCjk ?? null,
      b.maxLatin ?? null,
    ]),
    shots: plan.shots.map((s) => [
      s.id,
      s.kind,
      s.seconds,
      s.aspect,
      s.prompt,
      s.splitStartSec ?? null,
      s.splitEndSec ?? null,
    ]),
  })}`;
}

export function Step2ReviewPlan({ job, models, onJobUpdated, onError, registerBeforeLeave }: Props) {
  const serverPlan = job.plan as PlanWithMeta | null;

  const [plan, setPlan] = useState<PlanWithMeta | null>(serverPlan);
  const [isDirty, setIsDirty] = useState(false);
  const [voiceModeDirty, setVoiceModeDirty] = useState(false);
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(job.voiceMode);
  const [anchorStrategy, setAnchorStrategy] = useState<AnchorStrategy>(job.anchorStrategy);
  const [imageModel, setImageModel] = useState(job.models.image);
  const [saving, setSaving] = useState(false);
  const [regenLoading, setRegenLoading] = useState(false);
  const [producing, setProducing] = useState(false);

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
  const hasPersonImage = Boolean(job.assets?.some((a) => a.role === 'person_image'));
  const hasRefAudio = Boolean(job.assets?.some((a) => a.role === 'ref_audio'));
  const anchorAsset = job.assets?.find((a) => a.role === 'anchor_image');
  const anchorPreviewSrc = withCacheBuster(
    job.result?.anchorImageUrl ?? anchorAsset?.url,
    anchorAsset?.createdAt ?? job.updatedAt,
  );
  const missingCloneAudio = voiceMode === 'clone_narration' && !hasRefAudio;

  const lastServerFpRef = useRef<string>(getPlanFingerprint(serverPlan));
  const anchorStrategyDirtyRef = useRef(false);
  const imageModelDirtyRef = useRef(false);
  const voiceModeDirtyRef = useRef(false);
  const lastSavedVoiceModeRef = useRef<VoiceMode>(job.voiceMode);
  const pendingSaveCountRef = useRef(0);
  const pendingVoiceModeSavesRef = useRef(0);
  const inFlightRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const planRef = useRef<PlanWithMeta | null>(plan);
  const isDirtyRef = useRef(isDirty);
  const voiceModeRef = useRef<VoiceMode>(voiceMode);
  const anchorStrategyRef = useRef<AnchorStrategy>(anchorStrategy);
  const imageModelRef = useRef<string>(imageModel);
  const isLockedRef = useRef(isLocked);
  const regenLoadingRef = useRef(regenLoading);
  const producingRef = useRef(producing);
  const jobIdRef = useRef(job.id);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onErrorRef = useRef(onError);

  planRef.current = plan;
  isDirtyRef.current = isDirty;
  voiceModeRef.current = voiceMode;
  anchorStrategyRef.current = anchorStrategy;
  imageModelRef.current = imageModel;
  isLockedRef.current = isLocked;
  regenLoadingRef.current = regenLoading;
  producingRef.current = producing;
  jobIdRef.current = job.id;
  onJobUpdatedRef.current = onJobUpdated;
  onErrorRef.current = onError;

  // Sync whenever a NEW server plan arrives (e.g. after re-analyze or ref_video replacement),
  // while preserving unsaved local edits when unrelated updates (like anchor regen) arrive.
  useEffect(() => {
    const nextFp = getPlanFingerprint(serverPlan);
    if (nextFp !== lastServerFpRef.current) {
      lastServerFpRef.current = nextFp;
      setPlan(serverPlan);
      setIsDirty(false);
    }
  }, [serverPlan]);

  useEffect(() => {
    lastSavedVoiceModeRef.current = job.voiceMode;
    if (!voiceModeDirtyRef.current && pendingVoiceModeSavesRef.current === 0) {
      setVoiceMode(job.voiceMode);
    }
  }, [job.voiceMode]);

  useEffect(() => {
    if (!anchorStrategyDirtyRef.current) {
      setAnchorStrategy(job.anchorStrategy);
    }
  }, [job.anchorStrategy]);

  useEffect(() => {
    if (!imageModelDirtyRef.current) {
      setImageModel(job.models.image);
    }
  }, [job.models.image]);

  useEffect(() => {
    if ((!isDirty && !voiceModeDirty) || isLocked) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty, voiceModeDirty, isLocked]);

  const savePlanInternal = useCallback(
    async (
      overrideVoiceMode?: VoiceMode,
      pass = 0,
      opts?: { allowDuringProduce?: boolean },
    ): Promise<boolean> => {
      const next = inFlightRef.current
        .catch(() => true)
        .then(async (): Promise<boolean> => {
          const currentPlan = planRef.current;
          if (!currentPlan || isLockedRef.current) return true;
          if (regenLoadingRef.current || (!opts?.allowDuringProduce && producingRef.current)) {
            onErrorRef.current('正在重抽定妆照或提交生成，请稍后再保存');
            return false;
          }
          const nextVoiceMode = overrideVoiceMode ?? voiceModeRef.current;
          const isVoiceModeSave = overrideVoiceMode !== undefined;
          pendingSaveCountRef.current += 1;
          if (isVoiceModeSave) pendingVoiceModeSavesRef.current += 1;
          setSaving(true);
          onErrorRef.current('');
          try {
            const res = await api.savePlan(jobIdRef.current, currentPlan, nextVoiceMode);
            const savedPlan = (res.job?.plan ?? currentPlan) as PlanWithMeta;
            lastServerFpRef.current = getPlanFingerprint(savedPlan);
            lastSavedVoiceModeRef.current = res.job?.voiceMode ?? nextVoiceMode;
            if (planRef.current === currentPlan) {
              setPlan(savedPlan);
              setIsDirty(false);
              isDirtyRef.current = false;
            }
            if (voiceModeRef.current === nextVoiceMode) {
              voiceModeDirtyRef.current = false;
              setVoiceModeDirty(false);
            }
            if (res.job) onJobUpdatedRef.current(res.job);
            return true;
          } catch (e) {
            onErrorRef.current(e instanceof Error ? e.message : String(e));
            return false;
          } finally {
            pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
            if (isVoiceModeSave) {
              pendingVoiceModeSavesRef.current = Math.max(0, pendingVoiceModeSavesRef.current - 1);
            }
            setSaving(pendingSaveCountRef.current > 0);
          }
        });
      inFlightRef.current = next;
      const ok = await next;
      if (overrideVoiceMode === undefined && ok && pass < 2 && isDirtyRef.current && !isLockedRef.current) {
        return savePlanInternal(undefined, pass + 1, opts);
      }
      if (overrideVoiceMode === undefined) {
        return ok && (isLockedRef.current || !isDirtyRef.current);
      }
      return ok;
    },
    [],
  );

  // Auto-save dirty plan edits before switching steps or jobs so edits are never silently discarded
  useEffect(() => {
    if (!registerBeforeLeave) return;
    registerBeforeLeave(async () => {
      if (isLockedRef.current || !planRef.current) return true;
      if (regenLoadingRef.current || producingRef.current) {
        onErrorRef.current('正在重抽定妆照或提交生成，请稍后再切换步骤');
        return false;
      }
      if (!isDirtyRef.current && !voiceModeDirtyRef.current && pendingSaveCountRef.current === 0) return true;
      if (pendingSaveCountRef.current > 0 && !isDirtyRef.current) {
        return inFlightRef.current.catch(() => false);
      }
      return savePlanInternal();
    });
    return () => registerBeforeLeave(null);
  }, [registerBeforeLeave, savePlanInternal]);

  const imageOptions = useMemo(() => buildModelOptions(models.image, models.all), [models.image, models.all]);

  if (!plan) {
    return (
      <div className="wb-card">
        <div className="wb-muted">请先在「① 素材与声音」中完成视频拆解与脚本生成。</div>
      </div>
    );
  }

  const updateBeat = (idx: number, newText: string) => {
    setPlan((prev) =>
      prev
        ? {
            ...prev,
            beats: prev.beats.map((b) => (b.index === idx ? { ...b, newText } : b)),
          }
        : prev,
    );
    setIsDirty(true);
  };

  const updateShotPrompt = (shotId: string, prompt: string) => {
    setPlan((prev) =>
      prev
        ? {
            ...prev,
            shots: prev.shots.map((s) => (s.id === shotId ? { ...s, prompt } : s)),
          }
        : prev,
    );
    setIsDirty(true);
  };

  const handleVoiceModeChange = async (nextMode: VoiceMode) => {
    if (isLocked || saving || regenLoading || producing || nextMode === voiceMode) return;
    const prevMode = lastSavedVoiceModeRef.current;
    voiceModeDirtyRef.current = true;
    setVoiceModeDirty(true);
    voiceModeRef.current = nextMode;
    setVoiceMode(nextMode);
    const ok = await savePlanInternal(nextMode);
    if (!ok && voiceModeRef.current === nextMode) {
      voiceModeDirtyRef.current = false;
      setVoiceModeDirty(false);
      voiceModeRef.current = prevMode;
      setVoiceMode(prevMode);
    }
  };

  const handleRegenAnchor = async () => {
    if (!hasPersonImage || regenLoadingRef.current || producingRef.current || saving || isLocked) return;
    const submittedStrategy = anchorStrategy;
    const submittedImageModel = imageModel;
    regenLoadingRef.current = true;
    setRegenLoading(true);
    onError('');
    try {
      const res = await api.regenerateAnchor(job.id, {
        prompt: plan.anchorPrompt,
        strategy: submittedStrategy,
        imageModel: submittedImageModel,
      });
      if (anchorStrategyRef.current === submittedStrategy) {
        anchorStrategyDirtyRef.current = false;
      }
      if (imageModelRef.current === submittedImageModel) {
        imageModelDirtyRef.current = false;
      }
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      regenLoadingRef.current = false;
      setRegenLoading(false);
    }
  };

  const maxClipSec = plan.maxClipSec ?? 15;
  const hostShot = plan.shots.find((s) => s.kind === 'host_talk');
  const planExceedsMaxClip =
    (Number.isFinite(plan.referenceDurationSec) && plan.referenceDurationSec > maxClipSec) ||
    Boolean(hostShot && hostShot.seconds > maxClipSec);
  const emptyCloneBeats =
    voiceMode === 'clone_narration' && !plan.beats.some((b) => b.newText.trim().length > 0);
  const overLimitBeats = plan.beats.filter((b) => getBeatCapacityStatus(b).isOver);
  const confirmBlocked =
    missingCloneAudio || overLimitBeats.length > 0 || planExceedsMaxClip || emptyCloneBeats;
  const confirmBlockedTitle = missingCloneAudio
    ? '克隆旁白模式需先上传参考人声'
    : planExceedsMaxClip
      ? `片段时长超过单段上限 ${maxClipSec}s，请返回第 1 步缩短裁切区间后重新拆解`
      : emptyCloneBeats
        ? '克隆旁白模式至少需要 1 条非空字幕台词'
        : overLimitBeats.length > 0
          ? `有 ${overLimitBeats.length} 句文案超出字数上限，请先精简标红句子`
          : undefined;
  const editableShots = plan.shots;

  const handleConfirmProduce = async () => {
    if (confirmBlocked || isLocked || saving || regenLoadingRef.current || producingRef.current) return;
    producingRef.current = true;
    setProducing(true);
    onError('');
    try {
      const saved = await savePlanInternal(undefined, 0, { allowDuringProduce: true });
      if (!saved) return;
      const res = await api.startProduce(job.id);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      producingRef.current = false;
      setProducing(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {plan.rewriteWarning && (
        <div className="wb-alert-warn">
          <strong>文案自动改编回退提示：</strong>
          {plan.rewriteWarning}
        </div>
      )}

      {isDirty && !isLocked && (
        <div className="wb-alert-warn wb-alert-dismissible">
          <span>当前文案或提示词存在未保存修改（切换步骤时将自动保存，也可手动点击「保存修改」）。</span>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => void savePlanInternal()}
            disabled={saving || regenLoading || producing}
          >
            {saving ? '保存中...' : '立即保存'}
          </button>
        </div>
      )}

      <div className="wb-card">
        <div className="wb-card-title">
          <div className="wb-row">
            <span>逐句卡点新文案（共 {plan.beats.length} 句 · {plan.shotCount} 镜头）</span>
            {plan.canvasWidth && plan.canvasHeight && (
              <span className="wb-badge wb-badge-muted">
                {plan.canvasWidth}×{plan.canvasHeight}
                {plan.aspect ? ` (${plan.aspect})` : ''}
              </span>
            )}
            {isDirty && <span className="wb-badge wb-badge-warn">未保存</span>}
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => void savePlanInternal()}
            disabled={saving || regenLoading || producing || isLocked}
          >
            {saving ? '保存中...' : '保存修改'}
          </button>
        </div>

        {overLimitBeats.length > 0 && (
          <div className="wb-alert-err" role="alert">
            有 {overLimitBeats.length} 句新文案超出单句字数上限，服务端将拦截付费生视频，请先精简标红句子。
          </div>
        )}
        {planExceedsMaxClip && (
          <div className="wb-alert-err" role="alert">
            当前方案时长（{Math.max(plan.referenceDurationSec, hostShot?.seconds ?? 0).toFixed(1)}s）超过单段上限 {maxClipSec}s，请返回「① 素材与克隆试听」缩短裁切区间后重新拆解。
          </div>
        )}
        {emptyCloneBeats && (
          <div className="wb-alert-err" role="alert">
            克隆旁白模式至少需要 1 条非空字幕台词，请补充文案后再提交生成。
          </div>
        )}

        <div className="wb-beat-table">
          {plan.beats.map((b) => {
            const capStatus = getBeatCapacityStatus(b);
            const isOver = capStatus.isOver;

            return (
              <div className="wb-beat-row" key={b.index}>
                <span className="wb-muted" style={{ fontFamily: 'var(--font-mono)' }}>
                  {b.startSec.toFixed(1)}-{b.endSec.toFixed(1)}s
                </span>
                <span className="wb-muted" title={b.originalText}>
                  {b.originalText}
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <textarea
                    className={`wb-textarea wb-beat-textarea ${isOver ? 'wb-input-err' : ''}`}
                    aria-label={`第 ${b.index + 1} 句新文案（${b.startSec.toFixed(1)}-${b.endSec.toFixed(1)}s）`}
                    rows={2}
                    value={b.newText}
                    disabled={isLocked}
                    onChange={(e) => updateBeat(b.index, e.target.value)}
                  />
                  <div className="wb-char-meta">
                    <span className={isOver ? 'wb-char-over' : 'wb-muted'}>{capStatus.summary}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {editableShots.length > 0 && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>分镜画面提示词（共 {editableShots.length} 镜）</span>
          </div>
          {editableShots.map((shot) => {
            const shotLabel =
              shot.kind === 'host_talk'
                ? '主口播镜头'
                : shot.kind === 'split_screen'
                  ? '分屏镜头'
                  : 'B-roll 镜头';
            const splitRange =
              typeof shot.splitStartSec === 'number' &&
              Number.isFinite(shot.splitStartSec) &&
              typeof shot.splitEndSec === 'number' &&
              Number.isFinite(shot.splitEndSec)
                ? ` · 分屏区间 ${shot.splitStartSec.toFixed(1)}-${shot.splitEndSec.toFixed(1)}s`
                : '';
            const inputId = `step2-shot-${shot.id}`;
            return (
              <div className="wb-field" key={shot.id}>
                <label className="wb-label" htmlFor={inputId}>
                  {shot.id} · {shotLabel} · {shot.seconds.toFixed(1)}s · {shot.aspect}
                  {splitRange}
                </label>
                <textarea
                  id={inputId}
                  className="wb-textarea"
                  value={shot.prompt}
                  disabled={isLocked}
                  onChange={(e) => updateShotPrompt(shot.id, e.target.value)}
                  placeholder={`编辑该${shotLabel}的画面生成提示词`}
                />
              </div>
            );
          })}
        </div>
      )}

      <div className="wb-card">
        <div className="wb-card-title">
          <span>人物定妆照核对与重抽（确认满意后再生成视频）</span>
          {!hasPersonImage && <span className="wb-badge wb-badge-muted">未上传人物图</span>}
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-image-model">
              生图模型
            </label>
            <input
              id="step2-image-model"
              className="wb-input"
              list="step2-image-models"
              value={imageModel}
              disabled={isLocked}
              onChange={(e) => {
                imageModelDirtyRef.current = true;
                setImageModel(e.target.value);
              }}
              placeholder="从模型列表选择或输入生图模型 ID"
            />
            <datalist id="step2-image-models">
              {imageOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step2-anchor-strategy">
              保真策略
            </label>
            <select
              id="step2-anchor-strategy"
              className="wb-select"
              value={anchorStrategy}
              disabled={isLocked}
              onChange={(e) => {
                anchorStrategyDirtyRef.current = true;
                setAnchorStrategy(e.target.value as AnchorStrategy);
              }}
            >
              <option value="faithful_bg">高保真换背景（锁五官/墨镜）</option>
              <option value="creative">创意重绘</option>
              <option value="raw_original">直接用原图当首帧</option>
            </select>
          </div>
        </div>

        <div className="wb-field">
          <label className="wb-label" htmlFor="step2-anchor-prompt">
            定妆照提示词
          </label>
          <textarea
            id="step2-anchor-prompt"
            className="wb-textarea"
            value={plan.anchorPrompt}
            disabled={isLocked}
            onChange={(e) => {
              setPlan((prev) => (prev ? { ...prev, anchorPrompt: e.target.value } : prev));
              setIsDirty(true);
            }}
          />
        </div>

        {anchorPreviewSrc && (
          <div className="wb-field">
            <span className="wb-label">当前定妆照预览</span>
            <img className="wb-thumb-preview" src={anchorPreviewSrc} alt="当前人物定妆照" />
          </div>
        )}

        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <span className="wb-muted">
            {hasPersonImage
              ? '可在右侧预览面板实时放大查看当前定妆照效果'
              : '未上传人物参考图，无法重抽定妆照（请先在步骤①上传人物图）'}
          </span>
          <button
            type="button"
            className="wb-btn"
            onClick={() => void handleRegenAnchor()}
            disabled={!hasPersonImage || regenLoading || saving || producing || isLocked}
            title={!hasPersonImage ? '请先在第一步上传人物参考图后再生成定妆照' : undefined}
          >
            {regenLoading ? '重抽定妆照中...' : '重新生成定妆照'}
          </button>
        </div>
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>配音模式 &amp; MaaS 生视频预估费用</span>
          {job.estimate && (
            <span className="wb-badge wb-badge-warn">
              {job.estimate.totalCny !== null ? `预估合计 ¥${job.estimate.totalCny.toFixed(2)}` : '按平台实时单价计费'}
            </span>
          )}
        </div>

        <div className="wb-radio-group">
          <label className={`wb-radio-card ${voiceMode === 'native_host' ? 'active' : ''}`}>
            <input
              type="radio"
              name={`voice-mode-${job.id}`}
              value="native_host"
              checked={voiceMode === 'native_host'}
              disabled={isLocked || saving || regenLoading || producing}
              onChange={() => void handleVoiceModeChange('native_host')}
            />
            <span>真人口播模式（视频模型原生音画同步）</span>
          </label>
          <label className={`wb-radio-card ${voiceMode === 'clone_narration' ? 'active' : ''}`}>
            <input
              type="radio"
              name={`voice-mode-${job.id}`}
              value="clone_narration"
              checked={voiceMode === 'clone_narration'}
              disabled={isLocked || saving || regenLoading || producing}
              onChange={() => void handleVoiceModeChange('clone_narration')}
            />
            <span>克隆旁白模式（全程用克隆声音配音）</span>
          </label>
        </div>

        {missingCloneAudio && (
          <div className="wb-alert-warn">
            克隆旁白模式需要参考人声文件，请先回到「① 素材与克隆试听」上传参考干声后再启动生视频。
          </div>
        )}

        {job.estimate && (
          <>
            {job.estimate.items.map((item, i) => (
              <div key={i} className="wb-row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                <span>
                  {item.label} · {item.model} ({item.detail})
                </span>
                <span>{item.estimatedCny !== null ? `¥${item.estimatedCny.toFixed(2)}` : '待计费'}</span>
              </div>
            ))}
            {job.estimate.note && <div className="wb-muted">{job.estimate.note}</div>}
          </>
        )}

        <div className="wb-row" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            onClick={() => void handleConfirmProduce()}
            disabled={producing || saving || regenLoading || isLocked || confirmBlocked}
            title={confirmBlockedTitle}
          >
            {producing ? '提交中...' : '确认脚本与定妆照，一键生成成片'}
          </button>
        </div>
      </div>
    </div>
  );
}
