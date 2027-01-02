import { useEffect, useRef, useState } from 'react';
import { selectionContext, type BudgetSummary, type JobRecord, type JobStage, type JobStatus } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { getReanalyzeWarning } from '../hooks/useJobDraft.ts';
import { requiresMultiShotCostConfirm } from './Step2ReviewPlan.tsx';
import { useConfirmDialog } from './ConfirmDialog.tsx';

const STAGES: Array<{ id: JobStage; label: string }> = [
  { id: 'trim', label: '区间裁切' },
  { id: 'describe', label: '本地拆解 (OCR + ASR)' },
  { id: 'plan', label: 'LLM 改编脚本' },
  { id: 'anchor', label: '人物定妆照' },
  { id: 'video_gen', label: 'MaaS 并行生视频' },
  { id: 'speech_check', label: '分屏合成 & 口播质检' },
  { id: 'fill', label: '时间轴与字幕卡点' },
  { id: 'render', label: '渲染 MP4 与成片质检' },
];

const STAGE2_STAGES: ReadonlySet<JobStage> = new Set(['video_gen', 'speech_check', 'fill', 'render']);

const EDIT_STAGES: typeof STAGES = [
  { id: 'trim', label: '区间裁切' },
  { id: 'describe', label: '本地分析原视频' },
  { id: 'plan', label: '编辑指令与费用确认' },
  { id: 'video_gen', label: 'MaaS 原视频整段编辑' },
  { id: 'speech_check', label: '保留裁切原声' },
  { id: 'fill', label: '对齐时间轴' },
  { id: 'render', label: '渲染 MP4 与成片质检' },
];

const STATUS_BADGE: Record<JobStatus, { label: string; cls: string }> = {
  draft: { label: '草稿', cls: 'wb-badge-muted' },
  queued: { label: '排队中', cls: 'wb-badge-accent' },
  analyzing: { label: '拆解规划中', cls: 'wb-badge-accent' },
  awaiting_confirm: { label: '等待确认', cls: 'wb-badge-warn' },
  generating: { label: '生成视频中', cls: 'wb-badge-accent' },
  rendering: { label: '渲染中', cls: 'wb-badge-accent' },
  completed: { label: '生成完成', cls: 'wb-badge-muted' },
  failed: { label: '执行失败', cls: 'wb-badge-err' },
  cancelled: { label: '已取消', cls: 'wb-badge-warn' },
};

interface Props {
  job: JobRecord;
  onJobUpdated: (job: JobRecord) => void;
  onBudgetSummaryUpdated?: (summary: BudgetSummary) => void;
  onError: (msg: string) => void;
  onGoStep?: (step: 1 | 2 | 3 | 4) => void;
}

export function getStep3ActionConfirmMessage(
  action: 'retry_produce' | 'retry_analyze' | 'reanalyze',
  job: Pick<JobRecord, 'plan' | 'status' | 'result' | 'assets'>,
): string | null {
  const hasStudioMod = Boolean(job.result?.studioModifiedAt);
  if (action === 'retry_produce') {
    if (hasStudioMod) {
      return '检测到该任务已在 Popost Video Studio 中手动修改过，断点续跑/重新生成成片将覆盖 Studio 的手动修改。确定继续吗？';
    }
    return null;
  }
  const warning = getReanalyzeWarning(job);
  if ((action === 'reanalyze' || action === 'retry_analyze') && job.plan?.director?.mode === 'vision') {
    const modelLabel = job.plan.director.model?.trim() || '视觉模型';
    const actionLabel = action === 'retry_analyze' ? '重试拆解' : '重新拆解';
    const visionNotice = `注意：当前方案使用了付费视觉分析（${modelLabel}），此处${actionLabel}不会再次调用付费视觉模型，将切换为仅本地轨迹分析；如需保留或重跑付费视觉分析，请返回步骤 ① 重新勾选确认。`;
    return warning ? `${warning}\n\n${visionNotice}` : visionNotice;
  }
  return warning;
}

const STAGE_WAIT_HINTS: Partial<Record<JobStage, string>> = {
  describe: '本地 FFmpeg / OCR / ASR 拆解中，通常需要 20–60 秒（免费）',
  video_gen: '云端模型生成中，通常需要 5–12 分钟，请勿关闭本机服务',
  render: '本地高清合成与成片渲染中，通常需要 1–4 分钟',
};

function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

const CANCEL_RETRY_AFTER_MS = 15_000;

export function Step3Progress({ job, onJobUpdated, onBudgetSummaryUpdated, onError, onGoStep }: Props) {
  const [cancelling, setCancelling] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [cancelSentAtMs, setCancelSentAtMs] = useState<number | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [resolvingBudget, setResolvingBudget] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isRunning = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
  const runKey = isRunning ? `${job.id}:${job.status}:${job.stage}` : '';
  const [runStart, setRunStart] = useState<{ key: string; startedAtMs: number } | null>(() => {
    if (!isRunning) return null;
    const parsed = Date.parse(job.updatedAt);
    const now = Date.now();
    return {
      key: `${job.id}:${job.status}:${job.stage}`,
      startedAtMs: Number.isFinite(parsed) && parsed <= now ? parsed : now,
    };
  });
  const jobRef = useRef(job);
  const jobIdRef = useRef(job.id);
  const statusRef = useRef(job.status);
  const cancellingRef = useRef(false);
  const cancelPendingRef = useRef(false);
  const cancelSentAtMsRef = useRef<number | null>(null);
  const retryingRef = useRef(false);
  const reanalyzingRef = useRef(false);
  const resolvingBudgetRef = useRef(false);
  const confirmingActionRef = useRef(false);
  const confirmSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onBudgetSummaryUpdatedRef = useRef(onBudgetSummaryUpdated);
  const onErrorRef = useRef(onError);
  const confirmDialog = useConfirmDialog();
  jobRef.current = job;
  jobIdRef.current = job.id;
  statusRef.current = job.status;
  onJobUpdatedRef.current = onJobUpdated;
  onBudgetSummaryUpdatedRef.current = onBudgetSummaryUpdated;
  onErrorRef.current = onError;
  const isBusyRef = () =>
    cancellingRef.current || retryingRef.current || reanalyzingRef.current || resolvingBudgetRef.current || confirmingActionRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sourceEdit = job.anchorStrategy === 'source_edit';
  const isVisionDirector = job.plan?.director?.mode === 'vision';
  const visionDirectorModel = isVisionDirector ? job.plan?.director?.model?.trim() || '视觉模型' : '';
  const stages = sourceEdit ? EDIT_STAGES : STAGES;
  const activeIdx = stages.findIndex((s) => s.id === job.stage);
  const isFailed = job.status === 'failed';
  const isCancelled = job.status === 'cancelled';
  const canRetry = isFailed || isCancelled;
  const shouldRetryProduce = STAGE2_STAGES.has(job.stage) && Boolean(job.plan);
  const chooseEditMode = sourceEdit && !shouldRetryProduce;
  const reviewRetryCost = shouldRetryProduce && job.plan && (sourceEdit || requiresMultiShotCostConfirm(job.plan));
  const editTimedOut = sourceEdit && isFailed && job.stage === 'video_gen' && shouldRetryProduce
    && /Video job \S+ timed out after \d+s/i.test(job.errorMessage ?? '');
  const reviewRetryHint = editTimedOut ? '返回步骤②检查原任务' : sourceEdit ? '返回步骤②核对整段编辑费用后重试' : '返回步骤②核对生成费用后重试';
  const hasRefVideo = Boolean(job.assets?.some((a) => a.role === 'ref_video'));
  const hasPersonImage = Boolean(job.assets?.some((a) => a.role === 'person_image'));
  const hasRefAudio = Boolean(job.assets?.some((a) => a.role === 'ref_audio'));
  const missingCloneAudio = job.voiceMode === 'clone_narration' && !hasRefAudio;
  const actionBusy = cancelling || retrying || reanalyzing || resolvingBudget;
  const orphanedBudgetCount = job.result?.orphanedBudgetCount ?? 0;

  const handleResolveOrphanedBudget = async (resolution: 'released' | 'committed') => {
    if (isBusyRef() || isRunning || orphanedBudgetCount <= 0) return;
    const targetJobId = jobIdRef.current;
    const countAtStart = orphanedBudgetCount;
    const jobLabel = jobRef.current.title?.trim()
      ? `「${jobRef.current.title.trim()}」（${targetJobId}）`
      : targetJobId;
    const isRelease = resolution === 'released';
    const confirmSeq = ++confirmSeqRef.current;
    confirmingActionRef.current = true;
    let ok = false;
    try {
      ok = await confirmDialog({
        title: isRelease ? '确认释放中断预留额度？' : '确认记为已结算？',
        message: isRelease
          ? `任务${jobLabel}共有 ${countAtStart} 条中断待核对的计费预留。仅当您已在平台账单确认这些请求未实际扣费时才应释放额度，释放后将解锁本机预算占用。确定继续吗？`
          : `任务${jobLabel}共有 ${countAtStart} 条中断待核对的计费预留。核对平台账单后将其记为已结算，这些额度将继续计入已消耗预算且不可再释放。确定继续吗？`,
        confirmLabel: isRelease ? '确认未扣费并释放' : '确认记为已结算',
        cancelLabel: '取消',
        danger: isRelease,
      });
    } finally {
      if (confirmSeqRef.current === confirmSeq) {
        confirmingActionRef.current = false;
      }
    }
    if (
      !ok ||
      confirmSeqRef.current !== confirmSeq ||
      !mountedRef.current ||
      jobIdRef.current !== targetJobId ||
      isBusyRef() ||
      ['queued', 'analyzing', 'generating', 'rendering'].includes(statusRef.current) ||
      (jobRef.current.result?.orphanedBudgetCount ?? 0) <= 0
    ) {
      return;
    }
    resolvingBudgetRef.current = true;
    setResolvingBudget(true);
    onErrorRef.current('');
    try {
      const res = await api.resolveOrphanedBudget(targetJobId, resolution);
      if (!mountedRef.current || jobIdRef.current !== targetJobId) return;
      const nextSummary = res.globalBudgetSummary ?? res.budgetSummary;
      if (nextSummary) onBudgetSummaryUpdatedRef.current?.(nextSummary);
      if (res.job) onJobUpdatedRef.current(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === targetJobId) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (jobIdRef.current === targetJobId && confirmSeqRef.current === confirmSeq) {
        resolvingBudgetRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && confirmSeqRef.current === confirmSeq) {
        setResolvingBudget(false);
      }
    }
  };
  const statusBadge = editTimedOut
    ? { label: '等待超时', cls: 'wb-badge-warn' }
    : job.status === 'completed' && job.result?.quality?.status === 'needs_iteration'
    ? { label: '需修改', cls: 'wb-badge-err' }
    : STATUS_BADGE[job.status] ?? STATUS_BADGE.draft;

  useEffect(() => {
    confirmSeqRef.current += 1;
    cancellingRef.current = false;
    cancelPendingRef.current = false;
    cancelSentAtMsRef.current = null;
    retryingRef.current = false;
    reanalyzingRef.current = false;
    resolvingBudgetRef.current = false;
    confirmingActionRef.current = false;
    setCancelPending(false);
    setCancelSentAtMs(null);
    setCancelling(false);
    setRetrying(false);
    setReanalyzing(false);
    setResolvingBudget(false);
  }, [job.id]);

  useEffect(() => {
    if (!isRunning) {
      cancelPendingRef.current = false;
      cancelSentAtMsRef.current = null;
      setCancelPending(false);
      setCancelSentAtMs(null);
      setRunStart(null);
      return;
    }
    const now = Date.now();
    setNowMs(now);
    setRunStart((prev) => {
      if (prev && prev.key === runKey) return prev;
      const parsed = Date.parse(job.updatedAt);
      return {
        key: runKey,
        startedAtMs: Number.isFinite(parsed) && parsed <= now ? parsed : now,
      };
    });
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, runKey, job.updatedAt]);

  const elapsedSec =
    isRunning && runStart && runStart.key === runKey
      ? Math.max(0, Math.floor((nowMs - runStart.startedAtMs) / 1000))
      : 0;
  const completedCount =
    job.stage === 'done' && job.status === 'completed'
      ? stages.length
      : activeIdx >= 0
        ? activeIdx
        : 0;
  const progressPct = Math.round((completedCount / Math.max(1, stages.length)) * 100);

  const cancelTimedOut =
    isRunning &&
    cancelPending &&
    cancelSentAtMs !== null &&
    nowMs - cancelSentAtMs >= CANCEL_RETRY_AFTER_MS;

  const handleCancel = async () => {
    const isCancelRetry =
      cancelPendingRef.current &&
      cancelSentAtMsRef.current !== null &&
      Date.now() - cancelSentAtMsRef.current >= CANCEL_RETRY_AFTER_MS;
    if (isBusyRef() || (cancelPendingRef.current && !isCancelRetry)) return;
    const jobIdAtStart = jobRef.current.id;
    const confirmSeq = ++confirmSeqRef.current;
    if (!isCancelRetry && (jobRef.current.status === 'generating' || jobRef.current.status === 'rendering')) {
      confirmingActionRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: '确认取消当前任务？',
          message: '当前处于生成/渲染阶段，取消将尝试中止本机流程，但已提交到 MaaS 平台的远端任务仍可能继续计费。确定取消吗？',
          confirmLabel: '确认取消任务',
          cancelLabel: '继续等待',
          danger: true,
        });
      } finally {
        if (confirmSeqRef.current === confirmSeq) {
          confirmingActionRef.current = false;
        }
      }
      if (
        !ok ||
        confirmSeqRef.current !== confirmSeq ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        cancellingRef.current ||
        retryingRef.current ||
        reanalyzingRef.current ||
        cancelPendingRef.current ||
        !['queued', 'analyzing', 'generating', 'rendering'].includes(statusRef.current)
      ) {
        return;
      }
    }
    cancellingRef.current = true;
    cancelPendingRef.current = true;
    cancelSentAtMsRef.current = null;
    setCancelling(true);
    setCancelPending(true);
    setCancelSentAtMs(null);
    onError('');
    try {
      await api.cancelJob(jobIdAtStart);
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      const res = await api.getJob(jobIdAtStart);
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      onJobUpdatedRef.current(res.job);
      if (!['queued', 'analyzing', 'generating', 'rendering'].includes(res.job.status)) {
        cancelPendingRef.current = false;
        cancelSentAtMsRef.current = null;
        setCancelPending(false);
        setCancelSentAtMs(null);
      } else {
        const sentAt = Date.now();
        cancelSentAtMsRef.current = sentAt;
        setCancelSentAtMs(sentAt);
        setNowMs(sentAt);
      }
    } catch (e) {
      if (jobIdRef.current === jobIdAtStart) {
        cancelPendingRef.current = false;
        cancelSentAtMsRef.current = null;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        setCancelPending(false);
        setCancelSentAtMs(null);
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (confirmSeqRef.current === confirmSeq) {
        cancellingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart && confirmSeqRef.current === confirmSeq) {
        setCancelling(false);
      }
    }
  };

  const handleRetry = async () => {
    if (isBusyRef()) return;
    if (chooseEditMode) {
      if (onGoStep) onGoStep(1);
      else onError('请返回步骤①选择换人或普通编辑后重试。');
      return;
    }
    if (reviewRetryCost) {
      if (onGoStep) onGoStep(2);
      else onError('请' + reviewRetryHint);
      return;
    }
    const startJob = jobRef.current;
    const jobIdAtStart = startJob.id;
    const retryProduceAtStart = shouldRetryProduce;
    const reviewCostAtStart = Boolean(reviewRetryCost);
    const missingAudioAtStart = missingCloneAudio;
    const confirmMsg = getStep3ActionConfirmMessage(
      retryProduceAtStart ? 'retry_produce' : 'retry_analyze',
      startJob,
    );
    const confirmSeq = ++confirmSeqRef.current;
    if (confirmMsg) {
      confirmingActionRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: '确认重试？',
          message: confirmMsg,
          confirmLabel: '确认重试',
          cancelLabel: '取消',
          danger: true,
        });
      } finally {
        if (confirmSeqRef.current === confirmSeq) {
          confirmingActionRef.current = false;
        }
      }
      if (
        !ok ||
        confirmSeqRef.current !== confirmSeq ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        cancellingRef.current ||
        retryingRef.current ||
        reanalyzingRef.current ||
        (statusRef.current !== 'failed' && statusRef.current !== 'cancelled')
      ) {
        return;
      }
      const latest = jobRef.current;
      const latestShouldRetryProduce = STAGE2_STAGES.has(latest.stage) && Boolean(latest.plan);
      const latestSourceEdit = latest.anchorStrategy === 'source_edit';
      const latestChooseEditMode = latestSourceEdit && !latestShouldRetryProduce;
      const latestReviewRetryCost = Boolean(
        latestShouldRetryProduce && latest.plan && (latestSourceEdit || requiresMultiShotCostConfirm(latest.plan)),
      );
      const latestHasRefAudio = Boolean(latest.assets?.some((a) => a.role === 'ref_audio'));
      const latestMissingCloneAudio = latest.voiceMode === 'clone_narration' && !latestHasRefAudio;
      const latestConfirmMsg = getStep3ActionConfirmMessage(
        latestShouldRetryProduce ? 'retry_produce' : 'retry_analyze',
        latest,
      );
      if (
        latestChooseEditMode ||
        latestShouldRetryProduce !== retryProduceAtStart ||
        latestReviewRetryCost !== reviewCostAtStart ||
        (latestMissingCloneAudio && !missingAudioAtStart) ||
        (latestConfirmMsg && latestConfirmMsg !== confirmMsg)
      ) {
        onErrorRef.current('任务状态已变更，请核对最新状态后重新重试。');
        return;
      }
    }
    retryingRef.current = true;
    setRetrying(true);
    onError('');
    try {
      const res = retryProduceAtStart
        ? await api.startProduce(jobIdAtStart)
        : await api.startAnalyze(jobIdAtStart);
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) onJobUpdatedRef.current(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (confirmSeqRef.current === confirmSeq) {
        retryingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart && confirmSeqRef.current === confirmSeq) {
        setRetrying(false);
      }
    }
  };

  const handleReanalyze = async () => {
    if (isBusyRef()) return;
    const startJob = jobRef.current;
    const jobIdAtStart = startJob.id;
    const confirmMsg = getStep3ActionConfirmMessage('reanalyze', startJob);
    const contextAtStart = startJob.plan?.director ? selectionContext(startJob) : undefined;
    const visionModeAtStart = startJob.plan?.director?.mode ?? null;
    const visionModelAtStart = startJob.plan?.director?.model ?? null;
    const isVisionAtStart = visionModeAtStart === 'vision';
    const confirmSeq = ++confirmSeqRef.current;
    if (confirmMsg) {
      confirmingActionRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: isVisionAtStart ? '确认切换为仅本地重新拆解？' : '确认重新拆解？',
          message: confirmMsg,
          confirmLabel: isVisionAtStart ? '仅本地重新拆解' : '确认重新拆解',
          cancelLabel: '取消',
          danger: true,
        });
      } finally {
        if (confirmSeqRef.current === confirmSeq) {
          confirmingActionRef.current = false;
        }
      }
      if (
        !ok ||
        confirmSeqRef.current !== confirmSeq ||
        !mountedRef.current ||
        jobIdRef.current !== jobIdAtStart ||
        cancellingRef.current ||
        retryingRef.current ||
        reanalyzingRef.current ||
        (statusRef.current !== 'failed' && statusRef.current !== 'cancelled')
      ) {
        return;
      }
      const latest = jobRef.current;
      const latestConfirmMsg = getStep3ActionConfirmMessage('reanalyze', latest);
      if (
        (latestConfirmMsg && latestConfirmMsg !== confirmMsg) ||
        Boolean(latest.plan?.director) !== Boolean(startJob.plan?.director) ||
        (latest.plan?.director?.mode ?? null) !== visionModeAtStart ||
        (latest.plan?.director?.model ?? null) !== visionModelAtStart ||
        Boolean(latest.plan?.portraitEdit) !== Boolean(startJob.plan?.portraitEdit) ||
        (latest.plan?.director && contextAtStart !== undefined && selectionContext(latest) !== contextAtStart)
      ) {
        onErrorRef.current('任务状态已变更，请核对最新状态后重新发起拆解。');
        return;
      }
    }
    const latest = jobRef.current;
    reanalyzingRef.current = true;
    setReanalyzing(true);
    onError('');
    try {
      const res = await api.startAnalyze(
        jobIdAtStart,
        undefined,
        latest.plan?.portraitEdit,
        latest.plan?.director ? { context: selectionContext(latest) } : undefined,
      );
      if (!mountedRef.current || jobIdRef.current !== jobIdAtStart) return;
      if (res.job) onJobUpdatedRef.current(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === jobIdAtStart) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (confirmSeqRef.current === confirmSeq) {
        reanalyzingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === jobIdAtStart && confirmSeqRef.current === confirmSeq) {
        setReanalyzing(false);
      }
    }
  };

  return (
    <div className="wb-card">
      <div className="wb-card-title">
        <div className="wb-row">
          <span>流水线执行进度</span>
          <span className={`wb-badge ${statusBadge.cls}`}>{statusBadge.label}</span>
          {job.voiceMode === 'clone_narration' && (
            <span className="wb-badge wb-badge-muted">克隆旁白配音</span>
          )}
        </div>
        <div className="wb-row">
          {isRunning && (
            <button
              type="button"
              className="wb-btn wb-btn-danger wb-btn-sm"
              disabled={actionBusy || (cancelPending && !cancelTimedOut)}
              onClick={() => void handleCancel()}
            >
              {cancelTimedOut
                ? '重新发送取消请求'
                : cancelPending
                  ? '正在中止子进程...'
                  : '取消当前任务'}
            </button>
          )}
          {canRetry && (
            <>
              {job.plan && onGoStep && (!reviewRetryCost || missingCloneAudio) && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={actionBusy}
                  onClick={() => onGoStep(2)}
                >
                  {sourceEdit ? '返回②修改整段编辑指令' : '返回 ② 修改脚本'}
                </button>
              )}
              {shouldRetryProduce && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={actionBusy || !hasRefVideo || missingCloneAudio}
                  onClick={() => void handleReanalyze()}
                  title={
                    !hasRefVideo
                      ? '请先上传参考视频'
                      : missingCloneAudio
                        ? '克隆旁白模式需要先上传参考人声'
                        : isVisionDirector
                          ? '当前方案使用了付费视觉分析，此处重新拆解将切换为仅本地轨迹分析；如需保留付费视觉分析请返回步骤 ①'
                          : sourceEdit ? '重新分析原视频与目标图' : '重新本地拆解，不调用改写或生图模型'
                  }
                >
                  {reanalyzing ? '重新拆解中...' : isVisionDirector ? '重新拆解规划（仅本地）' : '重新拆解规划'}
                </button>
              )}
              <button
                type="button"
                className="wb-btn wb-btn-primary wb-btn-sm"
                disabled={actionBusy || (!chooseEditMode && !reviewRetryCost && ((!shouldRetryProduce && !hasRefVideo) || missingCloneAudio))}
                onClick={() => void handleRetry()}
                title={
                  missingCloneAudio
                    ? '克隆旁白模式需要先上传参考人声'
                    : !shouldRetryProduce && !hasRefVideo
                      ? '请先上传参考视频'
                      : reviewRetryCost
                        ? reviewRetryHint
                        : shouldRetryProduce
                          ? '从阶段二断点续跑生视频与渲染'
                          : '从阶段一重试拆解与规划'
                }
              >
                {retrying ? '启动中...' : chooseEditMode ? '返回步骤①选择编辑方式后重试' : editTimedOut ? reviewRetryHint : reviewRetryCost ? '返回步骤②确认费用后重试' : '断点续跑 / 重试'}
              </button>
            </>
          )}
          {job.status === 'awaiting_confirm' && onGoStep && (
            <button
              type="button"
              className="wb-btn wb-btn-primary wb-btn-sm"
              onClick={() => onGoStep(2)}
            >
              {sourceEdit ? '前往②核对编辑指令与费用' : '前往②核对脚本与定妆照'}
            </button>
          )}
        </div>
      </div>

      {cancelPending && isRunning && (
        <div className="wb-alert-warn" role="status">
          {cancelTimedOut
            ? '取消请求已发送超过 15 秒，任务仍在运行中。可能正在等待当前子进程或远端请求返回；可点击「重新发送取消请求」，若长时间无响应请刷新页面或检查本机服务日志。'
            : '正在中止子进程... 已发送取消请求，等待当前步骤安全退出并更新状态。'}
        </div>
      )}

      {job.errorMessage && (
        <div
          className={isCancelled || editTimedOut ? 'wb-alert-warn' : 'wb-alert-err'}
          role={isCancelled ? 'status' : 'alert'}
        >
          {editTimedOut ? <>
            平台可能仍在生成。保持素材、模型和指令不变，返回步骤②预检。仅在显示「使用缓存继续」时续查原任务。
            如果出现新报价，请先核对平台记录，避免重复付费。
            <details><summary>查看超时详情</summary>{job.errorMessage}</details>
          </> : job.errorMessage}
        </div>
      )}

      {job.status === 'queued' && !cancelPending && (
        <div className="wb-muted" role="status">
          任务排队中，等待当前执行任务完成后自动启动。
        </div>
      )}

      {orphanedBudgetCount > 0 && (
        <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span>
            检测到 <strong>{orphanedBudgetCount}</strong> 条中断待核对的计费预留（状态：待核销未决预留）。重试前请先核对平台账单，或手动解锁预算额度：
          </span>
          <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={actionBusy || isRunning}
              onClick={() => void handleResolveOrphanedBudget('committed')}
            >
              核对后记为已结算
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={actionBusy || isRunning}
              onClick={() => void handleResolveOrphanedBudget('released')}
            >
              确认未扣费并释放额度
            </button>
          </div>
        </div>
      )}

      {canRetry && missingCloneAudio && (
        <div className="wb-alert-warn" role="status">
          当前任务为「克隆旁白模式」，但未检测到参考人声文件，请返回「① 素材与克隆试听」上传参考干声后再重试或重新拆解。
        </div>
      )}

      {canRetry && shouldRetryProduce && isVisionDirector && (
        <div className="wb-alert-warn" role="status">
          <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span>
              当前方案使用了付费视觉分析（{visionDirectorModel}）。直接点击「重新拆解规划（仅本地）」将切换为仅本地轨迹分析，不会再次调用付费视觉模型；如需保留或重跑付费视觉分析，请返回步骤 ① 重新勾选确认。
            </span>
            {onGoStep && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={actionBusy}
                onClick={() => onGoStep(1)}
              >
                返回步骤 ① 重选视觉分析
              </button>
            )}
          </div>
        </div>
      )}

      {job.stage === 'upload' && canRetry && (
        <div className="wb-muted">
          任务在「素材准备」阶段终止（{isFailed ? '失败' : '已取消'}），检查素材与配置后可点击「断点续跑 / 重试」。
        </div>
      )}

      <div className="wb-field" style={{ gap: 6 }}>
        <div className="wb-row wb-price-num" style={{ justifyContent: 'space-between', fontSize: 12 }}>
          <span className="wb-label">
            总体进度 {completedCount} / {stages.length}
            {isRunning && (job.status === 'queued'
              ? ` · 排队已等待 ${formatElapsed(elapsedSec)}`
              : ` · 当前阶段已耗时 ${formatElapsed(elapsedSec)}`)}
          </span>
          <span className="wb-muted">{progressPct}%</span>
        </div>
        <div
          className="wb-progress-track"
          role="progressbar"
          aria-label="流水线总体进度"
          aria-valuenow={progressPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`wb-progress-fill${isFailed ? ' failed' : isCancelled ? ' cancelled' : ''}`}
            style={{ width: `${Math.max(isRunning ? 4 : 0, progressPct)}%` }}
          />
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {stages.map((st, idx) => {
          const isCurrent = st.id === job.stage;
          const isDone = (job.stage === 'done' && job.status === 'completed') || (activeIdx >= 0 && idx < activeIdx);
          const isStageRunning = isCurrent && isRunning;
          const isStageFailed = isCurrent && isFailed;
          const isStageCancelled = isCurrent && isCancelled;
          const isStageAwaiting = isCurrent && job.status === 'awaiting_confirm';
          const isAnchorSkipped =
            st.id === 'anchor' && !hasPersonImage && (isDone || (isCurrent && !isStageRunning));

          let icon = '○';
          let badgeCls = 'wb-badge-muted';
          let badgeText = '等待';
          let borderColor = 'var(--border)';
          let bgColor = 'var(--bg-0)';

          if (isAnchorSkipped) {
            icon = '–';
            badgeCls = 'wb-badge-muted';
            badgeText = '已跳过';
          } else if (isDone) {
            icon = '✓';
            badgeCls = 'wb-badge-ok';
            badgeText = '已完成';
          } else if (isStageFailed && editTimedOut) {
            icon = '…';
            badgeCls = 'wb-badge-warn';
            badgeText = '等待超时';
          } else if (isStageFailed) {
            icon = '✕';
            badgeCls = 'wb-badge-err';
            badgeText = '失败';
            borderColor = 'var(--err)';
            bgColor = 'var(--err-soft)';
          } else if (isStageCancelled) {
            icon = '■';
            badgeCls = 'wb-badge-warn';
            badgeText = '已取消';
            borderColor = 'var(--warn)';
            bgColor = 'var(--warn-soft)';
          } else if (isStageRunning) {
            icon = job.status === 'queued' ? '◌' : '';
            badgeCls = 'wb-badge-accent';
            badgeText = job.status === 'queued' ? '排队中' : `执行中 · ${formatElapsed(elapsedSec)}`;
            borderColor = 'var(--accent)';
          } else if (isStageAwaiting) {
            icon = '◐';
            badgeCls = 'wb-badge-warn';
            badgeText = '待确认';
            borderColor = 'var(--warn)';
          }

          const stageLabel =
            st.id === 'speech_check' && job.voiceMode === 'clone_narration'
              ? '分屏合成 & 克隆配音质检'
              : st.label;
          const waitHint =
            isStageRunning && job.status !== 'queued'
              ? st.id === 'plan'
                ? sourceEdit
                  ? '正在定位前景目标并生成整段编辑方案，请稍候'
                  : '正在生成分镜方案与文案改写，请稍候'
                : STAGE_WAIT_HINTS[st.id]
              : undefined;
          const isActivelyExecuting = isStageRunning && job.status !== 'queued';

          return (
            <div
              key={st.id}
              className={`wb-stage-row${isActivelyExecuting ? ' wb-stage-row-active' : ''}`}
              style={isActivelyExecuting ? undefined : { background: bgColor, borderColor }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="wb-row" style={{ gap: 8 }}>
                  {isStageRunning && job.status !== 'queued' ? (
                    <span className="wb-stage-spinner" aria-hidden="true" />
                  ) : (
                    <span aria-hidden="true">{icon}</span>
                  )}
                  <span>{stageLabel}</span>
                </div>
                {waitHint && <div className="wb-stage-sub">{waitHint}</div>}
              </div>
              <span className={`wb-badge ${badgeCls}`}>
                {isStageRunning && job.status !== 'queued' && (
                  <span className="wb-stage-dot-pulse" style={{ marginRight: 5 }} aria-hidden="true" />
                )}
                {badgeText}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
