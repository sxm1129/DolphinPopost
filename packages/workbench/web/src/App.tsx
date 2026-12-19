import { useCallback, useEffect, useRef, useState } from 'react';
import type { GroupedModels, JobEvent, JobRecord, WorkbenchPublicConfig } from '../../shared/types.ts';
import { api, EMPTY_MODELS, FALLBACK_CONFIG, type MaaSConnectionState } from './api.ts';
import { RightPreviewPanel } from './components/RightPreviewPanel.tsx';
import { SettingsDrawer } from './components/SettingsDrawer.tsx';
import { SidebarJobs } from './components/SidebarJobs.tsx';
import { Step1Inputs } from './components/Step1Inputs.tsx';
import { Step2ReviewPlan } from './components/Step2ReviewPlan.tsx';
import { Step3Progress } from './components/Step3Progress.tsx';
import { Step4Deliver } from './components/Step4Deliver.tsx';

type ActiveStep = 1 | 2 | 3 | 4;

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

function safeParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function App() {
  const [config, setConfig] = useState<WorkbenchPublicConfig | null>(null);
  const [configLoadFailed, setConfigLoadFailed] = useState(false);
  const [maasState, setMaasState] = useState<MaaSConnectionState>('unconfigured');
  const [maasError, setMaasError] = useState('');
  const [models, setModels] = useState<GroupedModels>(EMPTY_MODELS);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [step, setStep] = useState<ActiveStep>(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [sseReconnecting, setSseReconnecting] = useState(false);
  const [dismissedStatusKey, setDismissedStatusKey] = useState('');

  const selectSeqRef = useRef(0);
  const prevStatusRef = useRef<JobRecord['status'] | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const beforeLeaveStepRef = useRef<(() => Promise<boolean>) | null>(null);

  activeJobIdRef.current = activeJob?.id ?? null;

  const registerBeforeLeave = useCallback((fn: (() => Promise<boolean>) | null) => {
    beforeLeaveStepRef.current = fn;
  }, []);

  const refreshJobList = useCallback(async () => {
    const { jobs: list } = await api.listJobs();
    setJobs(list);
    return list;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [cfgRes, listRes] = await Promise.allSettled([api.getConfig(), api.listJobs()]);
      if (cancelled) return;

      if (cfgRes.status === 'fulfilled') {
        const cfg = cfgRes.value;
        setConfig(cfg);
        setConfigLoadFailed(false);
        if (cfg.baseUrl && cfg.hasApiKey) {
          setMaasState('checking');
          api
            .listMaasModels()
            .then((m) => {
              if (cancelled) return;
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
              if (cancelled) return;
              setModels(EMPTY_MODELS);
              setMaasState('error');
              setMaasError(e instanceof Error ? e.message : String(e));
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
        setJobs(listRes.value.jobs);
        const first = listRes.value.jobs[0];
        if (first && selectSeqRef.current === 0) {
          try {
            const detail = await api.getJob(first.id);
            if (cancelled || selectSeqRef.current !== 0) return;
            prevStatusRef.current = detail.job.status;
            setActiveJob(detail.job);
            setEvents(detail.events);
            setStep(inferStep(detail.job));
          } catch (e) {
            if (!cancelled && selectSeqRef.current === 0) {
              setErrorMsg(e instanceof Error ? e.message : String(e));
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
      return;
    }
    let closed = false;
    const jobId = activeJob.id;
    const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);

    es.onopen = () => {
      if (closed) return;
      setSseReconnecting(false);
    };

    es.onerror = () => {
      if (closed) return;
      if (es.readyState === EventSource.CLOSED) {
        setSseReconnecting(false);
        es.close();
        void refreshJobList().catch(() => undefined);
        setErrorMsg('实时日志连接已断开（任务可能已被删除或服务不可用），请刷新列表确认。');
        return;
      }
      setSseReconnecting(true);
    };

    es.addEventListener('snapshot', (e) => {
      if (closed) return;
      const payload = safeParseJson<{ job: JobRecord; events: JobEvent[] }>((e as MessageEvent).data);
      if (!payload?.job || payload.job.id !== activeJobIdRef.current) return;
      setSseReconnecting(false);
      const prevStatus = prevStatusRef.current;
      prevStatusRef.current = payload.job.status;
      setActiveJob(payload.job);
      setEvents((prev) => mergeEvents(prev, Array.isArray(payload.events) ? payload.events : []));
      setJobs((prev) => prev.map((j) => (j.id === payload.job.id ? payload.job : j)));
      const target = shouldAutoJumpStep(prevStatus, payload.job.status);
      if (target !== null) setStep(target);
      void refreshJobList().catch(() => undefined);
    });

    es.addEventListener('job', (e) => {
      if (closed) return;
      const updated = safeParseJson<JobRecord>((e as MessageEvent).data);
      if (!updated?.id || updated.id !== activeJobIdRef.current) return;
      setSseReconnecting(false);
      const prevStatus = prevStatusRef.current;
      prevStatusRef.current = updated.status;
      setActiveJob((prev) => (prev?.id === updated.id ? updated : prev));
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
      if (updated.status !== prevStatus) {
        const target = shouldAutoJumpStep(prevStatus, updated.status);
        if (target !== null) setStep(target);
        void refreshJobList().catch(() => undefined);
      }
    });

    es.addEventListener('log', (e) => {
      if (closed) return;
      const ev = safeParseJson<JobEvent>((e as MessageEvent).data);
      if (!ev || typeof ev.id !== 'number' || ev.jobId !== activeJobIdRef.current) return;
      setEvents((prev) => (prev.some((x) => x.id === ev.id) ? prev : [...prev.slice(-199), ev]));
    });

    return () => {
      closed = true;
      setSseReconnecting(false);
      es.close();
    };
  }, [activeJob?.id, refreshJobList]);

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

  const handleStepChange = async (nextStep: ActiveStep) => {
    if (nextStep === step) return;
    if (beforeLeaveStepRef.current) {
      const ok = await beforeLeaveStepRef.current().catch(() => false);
      if (!ok) return;
    }
    setStep(nextStep);
  };

  const handleSelectJob = async (jobId: string) => {
    const seq = ++selectSeqRef.current;
    if (activeJobIdRef.current && jobId !== activeJobIdRef.current && beforeLeaveStepRef.current) {
      const ok = await beforeLeaveStepRef.current().catch(() => false);
      if (!ok) return;
    }
    if (seq !== selectSeqRef.current) return;
    setErrorMsg('');
    try {
      const detail = await api.getJob(jobId);
      if (seq !== selectSeqRef.current) return;
      prevStatusRef.current = detail.job.status;
      setActiveJob(detail.job);
      setEvents(detail.events);
      setStep(inferStep(detail.job));
    } catch (e) {
      if (seq === selectSeqRef.current) setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreateJob = async () => {
    const seq = ++selectSeqRef.current;
    if (beforeLeaveStepRef.current) {
      const ok = await beforeLeaveStepRef.current().catch(() => false);
      if (!ok) return;
    }
    if (seq !== selectSeqRef.current) return;
    setErrorMsg('');
    try {
      const { job } = await api.createJob({ title: '新爆款视频复刻' });
      await refreshJobList();
      if (seq !== selectSeqRef.current) return;
      prevStatusRef.current = job.status;
      setActiveJob(job);
      setEvents([]);
      setStep(1);
    } catch (e) {
      if (seq === selectSeqRef.current) setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    setErrorMsg('');
    try {
      await api.deleteJob(jobId);
      const list = await refreshJobList();
      if (activeJobIdRef.current === jobId) {
        selectSeqRef.current += 1;
        beforeLeaveStepRef.current = null;
        const next = list[0];
        if (next) {
          await handleSelectJob(next.id);
        } else {
          prevStatusRef.current = null;
          setActiveJob(null);
          setEvents([]);
        }
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleJobUpdated = useCallback((updated: JobRecord) => {
    if (activeJobIdRef.current === updated.id) {
      const prevStatus = prevStatusRef.current;
      prevStatusRef.current = updated.status;
      const target = shouldAutoJumpStep(prevStatus, updated.status);
      if (target !== null) setStep(target);
    }
    setActiveJob((prev) => (prev?.id === updated.id ? updated : prev));
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
  }, []);

  const renderMaasBadge = () => {
    if (configLoadFailed) {
      return (
        <span className="wb-badge wb-badge-err" title={maasError}>
          配置读取失败
        </span>
      );
    }
    if (!config || !config.baseUrl || !config.hasApiKey || maasState === 'unconfigured') {
      return <span className="wb-badge wb-badge-muted">未连接 MaaS</span>;
    }
    if (maasState === 'checking') {
      return <span className="wb-badge wb-badge-muted">检测 MaaS 中...</span>;
    }
    if (maasState === 'error') {
      return (
        <span className="wb-badge wb-badge-warn" title={maasError}>
          已保存配置 (模型拉取失败)
        </span>
      );
    }
    if (models.all.length > 0) {
      return <span className="wb-badge wb-badge-ok">已连通 ({models.all.length} 模型)</span>;
    }
    return <span className="wb-badge wb-badge-warn">已保存配置 (0 模型)</span>;
  };

  const activeStatusKey = activeJob ? `${activeJob.id}:${activeJob.status}:${activeJob.updatedAt}` : '';
  const showCompactStatusBar =
    Boolean(activeJob) &&
    step !== 3 &&
    (activeJob?.status === 'failed' || activeJob?.status === 'cancelled') &&
    dismissedStatusKey !== activeStatusKey;

  return (
    <div className="wb-shell">
      <header className="wb-topbar">
        <div className="wb-brand">
          <span className="wb-brand-dot" />
          <span>Popost MaaS 爆款复刻工作台</span>
        </div>

        <div className="wb-tabs">
          <button type="button" className="wb-tab active">
            短视频复刻
          </button>
          <button type="button" className="wb-tab" disabled title="二期规划：对接 Popost Canvas Editor">
            图文复刻（二期）
          </button>
        </div>

        <div className="wb-topbar-actions">
          {sseReconnecting && (
            <span className="wb-badge wb-badge-warn" role="status">
              SSE 重连中...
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

      <div className="wb-body">
        <SidebarJobs
          jobs={jobs}
          activeJobId={activeJob?.id ?? null}
          onSelect={(id) => void handleSelectJob(id)}
          onCreate={() => void handleCreateJob()}
          onDelete={handleDeleteJob}
        />

        <main className="wb-main">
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

          {!activeJob ? (
            <div className="wb-card" style={{ alignItems: 'center', padding: 48, textAlign: 'center' }}>
              <h3 style={{ margin: 0 }}>开始一次短视频爆款复刻</h3>
              <p className="wb-muted" style={{ maxWidth: 420 }}>
                上传爆款参考视频、人物图与参考人声，自动完成本地拆解（FFmpeg + RapidOCR + faster-whisper）、MaaS 声音克隆试听、卡点脚本改编、高保真定妆照生成与成片渲染，并一键跳转 Popost Video Studio 精修。
              </p>
              <button type="button" className="wb-btn wb-btn-primary" onClick={() => void handleCreateJob()}>
                + 新建爆款复刻任务
              </button>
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
                  ① 素材与克隆试听
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 2 ? 'active' : activeJob.status === 'completed' ? 'done' : ''}`}
                  aria-current={step === 2 ? 'step' : undefined}
                  onClick={() => void handleStepChange(2)}
                >
                  ② 拆解与定妆确认
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 3 ? 'active' : activeJob.status === 'completed' ? 'done' : ''}`}
                  aria-current={step === 3 ? 'step' : undefined}
                  onClick={() => void handleStepChange(3)}
                >
                  ③ 生成与渲染进度
                </button>
                <button
                  type="button"
                  className={`wb-step-pill ${step === 4 ? 'active' : ''}`}
                  aria-current={step === 4 ? 'step' : undefined}
                  onClick={() => void handleStepChange(4)}
                >
                  ④ 并排对比 &amp; Studio
                </button>
              </div>

              {step === 1 && (
                <Step1Inputs
                  key={activeJob.id}
                  job={activeJob}
                  models={models}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                  registerBeforeLeave={registerBeforeLeave}
                />
              )}
              {step === 2 && (
                <Step2ReviewPlan
                  key={activeJob.id}
                  job={activeJob}
                  models={models}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                  registerBeforeLeave={registerBeforeLeave}
                />
              )}
              {step === 3 && (
                <Step3Progress
                  key={activeJob.id}
                  job={activeJob}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                  onGoStep={(target) => void handleStepChange(target)}
                />
              )}
              {step === 4 && <Step4Deliver key={activeJob.id} job={activeJob} onError={setErrorMsg} />}
            </>
          )}
        </main>

        <RightPreviewPanel job={activeJob} events={events} />
      </div>

      {settingsOpen && (
        <SettingsDrawer
          key={config === null ? 'loading' : 'ready'}
          config={config ?? FALLBACK_CONFIG}
          models={models}
          configLoadFailed={configLoadFailed}
          onClose={() => setSettingsOpen(false)}
          onSaved={(nextCfg, nextModels, connectionState, errDetail) => {
            if (nextCfg) {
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
