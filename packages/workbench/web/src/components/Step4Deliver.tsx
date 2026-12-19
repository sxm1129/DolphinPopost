import { useRef, useState } from 'react';
import type { JobRecord, StudioSessionInfo } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  job: JobRecord;
  onError: (msg: string) => void;
}

export function Step4Deliver({ job, onError }: Props) {
  const refVideoEl = useRef<HTMLVideoElement>(null);
  const outVideoEl = useRef<HTMLVideoElement>(null);
  const syncingRef = useRef(false);
  const [studio, setStudio] = useState<StudioSessionInfo | null>(null);
  const [openingStudio, setOpeningStudio] = useState(false);
  const [embedStudio, setEmbedStudio] = useState(false);

  const mirror = (source: HTMLVideoElement | null, target: HTMLVideoElement | null, action: 'play' | 'pause' | 'seek') => {
    if (!source || !target || syncingRef.current) return;
    syncingRef.current = true;
    try {
      if (action === 'seek' || Math.abs(target.currentTime - source.currentTime) > 0.25) {
        target.currentTime = Math.min(source.currentTime, Number.isFinite(target.duration) ? target.duration : source.currentTime);
      }
      if (action === 'play' && target.paused) void target.play().catch(() => undefined);
      if (action === 'pause' && !target.paused) target.pause();
    } finally {
      setTimeout(() => {
        syncingRef.current = false;
      }, 60);
    }
  };

  const syncPlay = () => {
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a || !b) return;
    a.currentTime = 0;
    b.currentTime = 0;
    void a.play();
    void b.play();
  };

  const syncPause = () => {
    refVideoEl.current?.pause();
    outVideoEl.current?.pause();
  };

  const handleOpenStudio = async (inline: boolean) => {
    setOpeningStudio(true);
    onError('');
    const targetJobId = job.id;
    const popup = !inline ? window.open('about:blank', '_blank') : null;
    try {
      const session = await api.openStudio(targetJobId);
      setStudio(session);
      if (inline) {
        setEmbedStudio(true);
      } else if (popup && !popup.closed) {
        popup.location.href = session.url;
      } else {
        const opened = window.open(session.url, '_blank', 'noopener,noreferrer');
        if (!opened) {
          onError(`浏览器拦截了弹窗，请直接点击或复制地址打开 Studio：${session.url}`);
        }
      }
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setOpeningStudio(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="wb-card">
        <div className="wb-card-title">
          <span>原片 vs 复刻成片并排同步对比</span>
          <div className="wb-row">
            {job.result?.speechShare !== undefined && (
              <span className="wb-badge wb-badge-ok">口播词级匹配 {Math.round(job.result.speechShare * 100)}%</span>
            )}
            <button className="wb-btn wb-btn-sm wb-btn-primary" onClick={syncPlay}>
              ▶ 同步从头播放
            </button>
            <button className="wb-btn wb-btn-sm" onClick={syncPause}>
              ⏸ 暂停
            </button>
          </div>
        </div>

        <div className="wb-compare-grid">
          <div className="wb-field">
            <span className="wb-label">参考原片片段</span>
            {job.result?.refClipMp4Url ? (
              <video
                ref={refVideoEl}
                controls
                src={job.result.refClipMp4Url}
                muted
                onPlay={() => mirror(refVideoEl.current, outVideoEl.current, 'play')}
                onPause={() => mirror(refVideoEl.current, outVideoEl.current, 'pause')}
                onSeeked={() => mirror(refVideoEl.current, outVideoEl.current, 'seek')}
              />
            ) : (
              <div className="wb-muted">无参考片段</div>
            )}
          </div>
          <div className="wb-field">
            <span className="wb-label">复刻成片 MP4</span>
            {job.result?.outputMp4Url ? (
              <video
                ref={outVideoEl}
                controls
                src={job.result.outputMp4Url}
                onPlay={() => mirror(outVideoEl.current, refVideoEl.current, 'play')}
                onPause={() => mirror(outVideoEl.current, refVideoEl.current, 'pause')}
                onSeeked={() => mirror(outVideoEl.current, refVideoEl.current, 'seek')}
              />
            ) : (
              <div className="wb-muted">尚未生成成片</div>
            )}
          </div>
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between', marginTop: 6 }}>
          <div className="wb-row">
            {job.result?.outputMp4Url && (
              <a
                className="wb-btn"
                href={`${job.result.outputMp4Url.split('?')[0]}?download=1`}
                download="remake-final.mp4"
                style={{ textDecoration: 'none' }}
              >
                下载成片 MP4
              </a>
            )}
            {job.result?.clonedWavUrl && (
              <a
                className="wb-btn"
                href={`${job.result.clonedWavUrl.split('?')[0]}?download=1`}
                download="cloned-voice.wav"
                style={{ textDecoration: 'none' }}
              >
                下载克隆音频 WAV
              </a>
            )}
          </div>

          <div className="wb-row">
            <button className="wb-btn" onClick={() => handleOpenStudio(true)} disabled={openingStudio}>
              {openingStudio ? '启动 Studio...' : embedStudio ? '刷新内嵌 Studio' : '内嵌打开 Studio'}
            </button>
            <button className="wb-btn wb-btn-primary" onClick={() => handleOpenStudio(false)} disabled={openingStudio}>
              新标签页打开 Popost Studio ↗
            </button>
          </div>
        </div>
      </div>

      {embedStudio && studio && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>Popost Video Studio ({studio.url})</span>
            <button className="wb-btn wb-btn-sm" onClick={() => setEmbedStudio(false)}>
              收起内嵌视图
            </button>
          </div>
          <iframe className="wb-studio-iframe" src={studio.url} title="Popost Video Studio" />
        </div>
      )}
    </div>
  );
}
