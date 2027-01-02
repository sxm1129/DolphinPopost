import { useCallback, useEffect, useRef, useState } from 'react';
import { defaultVideoModel, pickSupportedVideoResolution } from '../../shared/portrait-model.ts';
import type { BudgetSummary, GroupedModels, JobEvent, JobRecord, StudioExportReadyEvent, WorkbenchPublicConfig } from '../../shared/types.ts';
import { api, ApiError, DEFAULT_JOB_TITLE, EMPTY_MODELS, FALLBACK_CONFIG, type MaaSConnectionState } from './api.ts';
import { ConfirmDialogProvider, useConfirmDialog } from './components/ConfirmDialog.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { RightPreviewPanel } from './components/RightPreviewPanel.tsx';
import { SettingsDrawer } from './components/SettingsDrawer.tsx';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import { SidebarJobs, type CreateJobEntry } from './components/SidebarJobs.tsx';
import { ScenarioLauncher } from './components/ScenarioLauncher.tsx';
import { Step1Inputs } from './components/Step1Inputs.tsx';
import { Step2ReviewPlan } from './components/Step2ReviewPlan.tsx';
import { Step3Progress } from './components/Step3Progress.tsx';
import { Step4Deliver } from './components/Step4Deliver.tsx';
import { shouldApplyServerJob } from './hooks/useJobDraft.ts';

type ActiveStep = 1 | 2 | 3 | 4;

export const JOBS_API_MAX_LIMIT = 200;
const JOBS_PAGE_SIZE = 50;

export async function fetchJobsUpToCount(
  listJobs: (params: { limit: number; offset: number }) => Promise<{ jobs: JobRecord[]; total: number }>,
  targetCount: number,
  maxPageSize = JOBS_API_MAX_LIMIT,
): Promise<{ jobs: JobRecord[]; total: number }> {
  const goal = Math.max(1, Math.floor(targetCount));
  const pageLimit = Math.max(1, Math.min(JOBS_API_MAX_LIMIT, Math.floor(maxPageSize)));
  const collected: JobRecord[] = [];
  const seenIds = new Set<string>();
  let offset = 0;
  let total = 0;

  while (collected.length < goal) {
    const limit = Math.min(pageLimit, goal - collected.length);
    const page = await listJobs({ limit, offset });
    total = page.total;
    if (page.jobs.length === 0) break;
    for (const job of page.jobs) {
      if (!seenIds.has(job.id)) {
        seenIds.add(job.id);
        collected.push(job);
      }
    }
    offset += page.jobs.length;
    if (offset >= total) break;
  }

  return { jobs: collected, total };
}

const RUNNING_STATUSES: ReadonlySet<JobRecord['status']> = new Set([
  'queued',
  'analyzing',
  'generating',
  'rendering',
]);

function inferStep(job: JobRecord): ActiveStep {
  if (job.status === 'completed') return 4;
  if (RUNNING_STATUSES.has(job.status) || job.status === 'failed' || job.status === 'cancelled') {
    return 3;
  }
  if (job.status === 'awaiting_confirm' || job.plan) return 2;
  return 1;
}

function stepForStatusTransition(status: JobRecord['status']): ActiveStep | null {
  if (status === 'awaiting_confirm') return 2;
  if (status === 'completed') return 4;
  if (RUNNING_STATUSES.has(status) || status === 'failed' || status === 'cancelled') {
    return 3;
  }
  return null;
}

function shouldAutoJumpStep(prevStatus: JobRecord['status'] | null, nextStatus: JobRecord['status']): ActiveStep | null {
  if (prevStatus === null || prevStatus === nextStatus) return null;
  if (RUNNING_STATUSES.has(prevStatus) && RUNNING_STATUSES.has(nextStatus)) return null;
  return stepForStatusTransition(nextStatus);
}

function mergeEvents(prev: JobEvent[], incoming: JobEvent[]): JobEvent[] {
  if (incoming.length === 0) return prev;
  const byId = new Map<number, JobEvent>();
  for (const ev of prev) {
    if (typeof ev.id === 'number') byId.set(ev.id, ev);
  }
  for (const ev of incoming) {
    if (typeof ev.id === 'number') byId.set(ev.id, ev);
  }
  return Array.from(byId.values())
    .sort((a, b) => a.id - b.id)
    .slice(-200);
}

function mergeJobsById(existing: JobRecord[], incoming: JobRecord[]): JobRecord[] {
  const byId = new Map<string, JobRecord>();
  const order: string[] = [];
  for (const job of existing) {
    byId.set(job.id, job);
    order.push(job.id);
  }
  for (const job of incoming) {
    const prev = byId.get(job.id);
    if (!prev) {
      byId.set(job.id, job);
      order.push(job.id);
    } else if (shouldApplyServerJob(prev, job)) {
      byId.set(job.id, job);
    }
  }
  return order.map((id) => byId.get(id)!);
}

function safeParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function App() {
  return (
    <ConfirmDialogProvider>
      <AppContent />
    </ConfirmDialogProvider>
  );
}

function AppContent() {
  const confirmDialog = useConfirmDialog();
  const [config, setConfig] = useState<WorkbenchPublicConfig | null>(null);
  const [configLoadFailed, setConfigLoadFailed] = useState(false);
  const [maasState, setMaasState] = useState<MaaSConnectionState>('unconfigured');
  const [maasError, setMaasError] = useState('');
  const [models, setModels] = useState<GroupedModels>(EMPTY_MODELS);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [jobsTotal, setJobsTotal] = useState(0);
  const [loadingMoreJobs, setLoadingMoreJobs] = useState(false);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [step, setStep] = useState<ActiveStep>(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [sseReconnecting, setSseReconnecting] = useState(false);
  const [sseDisconnected, setSseDisconnected] = useState(false);
  const [sseNonce, setSseNonce] = useState(0);
  const [dismissedStatusKey, setDismissedStatusKey] = useState('');
  const [activeStudioJobIds, setActiveStudioJobIds] = useState<string[]>([]);
  const [studioExportReadyByJob, setStudioExportReadyByJob] = useState<Record<string, StudioExportReadyEvent>>({});
  const [rightPanelPref, setRightPanelPref] = useState<'auto' | 'open' | 'collapsed'>('auto');
  const [creatingJob, setCreatingJob] = useState(false);

  const selectSeqRef = useRef(0);
  const creatingJobRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const lastJobListRefreshAtRef = useRef(0);
  const deletedJobIdsRef = useRef<Set<string>>(new Set());
  const maasFetchSeqRef = useRef(0);
  const initialCatalog = useRef<Promise<GroupedModels> | null>(null);
  const runningJobs = useRef(new Set<string>());
  useEffect(() => {
    const finished = jobs.some(job => job.status === 'completed' && runningJobs.current.has(job.id));
    runningJobs.current = new Set(jobs.filter(job => RUNNING_STATUSES.has(job.status)).map(job => job.id));
    if (!finished) return;
    const seq = maasFetchSeqRef.current;
    void api.listMaasModels().then(catalog => {
      if (seq === maasFetchSeqRef.current && !catalog.unconfigured) setModels(catalog);
    }).catch(() => { /* History is advisory. Keep the last usable catalog. */ });
  }, [jobs]);
  const jobsCountRef = useRef(JOBS_PAGE_SIZE);
  const prevStatusRef = useRef<JobRecord['status'] | null>(null);
  const activeJobRef = useRef<JobRecord | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const studioHeartbeatFailuresRef = useRef<Map<string, number>>(new Map());
  const mainRef = useRef<HTMLElement | null>(null);
  const jobsRef = useRef<JobRecord[]>([]);
  const beforeLeaveStepRef = useRef<(() => Promise<boolean | 'busy'>) | null>(null);
  const beforeLeaveDiscardRef = useRef<(() => void) | null>(null);
  const leavingPromiseRef = useRef<{ jobId: string | null; promise: Promise<boolean> } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  activeJobRef.current = activeJob;
  activeJobIdRef.current = activeJob?.id ?? null;
  jobsRef.current = jobs;
  jobsCountRef.current = Math.max(JOBS_PAGE_SIZE, jobs.length);

  const registerBeforeLeave = useCallback((fn: (() => Promise<boolean | 'busy'>) | null) => {
    beforeLeaveStepRef.current = fn;
  }, []);

  const registerDiscardChanges = useCallback((fn: (() => void) | null) => {
    beforeLeaveDiscardRef.current = fn;
  }, []);

  const refreshJobList = useCallback(async (): Promise<JobRecord[] | null> => {
    const seq = ++refreshSeqRef.current;
    const page = await fetchJobsUpToCount(
      api.listJobs,
      Math.max(JOBS_PAGE_SIZE, jobsCountRef.current),
    );
    if (seq !== refreshSeqRef.current) return null;
    const filtered = page.jobs.filter((j) => !deletedJobIdsRef.current.has(j.id));
    const removedCount = page.jobs.length - filtered.length;
    setJobs((prev) => {
      const prevById = new Map(prev.map((j) => [j.id, j]));
      return filtered.map((incoming) => {
        const existing = prevById.get(incoming.id);
        return existing && !shouldApplyServerJob(existing, incoming) ? existing : incoming;
      });
    });
    setJobsTotal(Math.max(0, page.total - removedCount));
    lastJobListRefreshAtRef.current = Date.now();
    return filtered;
  }, []);

  const handleLoadMoreJobs = useCallback(async () => {
    if (loadingMoreJobs) return;
    const seq = refreshSeqRef.current;
    setLoadingMoreJobs(true);
    try {
      const page = await api.listJobs({ limit: JOBS_PAGE_SIZE, offset: jobs.length });
      if (seq !== refreshSeqRef.current) return;
      const filtered = page.jobs.filter((j) => !deletedJobIdsRef.current.has(j.id));
      const removedCount = page.jobs.length - filtered.length;
      setJobs((prev) => mergeJobsById(prev, filtered));
      setJobsTotal(Math.max(0, page.total - removedCount));
    } catch (e) {
      if (seq === refreshSeqRef.current && mountedRef.current) {
        setErrorMsg(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setLoadingMoreJobs(false);
    }
  }, [loadingMoreJobs, jobs.length]);

  const handleStudioSessionChange = useCallback((jobId: string, active: boolean) => {
    studioHeartbeatFailuresRef.current.delete(jobId);
    setActiveStudioJobIds((prev) => {
      if (active) {
        return prev.includes(jobId) ? prev : [...prev, jobId];
      }
      return prev.includes(jobId) ? prev.filter((id) => id !== jobId) : prev;
    });
  }, []);

  const handleResetHome = useCallback(() => {
    selectSeqRef.current += 1;
    leavingPromiseRef.current = null;
    beforeLeaveStepRef.current = null;
    beforeLeaveDiscardRef.current = null;
    prevStatusRef.current = null;
    activeJobRef.current = null;
    activeJobIdRef.current = null;
    setActiveJob(null);
    setEvents([]);
    setStep(1);
    setErrorMsg('');
    setSseReconnecting(false);
    setSseDisconnected(false);
  }, []);

  const clearStudioExportReady = useCallback((jobId: string, maxMtimeMs?: number) => {
    setStudioExportReadyByJob((prev) => {
      const existing = prev[jobId];
      if (!existing) return prev;
      if (maxMtimeMs !== undefined && existing.mtimeMs > maxMtimeMs) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
  }, []);

  const handleBudgetSummaryUpdated = useCallback((summary: BudgetSummary) => {
    const {
      jobOrphanedCount: _jobOrphaned,
      jobBillableUnitsUsed: _jobUnitsUsed,
      jobBillableUnitsLimit: _jobUnitsLimit,
      ...globalSummary
    } = summary;
    void _jobOrphaned;
    void _jobUnitsUsed;
    void _jobUnitsLimit;
    setConfig((prev) => (prev ? { ...prev, budgetSummary: globalSummary } : prev));
  }, []);

  const applyServerJob = useCallback((updated: JobRecord) => {
    if (deletedJobIdsRef.current.has(updated.id)) return false;
    if (RUNNING_STATUSES.has(updated.status)) {
      handleStudioSessionChange(updated.id, false);
      clearStudioExportReady(updated.id);
    } else if (updated.result === null || updated.result?.studioExportAvailable === false) {
      clearStudioExportReady(updated.id);
    }
    setJobs((prev) =>
      prev.map((j) => (j.id === updated.id && shouldApplyServerJob(j, updated) ? updated : j)),
    );

    const currentActive = activeJobRef.current;
    if (currentActive?.id === updated.id && shouldApplyServerJob(currentActive, updated)) {
      const prevStatus = prevStatusRef.current;
      prevStatusRef.current = updated.status;
      activeJobRef.current = updated;
      setActiveJob(updated);
      if (updated.status !== prevStatus) {
        if (updated.status === 'awaiting_confirm' || updated.status === 'completed') {
          setErrorMsg('');
        }
        const target = shouldAutoJumpStep(prevStatus, updated.status);
        if (target !== null) setStep(target);
      }
      return true;
    }
    return false;
  }, [handleStudioSessionChange, clearStudioExportReady]);

  useEffect(() => {
    let cancelled = false;
    const initRefreshSeq = refreshSeqRef.current;
    void (async () => {
      const [cfgRes, listRes] = await Promise.allSettled([
        api.getConfig(),
        api.listJobs({ limit: JOBS_PAGE_SIZE, offset: 0 }),
      ]);
      if (cancelled) return;

      if (cfgRes.status === 'fulfilled') {
        const cfg = cfgRes.value;
        setConfig(cfg);
        setConfigLoadFailed(false);
        if (cfg.baseUrl && cfg.hasApiKey) {
          const maasSeq = ++maasFetchSeqRef.current;
          setMaasState('checking');
          const pending = api.listMaasModels();
          initialCatalog.current = pending;
          pending.then((m) => {
              if (cancelled || maasSeq !== maasFetchSeqRef.current) return;
              if (m.unconfigured) {
                setModels(EMPTY_MODELS);
                setMaasState('unconfigured');
                setMaasError('');
              } else {
                setModels(m);
                setMaasState('connected');
                setMaasError('');
              }
            })
            .catch((e) => {
              if (cancelled || maasSeq !== maasFetchSeqRef.current) return;
              setModels(EMPTY_MODELS);
              setMaasState('error');
              setMaasError(e instanceof Error ? e.message : String(e));
            }).finally(() => {
              if (initialCatalog.current === pending) initialCatalog.current = null;
            });
        } else {
          setMaasState('unconfigured');
        }
      } else {
        setConfig(FALLBACK_CONFIG);
        setConfigLoadFailed(true);
        setMaasState('error');
        const reason = cfgRes.reason instanceof Error ? cfgRes.reason.message : String(cfgRes.reason);
        setMaasError(reason);
        setErrorMsg(`读取配置失败：${reason}`);
      }

      if (listRes.status === 'fulfilled') {
        if (refreshSeqRef.current === initRefreshSeq) {
          const filtered = listRes.value.jobs.filter((j) => !deletedJobIdsRef.current.has(j.id));
          const removedCount = listRes.value.jobs.length - filtered.length;
          setJobs(filtered);
          setJobsTotal(Math.max(0, listRes.value.total - removedCount));
          const first = filtered[0];
          if (first && selectSeqRef.current === 0) {
            try {
              const detail = await api.getJob(first.id);
              if (cancelled || selectSeqRef.current !== 0 || deletedJobIdsRef.current.has(detail.job.id)) return;
              if (!shouldApplyServerJob(activeJobRef.current, detail.job)) return;
              prevStatusRef.current = detail.job.status;
              activeJobRef.current = detail.job;
              activeJobIdRef.current = detail.job.id;
              setActiveJob(detail.job);
              setEvents(detail.events);
              setStep(inferStep(detail.job));
            } catch (e) {
              if (!cancelled && selectSeqRef.current === 0) {
                setErrorMsg(e instanceof Error ? e.message : String(e));
              }
            }
          }
        }
      } else {
        const reason = listRes.reason instanceof Error ? listRes.reason.message : String(listRes.reason);
        setErrorMsg(`加载任务列表失败：${reason}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Subscribe to SSE for active job
  useEffect(() => {
    if (!activeJob?.id) {
      setSseReconnecting(false);
      setSseDisconnected(false);
      return;
    }
    let closed = false;
    const jobId = activeJob.id;
    const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);

    es.onopen = () => {
      if (closed) return;
      setSseReconnecting(false);
      setSseDisconnected(false);
    };

    es.onerror = () => {
      if (closed) return;
      if (es.readyState === EventSource.CLOSED) {
        setSseReconnecting(false);
        setSseDisconnected(true);
        es.close();
        void refreshJobList().catch(() => undefined);
        void api
          .getJob(jobId)
          .then((detail) => {
            if (
              closed ||
              !mountedRef.current ||
              activeJobIdRef.current !== jobId ||
              deletedJobIdsRef.current.has(jobId)
            ) {
              return;
            }
            if (!detail?.job || detail.job.id !== jobId) return;
            applyServerJob(detail.job);
            if (Array.isArray(detail.events)) {
              setEvents((prev) => mergeEvents(prev, detail.events));
            }
          })
          .catch(() => undefined);
        return;
      }
      setSseReconnecting(true);
    };

    es.addEventListener('snapshot', (e) => {
      if (closed) return;
      const payload = safeParseJson<{ job: JobRecord; events: JobEvent[] }>((e as MessageEvent).data);
      if (!payload?.job || payload.job.id !== activeJobIdRef.current) return;
      setSseReconnecting(false);
      setSseDisconnected(false);
      applyServerJob(payload.job);
      setEvents((prev) => mergeEvents(prev, Array.isArray(payload.events) ? payload.events : []));
      const listed = jobsRef.current.find((j) => j.id === payload.job.id);
      const recentlyRefreshed = Date.now() - lastJobListRefreshAtRef.current < 1000;
      const alreadySynced =
        listed &&
        listed.status === payload.job.status &&
        listed.updatedAt === payload.job.updatedAt;
      if (!recentlyRefreshed || !alreadySynced) {
        void refreshJobList().catch(() => undefined);
      }
    });

    es.addEventListener('job', (e) => {
      if (closed) return;
      const updated = safeParseJson<JobRecord>((e as MessageEvent).data);
      if (!updated?.id || updated.id !== activeJobIdRef.current) return;
      setSseReconnecting(false);
      setSseDisconnected(false);
      const prevStatus = prevStatusRef.current;
      const applied = applyServerJob(updated);
      if (applied && updated.status !== prevStatus) {
        void refreshJobList().catch(() => undefined);
      }
    });

    es.addEventListener('log', (e) => {
      if (closed) return;
      const ev = safeParseJson<JobEvent>((e as MessageEvent).data);
      if (!ev || typeof ev.id !== 'number' || ev.jobId !== activeJobIdRef.current) return;
      setEvents((prev) => (prev.some((x) => x.id === ev.id) ? prev : [...prev.slice(-199), ev]));
    });

    es.addEventListener('studio_export_ready', (e) => {
      if (closed) return;
      const ev = safeParseJson<StudioExportReadyEvent>((e as MessageEvent).data);
      if (!ev || typeof ev.relPath !== 'string' || ev.jobId !== activeJobIdRef.current) return;
      setStudioExportReadyByJob((prev) => {
        const existing = prev[ev.jobId];
        if (existing && existing.mtimeMs > ev.mtimeMs) return prev;
        return { ...prev, [ev.jobId]: ev };
      });
    });

    return () => {
      closed = true;
      setSseReconnecting(false);
      es.close();
    };
  }, [activeJob?.id, sseNonce, refreshJobList, applyServerJob]);

  // Periodically refresh sidebar job list when non-active jobs are running in the background
  const hasInactiveRunningJob = jobs.some(
    (j) =>
      j.id !== activeJob?.id &&
      (j.status === 'queued' || j.status === 'analyzing' || j.status === 'generating' || j.status === 'rendering'),
  );
  useEffect(() => {
    if (!hasInactiveRunningJob) return;
    const timer = window.setInterval(() => {
      void refreshJobList().catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasInactiveRunningJob, refreshJobList]);

  // Keep all active external/collapsed/background Studio sessions alive even after switching steps or jobs
  useEffect(() => {
    if (activeStudioJobIds.length === 0) return;
    let disposed = false;
    const inFlightIds = new Set<string>();

    const sendHeartbeats = () => {
      for (const targetJobId of activeStudioJobIds) {
        if (disposed || inFlightIds.has(targetJobId)) continue;
        const knownJob = jobsRef.current.find((j) => j.id === targetJobId);
        if (
          deletedJobIdsRef.current.has(targetJobId) ||
          (knownJob && RUNNING_STATUSES.has(knownJob.status))
        ) {
          handleStudioSessionChange(targetJobId, false);
          continue;
        }
        inFlightIds.add(targetJobId);
        void api
          .touchStudioSession(targetJobId)
          .then((res) => {
            if (disposed || !mountedRef.current) return;
            studioHeartbeatFailuresRef.current.delete(targetJobId);
            if (!res.active) {
              handleStudioSessionChange(targetJobId, false);
              if (activeJobIdRef.current === targetJobId) {
                setErrorMsg('Studio 会话已关闭或超时回收，如需继续编辑请重新打开。');
              }
            }
          })
          .catch((e) => {
            if (disposed || !mountedRef.current) return;
            const status = e instanceof ApiError ? e.status : undefined;
            const label = knownJob?.title ? `任务「${knownJob.title}」` : `任务 ${targetJobId}`;
            if (status === 404 || status === 410) {
              handleStudioSessionChange(targetJobId, false);
              setErrorMsg(`${label}的 Studio 会话已失效（HTTP ${status}），已停止保活轮询，如需继续编辑请重新打开。`);
              return;
            }
            const failures = (studioHeartbeatFailuresRef.current.get(targetJobId) ?? 0) + 1;
            if (failures >= 3) {
              handleStudioSessionChange(targetJobId, false);
              const detail = e instanceof Error ? e.message : String(e);
              setErrorMsg(`${label}的 Studio 心跳连续失败 ${failures} 次（${detail}），已停止轮询，请检查服务状态后重新打开 Studio。`);
              return;
            }
            studioHeartbeatFailuresRef.current.set(targetJobId, failures);
          })
          .finally(() => {
            inFlightIds.delete(targetJobId);
          });
      }
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeats();
      }
    };

    const timer = window.setInterval(sendHeartbeats, 5_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [activeStudioJobIds, handleStudioSessionChange]);

  // Refresh active job when returning to Step 4 tab/window (e.g. from Studio tab)
  const activeJobId = activeJob?.id ?? null;
  useEffect(() => {
    if (step !== 4 || !activeJobId) return;
    let disposed = false;
    let lastFetchAt = 0;
    let inFlight = false;
    const refresh = () => {
      if (disposed || inFlight) return;
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFetchAt < 1500) return;
      lastFetchAt = now;
      inFlight = true;
      void api
        .getJob(activeJobId)
        .then((detail) => {
          if (disposed || activeJobIdRef.current !== activeJobId) return;
          applyServerJob(detail.job);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };
    const onFocus = () => refresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [step, activeJobId, applyServerJob]);

  useEffect(() => {
    const preventNav = (e: DragEvent) => {
      const types = Array.from(e.dataTransfer?.types ?? []);
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable),
      );
      if (types.includes('Files') || (!isEditable && types.includes('text/uri-list'))) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', preventNav);
    window.addEventListener('drop', preventNav);
    return () => {
      window.removeEventListener('dragover', preventNav);
      window.removeEventListener('drop', preventNav);
    };
  }, []);

  const confirmLeaveCurrentStep = async (): Promise<boolean> => {
    const jobIdAtStart = activeJobIdRef.current;
    if (leavingPromiseRef.current && leavingPromiseRef.current.jobId === jobIdAtStart) {
      return leavingPromiseRef.current.promise;
    }
    const leaveFn = beforeLeaveStepRef.current;
    const discardFn = beforeLeaveDiscardRef.current;
    if (!leaveFn) return true;
    const isStale = () =>
      activeJobIdRef.current !== jobIdAtStart ||
      (jobIdAtStart !== null && deletedJobIdsRef.current.has(jobIdAtStart));
    const entry: { jobId: string | null; promise: Promise<boolean> } = {
      jobId: jobIdAtStart,
      promise: Promise.resolve(false),
    };
    const promise = (async () => {
      const ok = await leaveFn().catch(() => false as const);
      if (isStale()) return false;
      if (ok === true) return true;
      if (ok === 'busy') return false;
      const discard = await confirmDialog({
        title: '放弃未保存修改？',
        message: '当前有未保存修改且保存失败，是否放弃修改并离开？',
        confirmLabel: '放弃并离开',
        cancelLabel: '留在当前页',
        danger: true,
      });
      if (isStale()) return false;
      if (discard) {
        discardFn?.();
        setErrorMsg('');
      }
      return discard;
    })();
    entry.promise = promise;
    leavingPromiseRef.current = entry;
    try {
      return await promise;
    } finally {
      if (leavingPromiseRef.current === entry) {
        leavingPromiseRef.current = null;
      }
    }
  };

  const handleStepChange = async (nextStep: ActiveStep) => {
    if (nextStep === step) return;
    const seq = ++selectSeqRef.current;
    const jobIdAtStart = activeJobIdRef.current;
    const canLeave = await confirmLeaveCurrentStep();
    if (!canLeave || seq !== selectSeqRef.current || activeJobIdRef.current !== jobIdAtStart) {
      return;
    }
    setErrorMsg('');
    setStep(nextStep);
  };

  const handleSelectJob = async (jobId: string, opts?: { preserveError?: boolean }) => {
    if (deletedJobIdsRef.current.has(jobId)) return;
    if (jobId === activeJobIdRef.current && !opts?.preserveError) {
      selectSeqRef.current += 1;
      return;
    }
    const seq = ++selectSeqRef.current;
    if (activeJobIdRef.current) {
      const canLeave = await confirmLeaveCurrentStep();
      if (!canLeave || seq !== selectSeqRef.current || deletedJobIdsRef.current.has(jobId)) return;
    }
    if (seq !== selectSeqRef.current || deletedJobIdsRef.current.has(jobId)) return;
    if (!opts?.preserveError) {
      setErrorMsg('');
    }
    setSseDisconnected(false);
    try {
      const detail = await api.getJob(jobId);
      if (seq !== selectSeqRef.current || deletedJobIdsRef.current.has(detail.job.id)) return;
      if (!shouldApplyServerJob(activeJobRef.current, detail.job)) return;
      prevStatusRef.current = detail.job.status;
      activeJobRef.current = detail.job;
      activeJobIdRef.current = detail.job.id;
      setActiveJob(detail.job);
      if (detail.job.result?.studioExportAvailable !== true) {
        clearStudioExportReady(detail.job.id);
      }
      setEvents(detail.events);
      setStep(inferStep(detail.job));
    } catch (e) {
      if (seq === selectSeqRef.current) setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreateJob = async (mode: CreateJobEntry = 'remake') => {
    if (creatingJobRef.current) return;
    creatingJobRef.current = true;
    const seq = ++selectSeqRef.current;
    try {
      const canLeave = await confirmLeaveCurrentStep();
      if (!canLeave || seq !== selectSeqRef.current) return;
      setCreatingJob(true);
      setErrorMsg('');
      setSseDisconnected(false);
      const generation = maasFetchSeqRef.current;
      const pending = initialCatalog.current ?? (!config ? api.listMaasModels() : null);
      const catalog = pending ? await pending.catch(() => models) : models;
      if (seq !== selectSeqRef.current || (generation && generation !== maasFetchSeqRef.current)) return;
      const video =
        config && !configLoadFailed && !config.defaults.video.trim()
          ? defaultVideoModel(catalog)
          : undefined;
      const currentRes = config?.defaults.videoResolution ?? '480P';
      const nextRes = video ? pickSupportedVideoResolution(catalog.meta?.[video], currentRes) : currentRes;
      const modelPatch = video
        ? { video, ...(nextRes !== currentRes ? { videoResolution: nextRes } : {}) }
        : undefined;
      const payload =
        mode === 'portrait' || mode === 'portrait_swap'
          ? {
              title: '一键换人任务',
              anchorStrategy: 'source_edit' as const,
              editTarget: 'person' as const,
              voiceMode: 'native_host' as const,
              ...(modelPatch && { models: modelPatch }),
            }
          : mode === 'product_swap'
            ? {
                title: '一键换品任务',
                anchorStrategy: 'source_edit' as const,
                editTarget: 'object' as const,
                voiceMode: 'native_host' as const,
                recipe: createRecipeForPreset('product_swap'),
                ...(modelPatch && { models: modelPatch }),
              }
            : mode === 'portrait_and_product'
              ? {
                  title: '换人+换品任务',
                  anchorStrategy: 'source_edit' as const,
                  editTarget: 'person' as const,
                  voiceMode: 'native_host' as const,
                  recipe: createRecipeForPreset('portrait_and_product'),
                  ...(modelPatch && { models: modelPatch }),
                }
              : mode === 'overseas_dub'
                ? {
                    title: '出海翻译换声任务',
                    anchorStrategy: 'faithful_bg' as const,
                    voiceMode: 'clone_narration' as const,
                    recipe: createRecipeForPreset('overseas_dub'),
                    ...(modelPatch && { models: modelPatch }),
                  }
                : mode === 'source_edit'
                ? {
                    title: '原视频编辑任务',
                    anchorStrategy: 'source_edit' as const,
                    editTarget: 'auto' as const,
                    voiceMode: 'native_host' as const,
                    ...(modelPatch && { models: modelPatch }),
                  }
                : {
                    title: DEFAULT_JOB_TITLE,
                    ...(modelPatch && { models: modelPatch }),
                  };
      const { job } = await api.createJob(payload);
      let refreshErr = '';
      try {
        await refreshJobList();
      } catch (refreshError) {
        const detail = refreshError instanceof Error ? refreshError.message : String(refreshError);
        refreshErr = `任务已创建，但刷新任务列表失败：${detail}`;
      }
      if (seq !== selectSeqRef.current) return;
      if (refreshErr) {
        const alreadyListed = jobsRef.current.some((j) => j.id === job.id);
        setJobs((prev) => (prev.some((j) => j.id === job.id) ? prev : [job, ...prev]));
        if (!alreadyListed) {
          setJobsTotal((prev) => prev + 1);
        }
      }
      prevStatusRef.current = job.status;
      activeJobRef.current = job;
      activeJobIdRef.current = job.id;
      setActiveJob(job);
      setEvents([]);
      setStep(1);
      if (refreshErr) {
        setErrorMsg(refreshErr);
      }
    } catch (e) {
      if (seq === selectSeqRef.current) setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      creatingJobRef.current = false;
      setCreatingJob(false);
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    const wasActiveAtStart = activeJobIdRef.current === jobId;
    const targetJob = jobsRef.current.find((j) => j.id === jobId);
    const targetLabel = targetJob?.title ? `${targetJob.title}（${jobId}）` : jobId;
    if (wasActiveAtStart) {
      setErrorMsg('');
    }
    try {
      await api.deleteJob(jobId);
      handleStudioSessionChange(jobId, false);
      clearStudioExportReady(jobId);
      const firstDelete = !deletedJobIdsRef.current.has(jobId);
      deletedJobIdsRef.current.add(jobId);
      refreshSeqRef.current += 1;
      setJobs((prev) => prev.filter((j) => j.id !== jobId));
      if (firstDelete) {
        setJobsTotal((prev) => Math.max(0, prev - 1));
      }
      const wasActive = activeJobIdRef.current === jobId;
      let deleteSelectSeq = selectSeqRef.current;
      if (wasActive) {
        selectSeqRef.current += 1;
        deleteSelectSeq = selectSeqRef.current;
        if (leavingPromiseRef.current?.jobId === jobId) {
          leavingPromiseRef.current = null;
        }
        beforeLeaveStepRef.current = null;
        beforeLeaveDiscardRef.current = null;
        setSseReconnecting(false);
        setSseDisconnected(false);
        prevStatusRef.current = null;
        activeJobRef.current = null;
        activeJobIdRef.current = null;
        setActiveJob(null);
        setEvents([]);
        setStep(1);
      }
      let list: JobRecord[] | null = null;
      let refreshFailed = false;
      try {
        list = await refreshJobList();
      } catch (refreshError) {
        refreshFailed = true;
        const detail = refreshError instanceof Error ? refreshError.message : String(refreshError);
        setErrorMsg(`任务 ${targetLabel} 已删除，但刷新任务列表失败：${detail}`);
      }
      if (wasActive && selectSeqRef.current === deleteSelectSeq) {
        const candidates = list ?? jobsRef.current.filter((j) => !deletedJobIdsRef.current.has(j.id));
        const next = candidates[0];
        if (next) {
          await handleSelectJob(next.id, { preserveError: refreshFailed });
        }
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      setErrorMsg(activeJobIdRef.current === jobId ? detail : `删除任务 ${targetLabel} 失败：${detail}`);
    }
  };

  const handleJobUpdated = useCallback(
    (updated: JobRecord) => {
      applyServerJob(updated);
    },
    [applyServerJob],
  );

  const handleReconnectSse = () => {
    setSseDisconnected(false);
    setSseReconnecting(true);
    setSseNonce((n) => n + 1);
  };

  const renderMaasBadge = () => {
    const settingsDisabled = config === null && !configLoadFailed;
    const openSettings = () => {
      if (!settingsDisabled) setSettingsOpen(true);
    };
    if (configLoadFailed) {
      return (
        <button
          type="button"
          className="wb-badge wb-badge-err wb-badge-btn"
          title={maasError || '点击打开模型与密钥设置'}
          onClick={openSettings}
        >
          配置读取失败
        </button>
      );
    }
    if (!config || !config.baseUrl || !config.hasApiKey || maasState === 'unconfigured') {
      return (
        <button
          type="button"
          className="wb-badge wb-badge-muted wb-badge-btn"
          disabled={settingsDisabled}
          title="点击配置 MaaS 地址与 API Key"
          onClick={openSettings}
        >
          未连接 MaaS
        </button>
      );
    }
    if (maasState === 'checking') {
      return (
        <button
          type="button"
          className="wb-badge wb-badge-muted wb-badge-btn"
          disabled={settingsDisabled}
          title="点击查看模型与密钥设置"
          onClick={openSettings}
        >
          检测 MaaS 中...
        </button>
      );
    }
    if (maasState === 'error') {
      return (
        <button
          type="button"
          className="wb-badge wb-badge-warn wb-badge-btn"
          disabled={settingsDisabled}
          title={maasError || '点击检查模型与密钥设置'}
          onClick={openSettings}
        >
          已保存配置 (模型拉取失败)
        </button>
      );
    }
    if (models.all.length > 0) {
      return (
        <button
          type="button"
          className="wb-badge wb-badge-ok wb-badge-btn"
          disabled={settingsDisabled}
          title="点击管理默认模型与密钥"
          onClick={openSettings}
        >
          已连通 ({models.all.length} 模型)
        </button>
      );
    }
    return (
      <button
        type="button"
        className="wb-badge wb-badge-warn wb-badge-btn"
        disabled={settingsDisabled}
        title="点击刷新模型列表"
        onClick={openSettings}
      >
        已保存配置 (0 模型)
      </button>
    );
  };

  useEffect(() => {
    setRightPanelPref('auto');
  }, [activeJob?.id]);

  useEffect(() => {
    if (mainRef.current) {
      mainRef.current.scrollTop = 0;
    }
    if (typeof window !== 'undefined' && window.scrollY > 0) {
      window.scrollTo?.(0, 0);
    }
  }, [activeJob?.id, step]);

  const rightPanelHasContent = Boolean(
    activeJob &&
      ((activeJob.assets?.length ?? 0) > 0 ||
        events.length > 0 ||
        Boolean(activeJob.result?.outputMp4Url) ||
        Boolean(activeJob.result?.anchorImageUrl) ||
        Boolean(activeJob.result?.limitations?.length) ||
        RUNNING_STATUSES.has(activeJob.status)),
  );
  const rightPanelCollapsed = Boolean(
    activeJob &&
      (rightPanelPref === 'collapsed' ||
        (rightPanelPref === 'auto' &&
          ((step === 1 && !rightPanelHasContent) || (step === 4 && events.length === 0)))),
  );

  const activeIsLocked = activeJob ? RUNNING_STATUSES.has(activeJob.status) : false;
  const activeStatusKey = activeJob ? `${activeJob.id}:${activeJob.status}:${activeJob.updatedAt}` : '';
  const showCompactStatusBar =
    Boolean(activeJob) &&
    step !== 3 &&
    (activeJob?.status === 'failed' || activeJob?.status === 'cancelled') &&
    dismissedStatusKey !== activeStatusKey;
  const directorDefault =
    !!activeJob &&
    (!!activeJob.plan?.director ||
      (!activeJob.plan &&
        ['draft', 'queued', 'analyzing', 'failed', 'cancelled'].includes(activeJob.status) &&
        activeJob.anchorStrategy === 'source_edit' &&
        activeJob.editTarget === 'person' &&
        (!activeJob.recipe ||
          (activeJob.recipe.preset === 'portrait_swap' &&
            activeJob.recipe.layers.length === 1 &&
            activeJob.recipe.layers[0]?.kind === 'person_head' &&
            !activeJob.recipe.layers[0]?.instruction &&
            !activeJob.recipe.layers[0]?.protectNote &&
            !activeJob.assets?.some((a) => a.role === 'layer_ref_image')))));
  const step2Done =
    activeJob?.status === 'generating' ||
    activeJob?.status === 'rendering' ||
    activeJob?.status === 'completed';

  return (
    <div className="wb-shell">
      <header className="wb-topbar">
        <div className="wb-brand">
          <span className="wb-brand-dot" />
          <span>Popost · 视频复刻工作台</span>
        </div>

        <div className="wb-topbar-actions">
          {sseReconnecting && (
            <span className="wb-badge wb-badge-warn" role="status">
              正在恢复任务连接…
            </span>
          )}
          {renderMaasBadge()}
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={config === null && !configLoadFailed}
            onClick={() => setSettingsOpen(true)}
          >
            {config === null && !configLoadFailed ? '读取配置中...' : '模型与密钥设置'}
          </button>
        </div>
      </header>

      <div className={`wb-body${!activeJob ? ' wb-body-no-right' : rightPanelCollapsed ? ' wb-body-right-collapsed' : ''}`}>
        <SidebarJobs
          jobs={jobs}
          total={jobsTotal}
          loadingMore={loadingMoreJobs}
          creatingJob={creatingJob}
          activeJobId={activeJob?.id ?? null}
          onSelect={(id) => void handleSelectJob(id)}
          onCreate={(entry) => void handleCreateJob(entry)}
          onDelete={handleDeleteJob}
          onLoadMore={() => void handleLoadMoreJobs()}
        />

        <main className="wb-main" ref={mainRef}>
          {sseDisconnected && activeJob && (
            <div className="wb-alert-warn wb-alert-dismissible" role="alert">
              <span>实时日志连接已断开（可能因服务限流 429/503、任务被删除或服务重启），可手动重新连接。</span>
              <button type="button" className="wb-btn wb-btn-sm" onClick={handleReconnectSse}>
                重新连接
              </button>
            </div>
          )}

          {errorMsg && (
            <div className="wb-alert-err wb-alert-dismissible" role="alert">
              <span>{errorMsg}</span>
              <button
                type="button"
                className="wb-alert-close"
                aria-label="关闭错误提示"
                onClick={() => setErrorMsg('')}
              >
                ×
              </button>
            </div>
          )}

          {showCompactStatusBar && activeJob && (
            <div
              className={`${activeJob.status === 'failed' ? 'wb-alert-err' : 'wb-alert-warn'} wb-alert-dismissible`}
              role="status"
            >
              <div className="wb-row" style={{ flex: 1 }}>
                <span className={`wb-badge ${activeJob.status === 'failed' ? 'wb-badge-err' : 'wb-badge-warn'}`}>
                  {activeJob.status === 'failed' ? '任务失败' : '任务已取消'}
                </span>
                <span>
                  {activeJob.errorMessage ||
                    (activeJob.status === 'failed' ? '流水线执行中断，请查看日志并重试。' : '任务已取消，可随时断点续跑。')}
                </span>
              </div>
              <div className="wb-row">
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => void handleStepChange(3)}
                >
                  查看进度与重试
                </button>
                <button
                  type="button"
                  className="wb-alert-close"
                  aria-label="关闭状态提示"
                  onClick={() => setDismissedStatusKey(activeStatusKey)}
                >
                  ×
                </button>
              </div>
            </div>
          )}

          <ErrorBoundary
            title="当前步骤页面渲染异常"
            resetKey={activeJob?.id ?? null}
            onResetHome={handleResetHome}
          >
          {!activeJob ? (
            <div className="wb-card wb-empty-hero">
              <div className="wb-empty-hero-head">
                <h1 className="wb-hero-title">选择爆款视频复刻入口</h1>
                <p className="wb-muted" style={{ margin: 0 }}>
                  先在本机免费拆解镜头与字幕，确认方案与费用后再调用 MaaS 生成视频。
                </p>
              </div>
              <ScenarioLauncher
                variant="welcome"
                disabled={creatingJob}
                onSelect={(preset) => void handleCreateJob(preset)}
              />
              <div className="wb-row">
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={creatingJob}
                  onClick={() => void handleCreateJob('source_edit')}
                >
                  + 新建自由编辑任务（专业模式）
                </button>
              </div>
              {config && (!config.hasApiKey || !config.baseUrl || (!config.defaults.video && !defaultVideoModel(models))) && (
                <div>
                  <button type="button" className="wb-btn wb-btn-sm" onClick={() => setSettingsOpen(true)}>
                    配置模型与密钥
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="wb-stepper">
                <button
                  type="button"
                  className={`wb-step-pill ${step === 1 ? 'active' : activeJob.plan ? 'done' : ''}`}
                  aria-current={step === 1 ? 'step' : undefined}
                  onClick={() => void handleStepChange(1)}
                >
                  {directorDefault ? '① 上传素材' : activeJob.anchorStrategy === 'source_edit' ? '① 原视频与目标图' : '① 素材与克隆试听'}
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 2 ? 'active' : step2Done ? 'done' : ''}`}
                  aria-current={step === 2 ? 'step' : undefined}
                  onClick={() => void handleStepChange(2)}
                >
                  {directorDefault ? '② 方案与预算' : activeJob.anchorStrategy === 'source_edit' ? '② 编辑指令与费用' : '② 拆解与定妆确认'}
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 3 ? 'active' : activeJob.status === 'completed' ? 'done' : ''}`}
                  aria-current={step === 3 ? 'step' : undefined}
                  onClick={() => void handleStepChange(3)}
                >
                  {directorDefault ? '③ 处理进度' : '③ 生成与渲染进度'}
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 4 ? 'active' : ''}`}
                  aria-current={step === 4 ? 'step' : undefined}
                  onClick={() => void handleStepChange(4)}
                >
                  {directorDefault ? '④ 成片与复核' : '④ 并排对比 & Studio'}
                </button>
              </div>

              {step === 1 && (
                <Step1Inputs
                  directorDefault={directorDefault}
                  key={activeJob.id}
                  job={activeJob}
                  config={config}
                  models={models}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                  registerBeforeLeave={registerBeforeLeave}
                  registerDiscardChanges={registerDiscardChanges}
                />
              )}
              {step === 2 && (
                <Step2ReviewPlan
                  key={activeJob.id}
                  job={activeJob}
                  config={config}
                  models={models}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                  onGoStep={(target) => void handleStepChange(target)}
                  registerBeforeLeave={registerBeforeLeave}
                  registerDiscardChanges={registerDiscardChanges}
                />
              )}
              {step === 3 && (
                <Step3Progress
                  key={activeJob.id}
                  job={activeJob}
                  onJobUpdated={handleJobUpdated}
                  onBudgetSummaryUpdated={handleBudgetSummaryUpdated}
                  onError={setErrorMsg}
                  onGoStep={(target) => void handleStepChange(target)}
                />
              )}
              {step === 4 && (
                <Step4Deliver
                  key={activeJob.id}
                  job={activeJob}
                  config={config}
                  onGoStep={(target) => void handleStepChange(target)}
                  isLocked={activeIsLocked}
                  studioSessionActive={activeStudioJobIds.includes(activeJob.id)}
                  studioExportReady={studioExportReadyByJob[activeJob.id] ?? null}
                  onStudioExportSynced={(syncedEvent) => {
                    clearStudioExportReady(activeJob.id, syncedEvent?.mtimeMs);
                  }}
                  onBudgetSummaryUpdated={handleBudgetSummaryUpdated}
                  onStudioSessionChange={handleStudioSessionChange}
                  onJobUpdated={handleJobUpdated}
                  onDerivedJob={(derived) => {
                    const exists = jobsRef.current.some((j) => j.id === derived.id);
                    setJobs((prev) => [derived, ...prev.filter((j) => j.id !== derived.id)]);
                    if (!exists) setJobsTotal((n) => n + 1);
                    void refreshJobList().catch(() => undefined);
                    void handleSelectJob(derived.id);
                  }}
                  onDerivedVariants={(variants) => {
                    const newIds = new Set(variants.map((j) => j.id));
                    const addedCount = variants.filter((v) => !jobsRef.current.some((j) => j.id === v.id)).length;
                    setJobs((prev) => [...variants, ...prev.filter((j) => !newIds.has(j.id))]);
                    if (addedCount > 0) setJobsTotal((n) => n + addedCount);
                    void refreshJobList().catch(() => undefined);
                  }}
                  onError={setErrorMsg}
                />
              )}
            </>
          )}
          </ErrorBoundary>
        </main>

        <RightPreviewPanel
          job={activeJob}
          events={events}
          trimming={step === 1}
          step={step}
          collapsed={rightPanelCollapsed}
          onToggleCollapse={() =>
            setRightPanelPref(rightPanelCollapsed ? 'open' : 'collapsed')
          }
        />
      </div>

      {settingsOpen && (
        <SettingsDrawer
          key={config === null ? 'loading' : 'ready'}
          config={config ?? FALLBACK_CONFIG}
          models={models}
          configLoadFailed={configLoadFailed}
          onBudgetSummaryUpdated={handleBudgetSummaryUpdated}
          onClose={() => setSettingsOpen(false)}
          onSaved={(nextCfg, nextModels, connectionState, errDetail) => {
            maasFetchSeqRef.current += 1;
            initialCatalog.current = null;
            if (nextCfg) {
              if (configLoadFailed) {
                setErrorMsg((prev) => (prev.startsWith('读取配置失败：') ? '' : prev));
              }
              setConfig(nextCfg);
              setConfigLoadFailed(false);
            }
            setModels(nextModels);
            setMaasState(connectionState);
            setMaasError(errDetail ?? '');
          }}
        />
      )}
    </div>
  );
}
