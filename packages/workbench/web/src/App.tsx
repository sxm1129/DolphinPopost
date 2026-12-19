import { useCallback, useEffect, useRef, useState } from 'react';
import type { GroupedModels, JobEvent, JobRecord, WorkbenchPublicConfig } from '../../shared/types.ts';
import { api } from './api.ts';
import { RightPreviewPanel } from './components/RightPreviewPanel.tsx';
import { SettingsDrawer } from './components/SettingsDrawer.tsx';
import { SidebarJobs } from './components/SidebarJobs.tsx';
import { Step1Inputs } from './components/Step1Inputs.tsx';
import { Step2ReviewPlan } from './components/Step2ReviewPlan.tsx';
import { Step3Progress } from './components/Step3Progress.tsx';
import { Step4Deliver } from './components/Step4Deliver.tsx';

type ActiveStep = 1 | 2 | 3 | 4;

function inferStep(job: JobRecord): ActiveStep {
  if (job.status === 'completed') return 4;
  if (['queued', 'analyzing', 'generating', 'rendering'].includes(job.status)) return 3;
  if (job.status === 'awaiting_confirm' || job.plan) return 2;
  return 1;
}

export function App() {
  const [config, setConfig] = useState<WorkbenchPublicConfig | null>(null);
  const [models, setModels] = useState<GroupedModels>({ llm: [], image: [], video: [], tts: [], all: [] });
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [step, setStep] = useState<ActiveStep>(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const selectSeqRef = useRef(0);
  const prevStatusRef = useRef<string | null>(null);

  const refreshJobList = useCallback(async () => {
    const { jobs: list } = await api.listJobs();
    setJobs(list);
    return list;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [cfg, listRes] = await Promise.all([api.getConfig(), api.listJobs()]);
        if (cancelled) return;
        setConfig(cfg);
        setJobs(listRes.jobs);
        if (cfg.baseUrl && cfg.hasApiKey) {
          api.listMaasModels().then((m) => { if (!cancelled) setModels(m); }).catch(() => undefined);
        }
        const first = listRes.jobs[0];
        if (first) {
          const detail = await api.getJob(first.id);
          if (cancelled) return;
          prevStatusRef.current = detail.job.status;
          setActiveJob(detail.job);
          setEvents(detail.events);
          setStep(inferStep(detail.job));
        }
      } catch (e) {
        if (!cancelled) setErrorMsg(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Subscribe to SSE for active job
  useEffect(() => {
    if (!activeJob?.id) return;
    const jobId = activeJob.id;
    const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);

    es.addEventListener('snapshot', (e) => {
      const payload = JSON.parse((e as MessageEvent).data) as { job: JobRecord; events: JobEvent[] };
      prevStatusRef.current = payload.job.status;
      setActiveJob(payload.job);
      setEvents(payload.events);
    });

    es.addEventListener('job', (e) => {
      const updated = JSON.parse((e as MessageEvent).data) as JobRecord;
      const prevStatus = prevStatusRef.current;
      prevStatusRef.current = updated.status;
      setActiveJob((prev) => (prev?.id === updated.id ? updated : prev));
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
      if (updated.status !== prevStatus) {
        if (updated.status === 'awaiting_confirm') setStep(2);
        else if (updated.status === 'completed') setStep(4);
        else if (['analyzing', 'generating', 'rendering'].includes(updated.status)) setStep(3);
      }
    });

    es.addEventListener('log', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as JobEvent;
      setEvents((prev) => (prev.some((x) => x.id === ev.id) ? prev : [...prev.slice(-199), ev]));
    });

    return () => es.close();
  }, [activeJob?.id]);

  const handleSelectJob = async (jobId: string) => {
    const seq = ++selectSeqRef.current;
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
    setErrorMsg('');
    try {
      const { job } = await api.createJob({ title: '新爆款视频复刻' });
      await refreshJobList();
      setActiveJob(job);
      setEvents([]);
      setStep(1);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    try {
      await api.deleteJob(jobId);
      const list = await refreshJobList();
      if (activeJob?.id === jobId) {
        const next = list[0];
        if (next) {
          await handleSelectJob(next.id);
        } else {
          setActiveJob(null);
          setEvents([]);
        }
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleJobUpdated = (updated: JobRecord) => {
    setActiveJob((prev) => (prev?.id === updated.id ? updated : prev));
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
  };

  return (
    <div className="wb-shell">
      <header className="wb-topbar">
        <div className="wb-brand">
          <span className="wb-brand-dot" />
          <span>Popost MaaS 爆款复刻工作台</span>
        </div>

        <div className="wb-tabs">
          <button className="wb-tab active">短视频复刻</button>
          <button className="wb-tab" disabled title="二期规划：对接 Popost Canvas Editor">
            图文复刻（二期）
          </button>
        </div>

        <div className="wb-topbar-actions">
          {config && (
            <span className={`wb-badge ${config.hasApiKey && config.baseUrl ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
              {config.hasApiKey && config.baseUrl ? `MaaS 已连接 (${models.all.length} 模型)` : 'MaaS 未配置'}
            </span>
          )}
          <button className="wb-btn wb-btn-sm" onClick={() => setSettingsOpen(true)}>
            模型与密钥设置
          </button>
        </div>
      </header>

      <div className="wb-body">
        <SidebarJobs
          jobs={jobs}
          activeJobId={activeJob?.id ?? null}
          onSelect={handleSelectJob}
          onCreate={handleCreateJob}
          onDelete={handleDeleteJob}
        />

        <main className="wb-main">
          {errorMsg && <div className="wb-alert-err">{errorMsg}</div>}

          {!activeJob ? (
            <div className="wb-card" style={{ alignItems: 'center', padding: 48, textAlign: 'center' }}>
              <h3 style={{ margin: 0 }}>开始一次短视频爆款复刻</h3>
              <p className="wb-muted" style={{ maxWidth: 420 }}>
                上传爆款参考视频、人物图与参考人声，自动完成本地拆解（FFmpeg + RapidOCR + faster-whisper）、MaaS 声音克隆试听、卡点脚本改编、高保真定妆照生成与成片渲染，并一键跳转 Popost Video Studio 精修。
              </p>
              <button className="wb-btn wb-btn-primary" onClick={handleCreateJob}>
                + 新建爆款复刻任务
              </button>
            </div>
          ) : (
            <>
              <div className="wb-stepper">
                <button
                  className={`wb-step-pill ${step === 1 ? 'active' : activeJob.plan ? 'done' : ''}`}
                  onClick={() => setStep(1)}
                >
                  ① 素材与克隆试听
                </button>
                <button
                  className={`wb-step-pill ${step === 2 ? 'active' : activeJob.status === 'completed' ? 'done' : ''}`}
                  onClick={() => setStep(2)}
                >
                  ② 拆解与定妆确认
                </button>
                <button
                  className={`wb-step-pill ${step === 3 ? 'active' : activeJob.status === 'completed' ? 'done' : ''}`}
                  onClick={() => setStep(3)}
                >
                  ③ 生成与渲染进度
                </button>
                <button
                  className={`wb-step-pill ${step === 4 ? 'active' : ''}`}
                  onClick={() => setStep(4)}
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
                />
              )}
              {step === 2 && (
                <Step2ReviewPlan
                  key={activeJob.id}
                  job={activeJob}
                  models={models}
                  onJobUpdated={handleJobUpdated}
                  onError={setErrorMsg}
                />
              )}
              {step === 3 && (
                <Step3Progress key={activeJob.id} job={activeJob} onJobUpdated={handleJobUpdated} onError={setErrorMsg} />
              )}
              {step === 4 && <Step4Deliver key={activeJob.id} job={activeJob} onError={setErrorMsg} />}
            </>
          )}
        </main>

        <RightPreviewPanel job={activeJob} events={events} />
      </div>

      {settingsOpen && config && (
        <SettingsDrawer
          config={config}
          models={models}
          onClose={() => setSettingsOpen(false)}
          onSaved={(nextCfg, nextModels) => {
            setConfig(nextCfg);
            setModels(nextModels);
          }}
        />
      )}
    </div>
  );
}
