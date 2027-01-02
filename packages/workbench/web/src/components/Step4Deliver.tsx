import { useEffect, useRef, useState } from 'react';
import { isHybridWindowJob } from '../../../shared/hybrid-plan.ts';
import { inferCanvasSize, type SafeAreaPresetId } from '../../../shared/safe-area.ts';
import type {
  BudgetSummary,
  DraftExportResult,
  DraftExportTarget,
  DraftTargetInfo,
  JobRecord,
  StudioExportReadyEvent,
  StudioSessionInfo,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../../shared/types.ts';
import { api, deliveryPreviewUrls, isSafeHttpUrl, withCacheBuster } from '../api.ts';
import { DirectorDelivery } from './DirectorDelivery.tsx';
import { JobRelayBar } from './JobRelayBar.tsx';
import { LayerRedoPanel } from './LayerRedoPanel.tsx';
import { QualityReview } from './QualityReview.tsx';
import { ConsentManifestCard } from './CompliancePanel.tsx';
import { SafeAreaFrame, SafeAreaToolbar } from './SafeAreaOverlay.tsx';
import { useConfirmDialog } from './ConfirmDialog.tsx';

let globalStudioOpenToken = 0;
const latestStudioOpenTokenByJob = new Map<string, number>();

interface Props {
  job: JobRecord;
  config?: WorkbenchPublicConfig | null;
  isLocked?: boolean;
  studioSessionActive?: boolean;
  studioExportReady?: StudioExportReadyEvent | null;
  onStudioExportSynced?: (syncedEvent?: StudioExportReadyEvent | null) => void;
  onBudgetSummaryUpdated?: (summary: BudgetSummary) => void;
  onStudioSessionChange?: (jobId: string, active: boolean) => void;
  onJobUpdated?: (job: JobRecord) => void;
  onDerivedJob?: (job: JobRecord) => void;
  onDerivedVariants?: (jobs: JobRecord[]) => void;
  onGoStep?: (step: 1 | 2 | 3 | 4) => void;
  onError: (msg: string) => void;
}

export function isSafeAssetUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/')) {
    return !/[\r\n]/.test(trimmed);
  }
  return isSafeHttpUrl(trimmed);
}

function toSafeDownloadHref(rawUrl: string | null | undefined): string | undefined {
  if (!isSafeAssetUrl(rawUrl)) return undefined;
  const clean = (rawUrl ?? '').trim().split('?')[0] ?? '';
  const href = `${clean}?download=1`;
  return isSafeAssetUrl(href) ? href : undefined;
}

function getAudioExtension(url: string | undefined): string {
  if (!url) return 'wav';
  const cleanPath = url.split('?')[0] ?? '';
  const match = /\.([a-z0-9]+)$/i.exec(cleanPath);
  return match?.[1]?.toLowerCase() || 'wav';
}

function formatVoiceModeLabel(mode: VoiceMode): string {
  return mode === 'clone_narration' ? '克隆旁白模式' : '真人口播模式';
}

function boundedTime(video: HTMLVideoElement | null, time: number): number {
  return Math.max(0, video && Number.isFinite(video.duration) ? Math.min(time, video.duration) : time);
}

function adjacentFrame(video: HTMLVideoElement | null, fps: number, count: number, direction: number) {
  if (!video) return 0;
  const length = Number.isFinite(video.duration) && video.duration > 0
    ? Math.min(count, Math.round(video.duration * fps)) : count;
  const last = Math.max(0, length - 1);
  // Frames occupy half-open intervals. Allow only sub-millisecond clock
  // quantization at the next boundary, not half a frame of lookahead.
  const current = Math.min(last, Math.floor((video.currentTime + .000101) * fps));
  const frame = Math.min(last, Math.max(0, current + direction));
  // Seek slightly inside the requested frame. Exact fractional PTS can round
  // down to the previous frame in the browser's media timebase.
  return frame === 0 ? 0 : (frame + .02) / fps;
}

const CLONED_PREVIEW_URL_RE = /cloned-preview/i;

function createDraftRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

export function getCloseStudioConfirmMessage(externalTabOpened: boolean): string {
  return externalTabOpened
    ? '当前任务可能已在外部标签页打开 Popost Video Studio；关闭会话将停止该 Studio 进程并中断任何未完成的导出或未保存修改。确定关闭 Studio 会话吗？'
    : '关闭 Studio 会话将停止当前任务的本地 Popost Video Studio 进程，并中断任何未完成的导出或未保存修改。确定关闭 Studio 会话吗？';
}

export function resolveDeliveredVoiceInfo(
  job: Pick<JobRecord, 'voiceMode' | 'result'> & Partial<Pick<JobRecord, 'assets'>>,
): {
  deliveredIsClone: boolean;
  deliveredVoiceUrl: string | undefined;
  previewVoiceUrl: string | undefined;
  showSeparatePreviewWav: boolean;
  voiceModeMismatchNotice: string | null;
} {
  const renderedVoiceMode = job.result?.renderedVoiceMode;
  const rawClonedWavUrl = job.result?.clonedWavUrl;
  const rawPreviewWavUrl = job.result?.previewWavUrl;

  let deliveredIsClone: boolean;
  let previewVoiceUrl: string | undefined = rawPreviewWavUrl;

  if (renderedVoiceMode) {
    deliveredIsClone = renderedVoiceMode === 'clone_narration';
  } else if (!rawClonedWavUrl) {
    deliveredIsClone = false;
  } else {
    const looksLikePreview = CLONED_PREVIEW_URL_RE.test(rawClonedWavUrl);
    const hasVoiceTrackAsset = Array.isArray(job.assets)
      ? job.assets.some((a) => a.role === 'voice_track')
      : undefined;
    const isLikelyUnmixedPreview =
      looksLikePreview || (hasVoiceTrackAsset === false && job.voiceMode !== 'clone_narration');
    if (isLikelyUnmixedPreview) {
      deliveredIsClone = false;
      previewVoiceUrl = rawPreviewWavUrl ?? rawClonedWavUrl;
    } else {
      deliveredIsClone = true;
    }
  }

  const deliveredVoiceUrl = deliveredIsClone ? rawClonedWavUrl : undefined;
  const showSeparatePreviewWav =
    Boolean(previewVoiceUrl) && previewVoiceUrl?.split('?')[0] !== deliveredVoiceUrl?.split('?')[0];
  const voiceModeMismatchNotice =
    renderedVoiceMode && renderedVoiceMode !== job.voiceMode
      ? `当前声音模式设置已改为「${formatVoiceModeLabel(job.voiceMode)}」，但已渲染成片仍为「${formatVoiceModeLabel(renderedVoiceMode)}」；如需生效请重新生成成片。`
      : null;

  return {
    deliveredIsClone,
    deliveredVoiceUrl,
    previewVoiceUrl,
    showSeparatePreviewWav,
    voiceModeMismatchNotice,
  };
}

export function Step4Deliver({
  job,
  config = null,
  isLocked: propIsLocked,
  studioSessionActive,
  studioExportReady = null,
  onStudioExportSynced,
  onBudgetSummaryUpdated,
  onStudioSessionChange,
  onJobUpdated,
  onDerivedJob,
  onDerivedVariants,
  onGoStep,
  onError,
}: Props) {
  const refVideoEl = useRef<HTMLVideoElement>(null);
  const outVideoEl = useRef<HTMLVideoElement>(null);
  // Preserve the two diagnostic positions across asynchronous seeked events and local playback.
  const seekOffset = useRef(0);
  const lastSyncActionRef = useRef<'play' | 'pause' | 'seek' | null>(null);
  const lastSyncSourceRef = useRef<HTMLVideoElement | null>(null);
  const syncingRef = useRef(false);
  const syncTimerRef = useRef<number | null>(null);
  const [studio, setStudio] = useState<StudioSessionInfo | null>(null);
  const [blockedStudioUrl, setBlockedStudioUrl] = useState<string | null>(null);
  const [openingStudio, setOpeningStudio] = useState(false);
  const [closingStudio, setClosingStudio] = useState(false);
  const [syncingStudio, setSyncingStudio] = useState(false);
  const [skipPostProcessing, setSkipPostProcessing] = useState(false);
  const [resolvingBudget, setResolvingBudget] = useState(false);
  const [checking, setChecking] = useState<'recheck' | 'approve' | null>(null);
  const [syncNotice, setSyncNotice] = useState('');
  const [syncNoticeWarn, setSyncNoticeWarn] = useState(false);
  const [embedStudio, setEmbedStudio] = useState(false);
  const [studioReloadKey, setStudioReloadKey] = useState(0);
  const [safeAreaPreset, setSafeAreaPreset] = useState<SafeAreaPresetId>('off');
  const [failedMedia, setFailedMedia] = useState<Record<string, true>>({});
  const [draftTargets, setDraftTargets] = useState<DraftTargetInfo[] | null>(null);
  const [checkingDraftTargets, setCheckingDraftTargets] = useState(false);
  const [exportingDraftTarget, setExportingDraftTarget] = useState<DraftExportTarget | null>(null);
  const [draftExportAction, setDraftExportAction] = useState<'export' | 'open' | null>(null);
  const [draftExportResult, setDraftExportResult] = useState<DraftExportResult | null>(null);
  const [draftExportError, setDraftExportError] = useState('');
  const [draftPathCopyStatus, setDraftPathCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const jobIdRef = useRef(job.id);
  const latestJobRef = useRef(job);
  const isLockedRef = useRef(false);
  const studioRef = useRef<StudioSessionInfo | null>(null);
  const openingStudioRef = useRef(false);
  const syncingStudioRef = useRef(false);
  const resolvingBudgetRef = useRef(false);
  const checkingRef = useRef<'recheck' | 'approve' | null>(null);
  const closingStudioRef = useRef(false);
  const approveConfirmOpenRef = useRef(false);
  const closeStudioSeqRef = useRef(0);
  const resolveBudgetSeqRef = useRef(0);
  const approveSeqRef = useRef(0);
  const openSeqRef = useRef(0);
  const draftTargetsSeqRef = useRef(0);
  const draftExportSeqRef = useRef(0);
  const draftPathCopySeqRef = useRef(0);
  const draftPathCopyTimerRef = useRef<number | null>(null);
  const checkingDraftTargetsRef = useRef(false);
  const exportingDraftRef = useRef(false);
  const externalTabOpenedRef = useRef(false);
  const studioSessionActiveRef = useRef(Boolean(studioSessionActive));
  const prevStudioSessionActiveRef = useRef<boolean | undefined>(studioSessionActive);
  const onStudioSessionChangeRef = useRef(onStudioSessionChange);
  const onJobUpdatedRef = useRef(onJobUpdated);
  const onBudgetSummaryUpdatedRef = useRef(onBudgetSummaryUpdated);
  const onErrorRef = useRef(onError);
  const confirmDialog = useConfirmDialog();
  jobIdRef.current = job.id;
  latestJobRef.current = job;
  studioRef.current = studio;
  studioSessionActiveRef.current = Boolean(studioSessionActive);
  onStudioSessionChangeRef.current = onStudioSessionChange;
  onJobUpdatedRef.current = onJobUpdated;
  onBudgetSummaryUpdatedRef.current = onBudgetSummaryUpdated;
  onErrorRef.current = onError;

  const isLocked =
    propIsLocked ?? ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);
  isLockedRef.current = isLocked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openSeqRef.current += 1;
      openingStudioRef.current = false;
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
      if (draftPathCopyTimerRef.current !== null) {
        window.clearTimeout(draftPathCopyTimerRef.current);
        draftPathCopyTimerRef.current = null;
      }
      draftPathCopySeqRef.current += 1;
    };
  }, []);

  // Clear stale Studio embed/session state when job switches or becomes locked (re-run started)
  useEffect(() => {
    openSeqRef.current += 1;
    closeStudioSeqRef.current += 1;
    resolveBudgetSeqRef.current += 1;
    approveSeqRef.current += 1;
    draftTargetsSeqRef.current += 1;
    draftExportSeqRef.current += 1;
    draftPathCopySeqRef.current += 1;
    if (draftPathCopyTimerRef.current !== null) {
      window.clearTimeout(draftPathCopyTimerRef.current);
      draftPathCopyTimerRef.current = null;
    }
    openingStudioRef.current = false;
    syncingStudioRef.current = false;
    resolvingBudgetRef.current = false;
    checkingRef.current = null;
    closingStudioRef.current = false;
    approveConfirmOpenRef.current = false;
    checkingDraftTargetsRef.current = false;
    exportingDraftRef.current = false;
    externalTabOpenedRef.current = false;
    studioRef.current = null;
    setOpeningStudio(false);
    setClosingStudio(false);
    setSyncingStudio(false);
    setSkipPostProcessing(false);
    setResolvingBudget(false);
    setStudio(null);
    setEmbedStudio(false);
    setBlockedStudioUrl(null);
    setSyncNotice('');
    setSyncNoticeWarn(false);
    setChecking(null);
    setFailedMedia({});
    setDraftTargets(null);
    setCheckingDraftTargets(false);
    setExportingDraftTarget(null);
    setDraftExportAction(null);
    setDraftExportResult(null);
    setDraftExportError('');
    setDraftPathCopyStatus('idle');
  }, [job.id]);

  const deliveryOutputUrl = job.result?.outputMp4Url ?? '';
  const deliveryArtifactHash = job.result?.quality?.artifactHash ?? '';
  const prevDeliveryKeyRef = useRef(`${job.id}::${deliveryOutputUrl}::${deliveryArtifactHash}`);

  useEffect(() => {
    const nextKey = `${job.id}::${deliveryOutputUrl}::${deliveryArtifactHash}`;
    if (prevDeliveryKeyRef.current !== nextKey) {
      prevDeliveryKeyRef.current = nextKey;
      draftExportSeqRef.current += 1;
      draftPathCopySeqRef.current += 1;
      if (draftPathCopyTimerRef.current !== null) {
        window.clearTimeout(draftPathCopyTimerRef.current);
        draftPathCopyTimerRef.current = null;
      }
      exportingDraftRef.current = false;
      setExportingDraftTarget(null);
      setDraftExportAction(null);
      setDraftExportResult(null);
      setDraftExportError('');
      setDraftPathCopyStatus('idle');
    }
  }, [job.id, deliveryOutputUrl, deliveryArtifactHash]);

  useEffect(() => {
    if (isLocked) {
      openSeqRef.current += 1;
      draftTargetsSeqRef.current += 1;
      draftExportSeqRef.current += 1;
      draftPathCopySeqRef.current += 1;
      if (draftPathCopyTimerRef.current !== null) {
        window.clearTimeout(draftPathCopyTimerRef.current);
        draftPathCopyTimerRef.current = null;
      }
      openingStudioRef.current = false;
      checkingDraftTargetsRef.current = false;
      exportingDraftRef.current = false;
      setOpeningStudio(false);
      setCheckingDraftTargets(false);
      setExportingDraftTarget(null);
      setDraftExportAction(null);
      setDraftExportResult(null);
      setDraftExportError('');
      setDraftPathCopyStatus('idle');
      externalTabOpenedRef.current = false;
      studioSessionActiveRef.current = false;
      studioRef.current = null;
      setStudio(null);
      setEmbedStudio(false);
      setBlockedStudioUrl(null);
      onStudioSessionChangeRef.current?.(jobIdRef.current, false);
    }
  }, [isLocked]);

  // Clear local Studio UI if the lifted App heartbeat discovers the session was closed/evicted
  useEffect(() => {
    const wasActive = prevStudioSessionActiveRef.current;
    prevStudioSessionActiveRef.current = studioSessionActive;
    if (wasActive === true && studioSessionActive === false) {
      const targetJobId = jobIdRef.current;
      externalTabOpenedRef.current = false;
      studioRef.current = null;
      setStudio(null);
      setEmbedStudio(false);
      setBlockedStudioUrl(null);
      if (!openingStudioRef.current) {
        openSeqRef.current += 1;
        setOpeningStudio(false);
      }
      if (!isLockedRef.current) {
        void api
          .getJob(targetJobId)
          .then((detail) => {
            if (!mountedRef.current || jobIdRef.current !== targetJobId) return;
            onJobUpdatedRef.current?.(detail.job);
          })
          .catch(() => undefined);
      }
    }
  }, [studioSessionActive]);

  // Refresh export/modified status while Step 4 is visible with an active Studio session.
  // Session heartbeat itself is owned by App.tsx so external/collapsed sessions stay alive across step/job switches.
  const hasStudioSession = Boolean(studio || studioSessionActive);
  useEffect(() => {
    if (!hasStudioSession || isLocked) return;
    const targetJobId = job.id;
    let disposed = false;
    let refreshing = false;

    const refreshJob = () => {
      if (disposed || jobIdRef.current !== targetJobId || refreshing) return;
      if (document.visibilityState !== 'visible') return;
      refreshing = true;
      void api
        .getJob(targetJobId)
        .then((detail) => {
          if (disposed || jobIdRef.current !== targetJobId) return;
          if (detail.job) onJobUpdatedRef.current?.(detail.job);
        })
        .catch(() => undefined)
        .finally(() => {
          refreshing = false;
        });
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        refreshJob();
      }
    };

    const timer = window.setInterval(refreshJob, 5_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [hasStudioSession, job.id, isLocked]);

  const lockSync = (source: HTMLVideoElement | null, action: 'play' | 'pause' | 'seek', holdMs = 180) => {
    syncingRef.current = true;
    lastSyncSourceRef.current = source;
    lastSyncActionRef.current = action;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncingRef.current = false;
      lastSyncSourceRef.current = null;
      lastSyncActionRef.current = null;
      syncTimerRef.current = null;
    }, holdMs);
  };

  const mirror = (source: HTMLVideoElement | null, target: HTMLVideoElement | null, action: 'play' | 'pause' | 'seek') => {
    if (!source || !target) return;
    // Never swallow an explicit user pause within 180ms of play; only ignore the direct echo on target
    if (syncingRef.current) {
      const isEchoFromTarget =
        lastSyncSourceRef.current === target &&
        (lastSyncActionRef.current === action || action === 'seek');
      if (action !== 'pause' || isEchoFromTarget) return;
    }
    if (action === 'pause' && (source.ended || target.paused)) return;
    const direction = source === refVideoEl.current ? 1 : -1;
    const desired = source.currentTime + direction * seekOffset.current;
    const at = boundedTime(target, desired);
    if (
      action === 'play' &&
      Number.isFinite(target.duration) &&
      target.duration > 0 &&
      at >= target.duration - 0.05
    ) {
      return;
    }
    // A late seeked event must invert the position we actually reached at either boundary.
    const clampedSeek = action === 'seek' && at !== desired;
    if (clampedSeek && target.readyState >= 1) {
      seekOffset.current = direction * (at - source.currentTime);
    }
    const drift = Math.abs(target.currentTime - at);
    const needsSeek = drift > (clampedSeek ? 0 : 0.25);
    if (action === 'seek' && !needsSeek) return;
    if (action === 'play' && !target.paused && !needsSeek) return;

    lockSync(source, action, 180);
    if (needsSeek && target.readyState >= 1) {
      target.currentTime = at;
    }
    if (action === 'play' && target.paused) void target.play().catch(() => undefined);
    if (action === 'pause' && !target.paused) target.pause();
  };

  const syncPlay = () => {
    seekOffset.current = 0;
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a && !b) return;
    lockSync(null, 'play', 220);
    if (a) {
      if (a.readyState >= 1) a.currentTime = 0;
      void a.play().catch(() => undefined);
    }
    if (b) {
      if (b.readyState >= 1) b.currentTime = 0;
      void b.play().catch(() => undefined);
    }
  };

  const syncPlayFromCurrent = () => {
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a && !b) return;
    const isAtEnd = (el: HTMLVideoElement | null) =>
      !el || el.ended || (Number.isFinite(el.duration) && el.duration > 0 && el.currentTime >= el.duration - 0.05);
    if (isAtEnd(a) && isAtEnd(b)) {
      syncPlay();
      return;
    }
    if (a && b && !isAtEnd(a)) {
      const target = boundedTime(b, a.currentTime + seekOffset.current);
      if (b.readyState >= 1 && Math.abs(b.currentTime - target) > 0.08) {
        b.currentTime = target;
      }
    }
    lockSync(null, 'play', 220);
    if (a && !isAtEnd(a)) void a.play().catch(() => undefined);
    if (b && !isAtEnd(b)) void b.play().catch(() => undefined);
  };

  const [audioSource, setAudioSource] = useState<'out' | 'ref'>('out');
  const [isPlayingPair, setIsPlayingPair] = useState(false);
  const rafSeekPendingRef = useRef(false);

  useEffect(() => {
    if (!isPlayingPair) {
      rafSeekPendingRef.current = false;
      return;
    }
    let raf = 0;
    let clearTimer: number | null = null;
    const tick = () => {
      const a = refVideoEl.current;
      const b = outVideoEl.current;
      if (!a || !b || a.paused || b.paused) {
        rafSeekPendingRef.current = false;
        setIsPlayingPair(false);
        return;
      }
      if (!syncingRef.current && !rafSeekPendingRef.current && !a.seeking && !b.seeking && a.readyState >= 2 && b.readyState >= 2) {
        const expectedOut = boundedTime(b, a.currentTime + seekOffset.current);
        if (Math.abs(b.currentTime - expectedOut) > 0.18) {
          rafSeekPendingRef.current = true;
          lockSync(a, 'seek', 250);
          b.currentTime = expectedOut;
          if (clearTimer !== null) window.clearTimeout(clearTimer);
          clearTimer = window.setTimeout(() => {
            rafSeekPendingRef.current = false;
          }, 1000);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      rafSeekPendingRef.current = false;
    };
  }, [isPlayingPair]);

  const syncPause = () => {
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a && !b) return;
    lockSync(null, 'pause', 150);
    a?.pause();
    b?.pause();
  };

  const seekBoth = (at: number, outputAt = at) => {
    syncPause();
    const a = refVideoEl.current, b = outVideoEl.current;
    const refTime = boundedTime(a, at), outTime = boundedTime(b, outputAt);
    seekOffset.current = outTime - refTime;
    if (a) a.currentTime = refTime;
    if (b) b.currentTime = outTime;
    outVideoEl.current?.scrollIntoView?.({ block: 'nearest' });
  };

  const markMediaFailed = (url: string) => {
    setFailedMedia((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  const retryMedia = (url: string) => {
    setFailedMedia((prev) => {
      if (!prev[url]) return prev;
      const next = { ...prev };
      delete next[url];
      return next;
    });
  };

  const hasOutput = Boolean(job.result?.outputMp4Url);
  const hasAnyVideo = Boolean(job.result?.refClipMp4Url || job.result?.outputMp4Url);

  const refVideoAsset = job.assets?.find((a) => a.role === 'ref_video');
  const refClipAsset = job.assets?.find((a) => a.role === 'ref_clip');
  const { outputUrl: outputSrc, reviewSheetUrl: reviewSheetSrc } = deliveryPreviewUrls(job);
  const refClipSrc = withCacheBuster(job.result?.refClipMp4Url, refClipAsset?.createdAt ?? refVideoAsset?.createdAt);
  useEffect(() => { seekOffset.current = 0; }, [job.id, refClipSrc, outputSrc]);

  const {
    deliveredIsClone,
    deliveredVoiceUrl,
    previewVoiceUrl,
    showSeparatePreviewWav,
    voiceModeMismatchNotice,
  } = resolveDeliveredVoiceInfo(job);
  const deliveredVoiceExt = getAudioExtension(deliveredVoiceUrl);
  const deliveredVoiceDownloadHref = toSafeDownloadHref(deliveredVoiceUrl);
  const previewVoiceExt = getAudioExtension(previewVoiceUrl);
  const previewVoiceDownloadHref = showSeparatePreviewWav ? toSafeDownloadHref(previewVoiceUrl) : undefined;

  const accepted = job.result?.quality?.status === 'accepted';
  const deliveryBlocked = job.result?.quality?.status === 'needs_iteration';
  const outputDownloadHref = !deliveryBlocked ? toSafeDownloadHref(job.result?.outputMp4Url) : undefined;

  const speechShare =
    typeof job.result?.speechShare === 'number' && Number.isFinite(job.result.speechShare)
      ? job.result.speechShare
      : null;
  const durationSec =
    typeof job.result?.durationSec === 'number' && Number.isFinite(job.result.durationSec)
      ? job.result.durationSec
      : null;
  const studioExportAvailable = Boolean(job.result?.studioExportAvailable);
  const hasStudioExportNotice = Boolean(studioExportAvailable || studioExportReady);
  const hasAudioMixAsset = Boolean(
    job.assets?.some((a) => a.role === 'voice_track' || a.role === 'dub_target'),
  );
  const hasEffectiveAudioMix = Boolean(
    job.recipe &&
      hasAudioMixAsset &&
      ((job.recipe.audioMix.mode === 'replace_voice_keep_bgm' && job.recipe.audioMix.separationEngine !== 'off') ||
        ((job.recipe.audioMix.mode === 'full_narration_replace' || job.recipe.audioMix.mode === 'custom_bgm') &&
          Boolean(job.recipe.audioMix.customBgmAssetId))),
  );
  const hasPostProcessing = Boolean(
    hasEffectiveAudioMix || job.recipe?.captionErase.endCardCta?.enabled || job.recipe?.aigcBadge?.enabled,
  );
  const skipPostProcessingParts: string[] = [];
  if (job.recipe?.captionErase.endCardCta?.enabled) skipPostProcessingParts.push('片尾 CTA');
  if (job.recipe?.aigcBadge?.enabled) skipPostProcessingParts.push('AIGC 角标');
  if (hasEffectiveAudioMix) skipPostProcessingParts.push('音频混音');
  const skipPostProcessingLabel =
    skipPostProcessingParts.length > 0
      ? `仅使用 Studio 原始音画、不叠加${skipPostProcessingParts.join(' / ')}`
      : '仅使用 Studio 原始音画、不叠加片尾 CTA / 音频混音';
  const compareCanvas = inferCanvasSize(job.plan);
  const orphanedBudgetCount = job.result?.orphanedBudgetCount ?? 0;
  const safeStudioUrl = studio && isSafeHttpUrl(studio.url) ? studio.url : null;
  const safeBlockedStudioUrl = blockedStudioUrl && isSafeHttpUrl(blockedStudioUrl) ? blockedStudioUrl : null;

  const handleOpenStudio = async (inline: boolean) => {
    if (!hasOutput || isLockedRef.current || openingStudioRef.current || closingStudioRef.current || syncingStudioRef.current || resolvingBudgetRef.current || exportingDraftRef.current || checkingRef.current || approveConfirmOpenRef.current) return;
    const seq = ++openSeqRef.current;
    const targetJobId = job.id;
    const hadExistingSessionAtStart = Boolean(
      externalTabOpenedRef.current || studioSessionActiveRef.current || studioRef.current,
    );
    const openToken = ++globalStudioOpenToken;
    latestStudioOpenTokenByJob.set(targetJobId, openToken);
    openingStudioRef.current = true;
    setOpeningStudio(true);
    setBlockedStudioUrl(null);
    onError('');
    const popup = !inline ? window.open('about:blank', '_blank') : null;
    try {
      const session = await api.openStudio(targetJobId);
      if (!mountedRef.current || jobIdRef.current !== targetJobId || seq !== openSeqRef.current) {
        if (popup && !popup.closed) popup.close();
        const supersededByAnotherInstance = latestStudioOpenTokenByJob.get(targetJobId) !== openToken;
        const shouldCloseStale = supersededByAnotherInstance
          ? false
          : jobIdRef.current !== targetJobId
            ? !hadExistingSessionAtStart
            : !externalTabOpenedRef.current &&
              !studioSessionActiveRef.current &&
              !openingStudioRef.current &&
              !studioRef.current;
        if (shouldCloseStale) {
          void api.closeStudio(targetJobId).catch(() => undefined);
        }
        return;
      }
      if (!isSafeHttpUrl(session.url)) {
        if (popup && !popup.closed) popup.close();
        onError('Studio 返回了不安全或无效的 URL，已阻止打开。');
        return;
      }
      onStudioSessionChangeRef.current?.(targetJobId, true);
      studioRef.current = session;
      setStudio(session);
      if (inline) {
        setEmbedStudio(true);
        setStudioReloadKey((k) => k + 1);
      } else if (popup && !popup.closed) {
        externalTabOpenedRef.current = true;
        popup.opener = null;
        popup.location.href = session.url;
      } else {
        const opened = window.open(session.url, '_blank');
        if (!opened) {
          setBlockedStudioUrl(session.url);
          onError('浏览器拦截了弹窗，请点击下方链接在新标签页打开 Popost Video Studio。');
        } else {
          opened.opener = null;
          externalTabOpenedRef.current = true;
        }
      }
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      if (mountedRef.current && jobIdRef.current === targetJobId && seq === openSeqRef.current) {
        onError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (latestStudioOpenTokenByJob.get(targetJobId) === openToken) {
        latestStudioOpenTokenByJob.delete(targetJobId);
      }
      if (seq === openSeqRef.current) {
        openingStudioRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && seq === openSeqRef.current) {
        setOpeningStudio(false);
      }
    }
  };

  const handleCloseStudioSession = async () => {
    if (closingStudioRef.current || isLockedRef.current || (!studioRef.current && !studioSessionActiveRef.current)) {
      return;
    }
    const targetJobId = jobIdRef.current;
    const closeSeq = ++closeStudioSeqRef.current;
    closingStudioRef.current = true;
    let shouldClose = false;
    try {
      const ok = await confirmDialog({
        title: '关闭 Studio 会话？',
        message: getCloseStudioConfirmMessage(externalTabOpenedRef.current),
        confirmLabel: '确认关闭',
        cancelLabel: '继续使用',
        danger: true,
      });
      if (
        !ok ||
        closeStudioSeqRef.current !== closeSeq ||
        !mountedRef.current ||
        jobIdRef.current !== targetJobId ||
        isLockedRef.current ||
        (!studioRef.current && !studioSessionActiveRef.current)
      ) {
        return;
      }
      shouldClose = true;
      setClosingStudio(true);
      openSeqRef.current += 1;
      openingStudioRef.current = false;
      setOpeningStudio(false);
      externalTabOpenedRef.current = false;
      studioSessionActiveRef.current = false;
      studioRef.current = null;
      setEmbedStudio(false);
      setStudio(null);
      setBlockedStudioUrl(null);
      onStudioSessionChangeRef.current?.(targetJobId, false);
      await api.closeStudio(targetJobId);
      const detail = await api.getJob(targetJobId);
      if (mountedRef.current && jobIdRef.current === targetJobId && closeStudioSeqRef.current === closeSeq) {
        onJobUpdatedRef.current?.(detail.job);
      }
    } catch (e) {
      if (shouldClose && mountedRef.current && jobIdRef.current === targetJobId && closeStudioSeqRef.current === closeSeq) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (closeStudioSeqRef.current === closeSeq) {
        closingStudioRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && closeStudioSeqRef.current === closeSeq) {
        setClosingStudio(false);
      }
    }
  };

  const handleSyncStudioExport = async () => {
    if (!hasOutput || isLockedRef.current || closingStudioRef.current || syncingStudioRef.current || resolvingBudgetRef.current || exportingDraftRef.current || checkingRef.current || approveConfirmOpenRef.current) return;
    const targetJobId = job.id;
    const syncedEventSnapshot = studioExportReady;
    const reapplyPostProcessing = !skipPostProcessing;
    const hasPostProcessingAtStart = hasPostProcessing;
    const skipPartsAtStart = [...skipPostProcessingParts];
    const hasAigcBadgeAtStart = Boolean(job.recipe?.aigcBadge?.enabled);
    syncingStudioRef.current = true;
    setSyncingStudio(true);
    setSyncNotice('');
    setSyncNoticeWarn(false);
    onError('');
    try {
      const res = await api.syncStudioExport(targetJobId, { reapplyPostProcessing });
      if (!mountedRef.current || jobIdRef.current !== targetJobId) return;
      if (res.job) {
        onJobUpdatedRef.current?.(res.job);
      }
      onStudioExportSynced?.(syncedEventSnapshot);
      const missingPostProcessing =
        reapplyPostProcessing && hasPostProcessingAtStart && !res.postProcessingReapplied;
      setSyncNoticeWarn(missingPostProcessing);
      setSyncNotice(
        res.postProcessingReapplied
          ? hasAigcBadgeAtStart
            ? '已同步 Studio 最新导出并自动重放后处理（混音 / 片尾 CTA / AIGC 角标），请核对质检结果。'
            : '已同步 Studio 最新导出并自动重放后处理（混音 / 片尾 CTA），请核对质检结果。'
          : missingPostProcessing
            ? `警告：已同步 Studio 最新导出，但未能自动重放后处理（${skipPartsAtStart.join(' / ') || '混音 / 片尾 CTA'}），当前交付成片未包含这些后处理效果，请核对成片或重新渲染。`
            : '已同步 Studio 最新导出，请核对本次成片的质检结果。',
      );
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === targetJobId) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (jobIdRef.current === targetJobId) {
        syncingStudioRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId) {
        setSyncingStudio(false);
      }
    }
  };

  const handleResolveOrphanedBudget = async (resolution: 'released' | 'committed') => {
    if (
      resolvingBudgetRef.current ||
      closingStudioRef.current ||
      isLockedRef.current ||
      syncingStudioRef.current ||
      openingStudioRef.current ||
      exportingDraftRef.current ||
      Boolean(checkingRef.current) ||
      approveConfirmOpenRef.current
    ) return;
    const targetJobId = job.id;
    const orphanCount = latestJobRef.current.result?.orphanedBudgetCount ?? 0;
    const seq = ++resolveBudgetSeqRef.current;
    resolvingBudgetRef.current = true;
    try {
      const ok = await confirmDialog({
        title: resolution === 'released' ? '确认未扣费并释放额度？' : '确认记为已结算？',
        message:
          resolution === 'released'
            ? `当前任务「${latestJobRef.current.title || targetJobId}」检测到 ${orphanCount} 条中断待核对的计费预留。仅在核对平台账单确认未扣费后才应释放额度；若实际已扣费，释放可能导致本地预算低于真实支出。确定释放吗？`
            : `当前任务「${latestJobRef.current.title || targetJobId}」检测到 ${orphanCount} 条中断待核对的计费预留。确认后将按预留金额记为已结算并解锁本地额度。确定继续吗？`,
        confirmLabel: resolution === 'released' ? '确认释放额度' : '确认记为已结算',
        cancelLabel: '取消',
        danger: resolution === 'released',
      });
      if (
        !ok ||
        !mountedRef.current ||
        jobIdRef.current !== targetJobId ||
        resolveBudgetSeqRef.current !== seq ||
        isLockedRef.current ||
        closingStudioRef.current ||
        syncingStudioRef.current ||
        openingStudioRef.current ||
        exportingDraftRef.current ||
        Boolean(checkingRef.current) ||
        approveConfirmOpenRef.current
      ) {
        return;
      }
      setResolvingBudget(true);
      onError('');
      const res = await api.resolveOrphanedBudget(targetJobId, resolution);
      if (!mountedRef.current || jobIdRef.current !== targetJobId || resolveBudgetSeqRef.current !== seq) return;
      const nextSummary = res.globalBudgetSummary ?? res.budgetSummary;
      if (nextSummary) onBudgetSummaryUpdatedRef.current?.(nextSummary);
      if (res.job) onJobUpdatedRef.current?.(res.job);
    } catch (e) {
      if (mountedRef.current && jobIdRef.current === targetJobId && resolveBudgetSeqRef.current === seq) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (jobIdRef.current === targetJobId && resolveBudgetSeqRef.current === seq) {
        resolvingBudgetRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && resolveBudgetSeqRef.current === seq) {
        setResolvingBudget(false);
      }
    }
  };

  const handleCheckDraftTargets = async () => {
    if (isLockedRef.current || checkingDraftTargetsRef.current) return;
    const seq = ++draftTargetsSeqRef.current;
    const targetJobId = job.id;
    checkingDraftTargetsRef.current = true;
    setCheckingDraftTargets(true);
    setDraftExportError('');
    try {
      const res = await api.getDraftTargets(targetJobId);
      if (!mountedRef.current || jobIdRef.current !== targetJobId || seq !== draftTargetsSeqRef.current) return;
      setDraftTargets(res.applications);
    } catch (e) {
      if (!mountedRef.current || jobIdRef.current !== targetJobId || seq !== draftTargetsSeqRef.current) return;
      const message = e instanceof Error ? e.message : String(e);
      setDraftExportError(message);
      onErrorRef.current(message);
    } finally {
      if (jobIdRef.current === targetJobId && seq === draftTargetsSeqRef.current) {
        checkingDraftTargetsRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && seq === draftTargetsSeqRef.current) {
        setCheckingDraftTargets(false);
      }
    }
  };

  const handleExportDraft = async (
    target: DraftExportTarget,
    options?: { open?: boolean; receiptId?: string },
  ) => {
    if (
      !hasOutput ||
      (!options?.open && draftTargets?.some((app) => app.target === target && !app.usable)) ||
      isLockedRef.current ||
      exportingDraftRef.current ||
      openingStudioRef.current ||
      closingStudioRef.current ||
      syncingStudioRef.current ||
      resolvingBudgetRef.current ||
      Boolean(checkingRef.current) ||
      approveConfirmOpenRef.current
    ) {
      return;
    }
    const seq = ++draftExportSeqRef.current;
    const targetJobId = job.id;
    const requestId = options?.receiptId ?? createDraftRequestId();
    exportingDraftRef.current = true;
    setExportingDraftTarget(target);
    setDraftExportAction(options?.open ? 'open' : 'export');
    setDraftExportError('');
    onErrorRef.current('');
    try {
      const res = await api.exportNativeDraft(targetJobId, {
        target,
        requestId,
        ...(options?.open ? { open: true } : {}),
      });
      if (!mountedRef.current || jobIdRef.current !== targetJobId || seq !== draftExportSeqRef.current) return;
      draftPathCopySeqRef.current += 1;
      if (draftPathCopyTimerRef.current !== null) {
        window.clearTimeout(draftPathCopyTimerRef.current);
        draftPathCopyTimerRef.current = null;
      }
      setDraftPathCopyStatus('idle');
      setDraftExportResult(res);
    } catch (e) {
      if (!mountedRef.current || jobIdRef.current !== targetJobId || seq !== draftExportSeqRef.current) return;
      const message = e instanceof Error ? e.message : String(e);
      setDraftExportError(message);
      onErrorRef.current(message);
    } finally {
      if (jobIdRef.current === targetJobId && seq === draftExportSeqRef.current) {
        exportingDraftRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === targetJobId && seq === draftExportSeqRef.current) {
        setExportingDraftTarget(null);
        setDraftExportAction(null);
      }
    }
  };

  const handleCopyDraftPath = async (dirPath: string) => {
    const seq = ++draftPathCopySeqRef.current;
    const targetJobId = jobIdRef.current;
    if (draftPathCopyTimerRef.current !== null) {
      window.clearTimeout(draftPathCopyTimerRef.current);
      draftPathCopyTimerRef.current = null;
    }
    const scheduleReset = () => {
      draftPathCopyTimerRef.current = window.setTimeout(() => {
        draftPathCopyTimerRef.current = null;
        if (mountedRef.current && jobIdRef.current === targetJobId && draftPathCopySeqRef.current === seq) {
          setDraftPathCopyStatus('idle');
        }
      }, 2000);
    };
    const writeText = navigator?.clipboard?.writeText;
    if (typeof writeText !== 'function') {
      setDraftPathCopyStatus('failed');
      scheduleReset();
      return;
    }
    try {
      await writeText.call(navigator.clipboard, dirPath);
      if (!mountedRef.current || jobIdRef.current !== targetJobId || draftPathCopySeqRef.current !== seq) return;
      setDraftPathCopyStatus('copied');
      scheduleReset();
    } catch {
      if (!mountedRef.current || jobIdRef.current !== targetJobId || draftPathCopySeqRef.current !== seq) return;
      setDraftPathCopyStatus('failed');
      scheduleReset();
    }
  };

  const handleQuality = async (action: 'recheck' | 'approve') => {
    if (
      isLockedRef.current ||
      closingStudioRef.current ||
      syncingStudioRef.current ||
      resolvingBudgetRef.current ||
      openingStudioRef.current ||
      exportingDraftRef.current ||
      checkingRef.current ||
      approveConfirmOpenRef.current ||
      !hasOutput
    ) {
      return;
    }
    const report = latestJobRef.current.result?.quality;
    const target = jobIdRef.current;
    const isCurrent = () => mountedRef.current && jobIdRef.current === target;
    const approveSeq = action === 'approve' ? ++approveSeqRef.current : approveSeqRef.current;
    if (action === 'approve') {
      if (!report?.canApprove || !report.artifactHash || report.status !== 'needs_review') {
        return;
      }
      approveConfirmOpenRef.current = true;
      let ok = false;
      try {
        ok = await confirmDialog({
          title: '确认人工验收通过？',
          message: '我已对照参考片检查当前成片的镜头、字幕和声音，并确认接受报告中的差异。将记录为人工验收通过，是否继续？',
          confirmLabel: '确认验收通过',
          cancelLabel: '再看看',
        });
      } finally {
        if (approveSeqRef.current === approveSeq) {
          approveConfirmOpenRef.current = false;
        }
      }
      if (!ok || approveSeqRef.current !== approveSeq || !isCurrent()) return;
      if (
        isLockedRef.current ||
        closingStudioRef.current ||
        syncingStudioRef.current ||
        resolvingBudgetRef.current ||
        openingStudioRef.current ||
        checkingRef.current ||
        !latestJobRef.current.result?.outputMp4Url
      ) {
        return;
      }
      const latestReport = latestJobRef.current.result?.quality;
      if (
        !latestReport?.canApprove ||
        !latestReport.artifactHash ||
        latestReport.status !== 'needs_review' ||
        latestReport.artifactHash !== report.artifactHash ||
        latestReport.checkedAt !== report.checkedAt
      ) {
        onErrorRef.current('质检结果已变更，请核对最新报告后重新验收。');
        return;
      }
    }
    onError('');
    checkingRef.current = action;
    setChecking(action);
    try {
      let result;
      if (action === 'approve') {
        if (!report?.canApprove || !report.artifactHash || report.status !== 'needs_review') return;
        result = await api.approveQuality(target, { artifactHash: report.artifactHash, checkedAt: report.checkedAt });
      } else {
        result = await api.recheckQuality(target);
      }
      if (isCurrent()) onJobUpdatedRef.current?.(result.job);
    } catch (e) {
      if (isCurrent()) onErrorRef.current(e instanceof Error ? e.message : String(e));
    } finally {
      if (jobIdRef.current === target) {
        checkingRef.current = null;
      }
      if (isCurrent()) setChecking(null);
    }
  };

  const director = hasOutput && job.plan?.director;
  const frames = job.result?.quality?.basis?.portraitFrames;
  const fps = frames?.fps ?? (frames && durationSec ? frames.total / durationSec : 0);
  const stepFrame = (direction: number) => {
    if (frames && fps >= 1 && fps <= 120) {
      const refRate = job.plan?.editTrack?.fps || fps;
      seekBoth(
        adjacentFrame(refVideoEl.current, refRate, Math.round(frames.total * refRate / fps), direction),
        adjacentFrame(outVideoEl.current, fps, frames.total, direction),
      );
      return;
    }
    const delta = direction * 0.04;
    const refNext = boundedTime(refVideoEl.current, (refVideoEl.current?.currentTime ?? 0) + delta);
    const outNext = boundedTime(outVideoEl.current, (outVideoEl.current?.currentTime ?? 0) + delta);
    seekBoth(refNext, outNext);
  };

  const stepFrameRef = useRef(stepFrame);
  stepFrameRef.current = stepFrame;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!refVideoEl.current && !outVideoEl.current) return;
      if (e.key === ',' || e.key === '[') {
        e.preventDefault();
        stepFrameRef.current(-1);
      } else if (e.key === '.' || e.key === ']') {
        e.preventDefault();
        stepFrameRef.current(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const limitations = job.result?.limitations ?? [];
  const captionNotes = (director || job.anchorStrategy === 'source_edit')
    ? limitations.filter(note => /^The (fill|plan) has 0 caption lines;/.test(note))
    : [];
  const warnings = limitations.filter(note => !captionNotes.includes(note));
  const draftBusy = exportingDraftTarget !== null;
  const opBusy = isLocked || syncingStudio || openingStudio || closingStudio || resolvingBudget || Boolean(checking) || draftBusy;
  const closeStudioBusy = isLocked || syncingStudio || closingStudio || resolvingBudget || Boolean(checking) || draftBusy;
  const getDraftTargetDisabledReason = (target: DraftExportTarget): string | undefined => {
    const app = draftTargets?.find((item) => item.target === target);
    if (!app || app.usable) return undefined;
    return (
      app.error ||
      (app.supported ? `${app.label}未安装或草稿目录不可用` : `当前系统不支持${app.label}`)
    );
  };
  const jianyingDisabledReason = getDraftTargetDisabledReason('jianying');
  const capcutDisabledReason = getDraftTargetDisabledReason('capcut');
  const quality = hasOutput && (
    <QualityReview
      report={job.result?.quality}
      sourceEdit={job.anchorStrategy === 'source_edit'}
      hideFooterActions={Boolean(director)}
      disabled={opBusy}
      pending={checking}
      onCheck={(action) => void handleQuality(action)}
      onSeek={seekBoth}
      onEdit={job.plan && onGoStep ? () => onGoStep(2) : undefined}
    />
  );
  const download = outputDownloadHref ? (
    <a
      className={director || accepted ? 'wb-btn wb-btn-primary' : 'wb-btn'}
      href={outputDownloadHref}
      download={accepted ? 'remake-final.mp4' : 'remake-review.mp4'}
      style={{ textDecoration: 'none' }}
    >
      {accepted ? '下载成片 MP4' : '下载待复核样片 MP4'}
    </a>
  ) : (
    <button
      type="button"
      className="wb-btn"
      disabled
      title={deliveryBlocked ? '成片质检未通过，不能作为交付成片' : '请先完成成片渲染'}
    >
      {deliveryBlocked ? '待修改 · 暂不可交付' : '下载成片 MP4'}
    </button>
  );
  const studioNotice = director ? (
    <div className="wb-info-banner" role="status">
      在 Studio 导出后，点击「同步 Studio 最新导出为成片」更新对比视频和下载文件。
    </div>
  ) : (
    <div className="wb-info-banner" role="status">
      <span>
        Studio 导出路径说明：在 Popost Video Studio 内点「导出」会输出到 Studio 导出目录（不会自动覆盖下方交付成片 <code>final.mp4</code>）。精修导出后，可点击下方「同步 Studio 最新导出为成片」更新并排对比与下载链接。
      </span>
    </div>
  );
  const showStudioNotice = Boolean(safeStudioUrl || studioSessionActive || studioExportAvailable);
  const comparison = (
    <>
      <div className="wb-card-title">
        {!director && <span>原片 vs 复刻成片并排同步对比</span>}
        <div className="wb-row">
          {durationSec !== null && (
            <span className="wb-badge wb-badge-muted">成片时长 {durationSec.toFixed(1)}s</span>
          )}
          {speechShare !== null && (
            <span className={`wb-badge ${speechShare < 0.7 ? 'wb-badge-warn' : 'wb-badge-ok'}`}>
              口播词级匹配 {Math.round(speechShare * 100)}%
            </span>
          )}
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={!hasAnyVideo}
            onClick={syncPlay}
          >
            ▶ 同步从头播放
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={!hasAnyVideo}
            onClick={syncPlayFromCurrent}
          >
            ▶ 从当前位置播放
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={!hasAnyVideo}
            onClick={syncPause}
          >
            ⏸ 暂停
          </button>
          <div className="wb-ab-audio" role="group" aria-label="监听音轨切换">
            <button
              type="button"
              className={`wb-btn wb-btn-sm${audioSource === 'ref' ? ' wb-ab-active' : ''}`}
              aria-pressed={audioSource === 'ref'}
              disabled={!hasAnyVideo}
              onClick={() => setAudioSource('ref')}
            >
              原片声
            </button>
            <button
              type="button"
              className={`wb-btn wb-btn-sm${audioSource === 'out' ? ' wb-ab-active' : ''}`}
              aria-pressed={audioSource === 'out'}
              disabled={!hasAnyVideo}
              onClick={() => setAudioSource('out')}
            >
              成片声
            </button>
          </div>
          {((director && frames && frames.total > 1 && fps >= 1 && fps <= 120) || hasAnyVideo) && <>
            <button type="button" className="wb-btn wb-btn-sm" title="快捷键 , 或 [" onClick={() => stepFrame(-1)}>上一帧</button>
            <button type="button" className="wb-btn wb-btn-sm" title="快捷键 . 或 ]" onClick={() => stepFrame(1)}>下一帧</button>
          </>}
          {hasAnyVideo && (
            <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />
          )}
        </div>
      </div>
      {!director && hasOutput && showStudioNotice && studioNotice}
      {voiceModeMismatchNotice && (
        <div className="wb-alert-warn" role="status">
          {voiceModeMismatchNotice}
        </div>
      )}

      {job.result?.studioModifiedAt && !studioExportAvailable && (
        <div className="wb-alert-warn" role="status">
          检测到 Studio 中有未导出的工程修改，请在 Studio 中点击「导出」后再同步为成片
        </div>
      )}

      {syncNotice && (
        <div
          className={syncNoticeWarn ? 'wb-alert-warn' : 'wb-badge wb-badge-ok'}
          role="status"
          style={syncNoticeWarn ? undefined : { alignSelf: 'flex-start', padding: '6px 10px' }}
        >
          {syncNotice}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="wb-alert-warn" role="status">
          <strong>质检说明：</strong>
          {warnings.join('；')}
        </div>
      )}
      <div className="wb-compare-grid">
        <div className="wb-field">
          <span className="wb-label">参考原片片段</span>
          {refClipSrc ? (
            failedMedia[refClipSrc] ? (
              <div className="wb-alert-warn wb-alert-dismissible" role="status">
                <span>参考片段加载失败。</span>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => retryMedia(refClipSrc)}>
                  重试
                </button>
              </div>
            ) : (
              <SafeAreaFrame preset={safeAreaPreset} canvas={compareCanvas}>
                <video
                  ref={refVideoEl}
                  controls
                  src={refClipSrc}
                  muted={audioSource !== 'ref'}
                  onPlay={() => {
                    setIsPlayingPair(true);
                    mirror(refVideoEl.current, outVideoEl.current, 'play');
                  }}
                  onPause={() => {
                    setIsPlayingPair(false);
                    mirror(refVideoEl.current, outVideoEl.current, 'pause');
                  }}
                  onSeeked={() => mirror(refVideoEl.current, outVideoEl.current, 'seek')}
                  onError={() => markMediaFailed(refClipSrc)}
                />
              </SafeAreaFrame>
            )
          ) : (
            <div className="wb-muted">无参考片段</div>
          )}
        </div>
        <div className="wb-field">
          <span className="wb-label">复刻成片 MP4</span>
          {outputSrc ? (
            failedMedia[outputSrc] ? (
              <div className="wb-alert-warn wb-alert-dismissible" role="status">
                <span>成片视频加载失败，请确认文件可用或重试。</span>
                <button type="button" className="wb-btn wb-btn-sm" onClick={() => retryMedia(outputSrc)}>
                  重试
                </button>
              </div>
            ) : (
              <SafeAreaFrame preset={safeAreaPreset} canvas={compareCanvas}>
                <video
                  ref={outVideoEl}
                  controls
                  src={outputSrc}
                  muted={audioSource !== 'out'}
                  onPlay={() => {
                    setIsPlayingPair(true);
                    mirror(outVideoEl.current, refVideoEl.current, 'play');
                  }}
                  onPause={() => {
                    setIsPlayingPair(false);
                    mirror(outVideoEl.current, refVideoEl.current, 'pause');
                  }}
                  onSeeked={() => {
                    if (rafSeekPendingRef.current) {
                      rafSeekPendingRef.current = false;
                      return;
                    }
                    mirror(outVideoEl.current, refVideoEl.current, 'seek');
                  }}
                  onError={() => markMediaFailed(outputSrc)}
                />
              </SafeAreaFrame>
            )
          ) : (
            <div className="wb-muted">尚未生成成片</div>
          )}
        </div>
      </div>
    </>
  );
  const emptyDraftDelivery = !hasAnyVideo;
  const blockedStudioAlert = safeBlockedStudioUrl ? (
    <div className="wb-alert-warn wb-alert-dismissible" role="status">
      <span>
        弹窗已被浏览器拦截，请手动打开：{' '}
        <a
          href={safeBlockedStudioUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: 'inherit', textDecoration: 'underline' }}
          onClick={() => {
            externalTabOpenedRef.current = true;
          }}
          onAuxClick={(e) => {
            if (e.button === 1) externalTabOpenedRef.current = true;
          }}
        >
          {safeBlockedStudioUrl}
        </a>
      </span>
      <button
        type="button"
        className="wb-alert-close"
        aria-label="关闭弹窗提示"
        onClick={() => setBlockedStudioUrl(null)}
      >
        ×
      </button>
    </div>
  ) : null;

  const tools = emptyDraftDelivery ? (
    <div className="wb-card wb-empty-state">
      <strong className="wb-empty-title">尚未生成复刻成片</strong>
      <p className="wb-muted" style={{ margin: 0 }}>
        完成成片渲染后，这里将提供原片/成片并排同步对比、逐帧检视、自动质检验收以及 Popost Video Studio 时间轴精修入口。
      </p>
      {onGoStep && (
        <div className="wb-row" style={{ marginTop: 4 }}>
          {job.plan ? (
            <>
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => onGoStep(isLocked ? 3 : 2)}
              >
                {isLocked ? '查看当前制作进度 →' : '前往步骤 ② 确认方案并生成 →'}
              </button>
              <button
                type="button"
                className="wb-btn"
                onClick={() => onGoStep(1)}
              >
                返回步骤 ①
              </button>
            </>
          ) : isLocked ? (
            <>
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => onGoStep(3)}
              >
                查看当前制作进度 →
              </button>
              <button
                type="button"
                className="wb-btn"
                onClick={() => onGoStep(1)}
              >
                返回步骤 ①
              </button>
            </>
          ) : (
            <button
              type="button"
              className="wb-btn wb-btn-primary"
              onClick={() => onGoStep(1)}
            >
              ← 前往步骤 ① 上传素材
            </button>
          )}
        </div>
      )}
    </div>
  ) : (
    <>
      {captionNotes.length > 0 && (
        <details className="wb-modal-details">
          <summary>未叠加新字幕（当前模式沿用原片画面）</summary>
          <div className="wb-label">{captionNotes.join(' ')}</div>
        </details>
      )}
      {quality}
      <div className="wb-card">
        {director ? (showStudioNotice ? studioNotice : null) : comparison}
        <div className="wb-row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
          <div className="wb-row">
            {!director && download}
            {deliveredIsClone && deliveredVoiceDownloadHref && (
              <a
                className="wb-btn"
                href={deliveredVoiceDownloadHref}
                download={`cloned-voice.${deliveredVoiceExt}`}
                style={{ textDecoration: 'none' }}
                title="当前成片使用克隆旁白模式渲染的音轨"
              >
                下载克隆音频 ({deliveredVoiceExt.toUpperCase()})
              </a>
            )}
            {job.anchorStrategy !== 'source_edit' && previewVoiceDownloadHref && (
              <a
                className="wb-btn"
                href={previewVoiceDownloadHref}
                download={`voice-preview.${previewVoiceExt}`}
                style={{ textDecoration: 'none' }}
                title="该文件为克隆试听或历史遗留音频，未混入当前成片"
              >
                试听音频 (未混入成片)
              </a>
            )}
          </div>

          <div className="wb-row">
            <button
              type="button"
              className={`wb-btn ${hasStudioExportNotice ? 'wb-btn-primary' : ''}`}
              onClick={() => void handleSyncStudioExport()}
              disabled={opBusy || !hasOutput || (!hasStudioExportNotice && !hasStudioSession)}
              title={
                isLocked
                  ? '任务运行中，暂不可同步 Studio 导出'
                  : draftBusy
                    ? '草稿导出进行中，请稍候'
                    : !hasOutput
                      ? '请先完成成片渲染'
                      : !hasStudioExportNotice && !hasStudioSession
                        ? '请先打开 Popost Studio 并完成一次导出后再同步'
                        : '将 Popost Studio 最新导出的 MP4 同步为当前交付成片'
              }
            >
              {syncingStudio
                ? '同步中...'
                : hasStudioExportNotice
                  ? '同步 Studio 最新导出为成片（有新导出）'
                  : '同步 Studio 最新导出为成片'}
            </button>
            <button
              type="button"
              className="wb-btn"
              onClick={() => void handleOpenStudio(true)}
              disabled={opBusy || !hasOutput}
              title={
                isLocked
                  ? '任务正在运行中，暂不可打开 Studio'
                  : !hasOutput
                    ? '请先完成成片渲染后再打开 Studio'
                    : undefined
              }
            >
              {openingStudio
                ? '启动 Studio...'
                : embedStudio
                  ? '刷新内嵌 Studio'
                  : safeStudioUrl
                    ? '展开内嵌 Studio'
                    : '内嵌打开 Studio'}
            </button>
            {!embedStudio && (safeStudioUrl || studioSessionActive) && !isLocked && (
              <button
                type="button"
                className="wb-btn"
                disabled={closeStudioBusy}
                onClick={handleCloseStudioSession}
              >
                {closingStudio ? '关闭中...' : '关闭 Studio 会话'}
              </button>
            )}
            <button
              type="button"
              className="wb-btn"
              onClick={() => void handleOpenStudio(false)}
              disabled={opBusy || !hasOutput}
              title={
                isLocked
                  ? '任务正在运行中，暂不可打开 Studio'
                  : !hasOutput
                    ? '请先完成成片渲染后再打开 Studio'
                    : undefined
              }
            >
              新标签页打开 Popost Studio ↗
            </button>
          </div>
        </div>

        {!director && hasOutput && hasPostProcessing && hasStudioSession && !hasStudioExportNotice && (
          <label className="wb-row" style={{ gap: 6, fontSize: 12, cursor: 'pointer', marginTop: 6 }}>
            <input
              type="checkbox"
              checked={skipPostProcessing}
              disabled={opBusy}
              onChange={(e) => setSkipPostProcessing(e.target.checked)}
            />
            <span>{skipPostProcessingLabel}</span>
          </label>
        )}

        {!director && blockedStudioAlert}
      </div>

      {hasOutput && (
        <section className="wb-card wb-draft-export-card" aria-label="免开 Studio 导出至剪映或 CapCut 草稿">
          <div className="wb-card-title" style={{ marginBottom: 4 }}>
            <span>一键直写剪映 / CapCut 草稿（免开 Studio）</span>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={isLocked || checkingDraftTargets || !hasOutput}
              onClick={() => void handleCheckDraftTargets()}
            >
              {checkingDraftTargets ? '检测中…' : '检测本机草稿箱'}
            </button>
          </div>
          <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={opBusy || !hasOutput || Boolean(jianyingDisabledReason)}
              title={jianyingDisabledReason}
              onClick={() => void handleExportDraft('jianying')}
            >
              {exportingDraftTarget === 'jianying' && draftExportAction === 'export' ? '正在写入剪映草稿…' : '导出至剪映草稿'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={opBusy || !hasOutput || Boolean(capcutDisabledReason)}
              title={capcutDisabledReason}
              onClick={() => void handleExportDraft('capcut')}
            >
              {exportingDraftTarget === 'capcut' && draftExportAction === 'export' ? '正在写入 CapCut 草稿…' : '导出至 CapCut 草稿'}
            </button>
            {draftTargets?.map((app) => (
              <span
                key={app.target}
                className={`wb-badge ${app.usable ? 'wb-badge-ok' : 'wb-badge-muted'}`}
                title={app.error || app.root || getDraftTargetDisabledReason(app.target) || undefined}
              >
                {app.label}：{app.usable ? (app.running ? '已安装 · 运行中' : '已安装') : (app.supported ? '未安装或不可用' : '当前系统不支持')}
              </span>
            ))}
          </div>
          <span className="wb-muted" style={{ fontSize: 12 }}>
            直接把工程视频分段、音轨与字幕写入本机剪映 / CapCut 草稿目录；如含独立配音或分离 BGM 将一并附带说明而不改动原片。
          </span>
          {draftExportError && (
            <div className="wb-alert-err" role="alert">
              {draftExportError}
            </div>
          )}
          {draftExportResult && (
            <div className="wb-info-banner wb-draft-export-result" role="status">
              <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong>
                  已保存 {draftExportResult.productLabel} 草稿：{draftExportResult.name}
                </strong>
                {draftExportResult.canOpen && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    disabled={opBusy}
                    onClick={() => void handleExportDraft(draftExportResult.target, { open: true, receiptId: draftExportResult.receiptId })}
                  >
                    {exportingDraftTarget === draftExportResult.target && draftExportAction === 'open'
                      ? '正在启动…'
                      : `打开 / 重启${draftExportResult.productLabel}`}
                  </button>
                )}
              </div>
              <div className="wb-muted" style={{ fontSize: 12 }}>
                片段 {draftExportResult.clips} · 音轨 {draftExportResult.audio} · 字幕 {draftExportResult.captions}
                {draftExportResult.productRunning && !draftExportResult.open ? '（目标软件当前运行中，重启后可在草稿列表看到新草稿）' : ''}
              </div>
              <div className="wb-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <code className="wb-draft-path" style={{ flex: '1 1 auto', minWidth: 0 }}>
                  {draftExportResult.directory}
                </code>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  style={{ flexShrink: 0 }}
                  onClick={() => void handleCopyDraftPath(draftExportResult.directory)}
                >
                  {draftPathCopyStatus === 'copied'
                    ? '已复制'
                    : draftPathCopyStatus === 'failed'
                      ? '请手动复制'
                      : '复制路径'}
                </button>
              </div>
              {draftExportResult.open && (
                <div className={draftExportResult.open.ok ? 'wb-muted' : 'wb-alert-warn'} style={{ fontSize: 12 }}>
                  {draftExportResult.open.ok
                    ? (draftExportResult.open.restarted ? `已重启${draftExportResult.productLabel}。` : `已打开${draftExportResult.productLabel}。`)
                    : draftExportResult.open.quitPending
                      ? `草稿已保存，但${draftExportResult.productLabel}尚未完成退出；请手动关闭后再重新打开。`
                      : (draftExportResult.open.message || `草稿已保存，请手动打开${draftExportResult.productLabel}。`)}
                </div>
              )}
              {draftExportResult.companions && draftExportResult.companions.items.length > 0 && (
                <ul className="wb-draft-companions">
                  {draftExportResult.companions.items.map((item) => (
                    <li key={`${item.kind}-${item.sourceRelPath ?? item.label}`}>
                      <strong>{item.label}：</strong>
                      {item.note}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      {hasOutput &&
        job.anchorStrategy === 'source_edit' &&
        job.recipe &&
        job.plan &&
        (job.recipe.layers.length > 1 || isHybridWindowJob(job, job.plan)) && (
          <LayerRedoPanel
            job={job}
            config={config}
            disabled={opBusy}
            onJobUpdated={onJobUpdated}
            onGoStep={onGoStep}
            onError={onError}
          />
        )}

      {hasOutput && (
        <ConsentManifestCard job={job} disabled={opBusy} onError={onError} />
      )}

      {reviewSheetSrc && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>成片抽帧质检图</span>
            {durationSec !== null && <span className="wb-muted">{durationSec.toFixed(1)}s</span>}
          </div>
          {failedMedia[reviewSheetSrc] ? (
            <div className="wb-alert-warn wb-alert-dismissible" role="status">
              <span>质检图加载失败，请确认文件可用或重试。</span>
              <button type="button" className="wb-btn wb-btn-sm" onClick={() => retryMedia(reviewSheetSrc)}>
                重试
              </button>
            </div>
          ) : (
            <img
              className="wb-media-frame"
              src={reviewSheetSrc}
              alt="成片抽帧质检"
              onError={() => markMediaFailed(reviewSheetSrc)}
            />
          )}
        </div>
      )}
    </>
  );

  const directorActions = director ? (
    <>
      {job.plan && onGoStep && (
        <button
          type="button"
          className="wb-btn wb-btn-sm"
          disabled={opBusy}
          onClick={() => onGoStep(2)}
        >
          {job.anchorStrategy === 'source_edit' ? '返回②修改整段编辑指令' : '返回②修改方案'}
        </button>
      )}
      <button
        type="button"
        className="wb-btn wb-btn-sm"
        disabled={opBusy || !hasOutput}
        onClick={() => void handleOpenStudio(false)}
      >
        {openingStudio ? '启动 Studio...' : '在 Studio 精修 ↗'}
      </button>
      {(hasStudioExportNotice || hasStudioSession) && (
        <button
          type="button"
          className={`wb-btn wb-btn-sm${hasStudioExportNotice ? ' wb-btn-primary' : ''}`}
          disabled={opBusy || !hasOutput}
          onClick={() => void handleSyncStudioExport()}
        >
          {syncingStudio
            ? '同步中...'
            : hasStudioExportNotice
              ? '同步 Studio 最新导出（有新导出）'
              : '同步 Studio 最新导出'}
        </button>
      )}
      {hasOutput && hasPostProcessing && hasStudioSession && !hasStudioExportNotice && (
        <label className="wb-row" style={{ gap: 6, fontSize: 12, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={skipPostProcessing}
            disabled={opBusy}
            onChange={(e) => setSkipPostProcessing(e.target.checked)}
          />
          <span>{skipPostProcessingLabel}</span>
        </label>
      )}
      {!embedStudio && (safeStudioUrl || studioSessionActive) && !isLocked && (
        <button
          type="button"
          className="wb-btn wb-btn-sm"
          disabled={closeStudioBusy}
          onClick={handleCloseStudioSession}
        >
          {closingStudio ? '关闭中...' : '关闭 Studio 会话'}
        </button>
      )}
      {job.result?.quality?.status === 'needs_review' &&
        job.result.quality.canApprove &&
        job.result.quality.artifactHash && (
        <button
          type="button"
          className="wb-btn wb-btn-sm wb-btn-primary"
          disabled={opBusy}
          onClick={() => void handleQuality('approve')}
        >
          {checking === 'approve' ? '提交中…' : '人工验收通过'}
        </button>
      )}
    </>
  ) : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {orphanedBudgetCount > 0 && (
        <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span>
            检测到 <strong>{orphanedBudgetCount}</strong> 条中断待核对的计费预留（状态：待核销未决预留）。请先核对平台账单后手动解锁额度：
          </span>
          <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={opBusy}
              onClick={() => void handleResolveOrphanedBudget('committed')}
            >
              核对后记为已结算
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={opBusy}
              onClick={() => void handleResolveOrphanedBudget('released')}
            >
              确认未扣费并释放额度
            </button>
          </div>
        </div>
      )}

      {hasOutput && hasStudioExportNotice && (
        <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span>
              <strong>检测到 Studio 新导出成片</strong>
              {studioExportReady
                ? `（${studioExportReady.relPath.split('/').pop()} · ${(studioExportReady.sizeBytes / (1024 * 1024)).toFixed(2)} MB）`
                : ''}
              ，不会自动覆盖交付成片 <code>final.mp4</code>。
            </span>
            <button
              type="button"
              className="wb-btn wb-btn-primary wb-btn-sm"
              disabled={opBusy}
              onClick={() => void handleSyncStudioExport()}
            >
              {syncingStudio ? '同步中...' : '一键同步并更新交付成片'}
            </button>
          </div>
          {hasPostProcessing && (
            <label className="wb-row" style={{ gap: 6, fontSize: 12, cursor: 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={skipPostProcessing}
                disabled={opBusy}
                onChange={(e) => setSkipPostProcessing(e.target.checked)}
              />
              <span>{skipPostProcessingLabel}</span>
            </label>
          )}
        </div>
      )}

      {director ? (
        <DirectorDelivery key={job.id} report={job.result?.quality} scenes={director.scenes}
          comparison={comparison} download={download} actions={directorActions} notice={blockedStudioAlert} onSeek={seekBoth}>
          {tools}
        </DirectorDelivery>
      ) : tools}

      {job.result?.outputMp4Url && onDerivedJob && (
        <>
          {deliveryBlocked && (
            <div className="wb-alert-warn" role="status">
              当前成片质检未通过（待修改），继续接力派生可能将当前问题带入下游任务。
            </div>
          )}
          <JobRelayBar
            jobId={job.id}
            disabled={isLocked}
            onDerivedJob={onDerivedJob}
            onDerivedVariants={onDerivedVariants}
            onError={onError}
          />
        </>
      )}

      {embedStudio && safeStudioUrl && !isLocked && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>Popost Video Studio ({safeStudioUrl})</span>
            <div className="wb-row">
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => {
                  setEmbedStudio(false);
                }}
              >
                收起视图
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={closeStudioBusy}
                onClick={handleCloseStudioSession}
              >
                {closingStudio ? '关闭中...' : '关闭 Studio 会话'}
              </button>
            </div>
          </div>
          <iframe
            key={studioReloadKey}
            className="wb-studio-iframe"
            src={withCacheBuster(safeStudioUrl, String(studioReloadKey))}
            title="Popost Video Studio"
            sandbox="allow-scripts allow-same-origin allow-downloads allow-popups"
            allow="clipboard-write"
            referrerPolicy="no-referrer"
          />
        </div>
      )}
    </div>
  );
}
