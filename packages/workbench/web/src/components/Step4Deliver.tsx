import { useEffect, useRef, useState } from 'react';
import type { JobRecord, StudioSessionInfo } from '../../../shared/types.ts';
import { api, withCacheBuster } from '../api.ts';

interface Props {
  job: JobRecord;
  onError: (msg: string) => void;
}

function getAudioExtension(url: string | undefined): string {
  if (!url) return 'wav';
  const cleanPath = url.split('?')[0] ?? '';
  const match = /\.([a-z0-9]+)$/i.exec(cleanPath);
  return match?.[1]?.toLowerCase() || 'wav';
}

export function Step4Deliver({ job, onError }: Props) {
  const refVideoEl = useRef<HTMLVideoElement>(null);
  const outVideoEl = useRef<HTMLVideoElement>(null);
  const syncingRef = useRef(false);
  const syncTimerRef = useRef<number | null>(null);
  const [studio, setStudio] = useState<StudioSessionInfo | null>(null);
  const [blockedStudioUrl, setBlockedStudioUrl] = useState<string | null>(null);
  const [openingStudio, setOpeningStudio] = useState(false);
  const [embedStudio, setEmbedStudio] = useState(false);
  const [studioReloadKey, setStudioReloadKey] = useState(0);
  const jobIdRef = useRef(job.id);
  jobIdRef.current = job.id;

  useEffect(() => {
    return () => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  const lockSync = (holdMs = 180) => {
    syncingRef.current = true;
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncingRef.current = false;
      syncTimerRef.current = null;
    }, holdMs);
  };

  const mirror = (source: HTMLVideoElement | null, target: HTMLVideoElement | null, action: 'play' | 'pause' | 'seek') => {
    if (!source || !target || syncingRef.current) return;
    if (action === 'pause' && (source.ended || target.paused)) return;
    if (
      action === 'play' &&
      Number.isFinite(target.duration) &&
      target.duration > 0 &&
      source.currentTime >= target.duration - 0.05
    ) {
      return;
    }
    const drift = Math.abs(target.currentTime - source.currentTime);
    if (action === 'seek' && drift <= 0.25) return;
    if (action === 'play' && !target.paused && drift <= 0.25) return;

    lockSync(180);
    if (drift > 0.25 && target.readyState >= 1) {
      target.currentTime = Math.min(
        source.currentTime,
        Number.isFinite(target.duration) ? target.duration : source.currentTime,
      );
    }
    if (action === 'play' && target.paused) void target.play().catch(() => undefined);
    if (action === 'pause' && !target.paused) target.pause();
  };

  const syncPlay = () => {
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a && !b) return;
    lockSync(220);
    if (a) {
      if (a.readyState >= 1) a.currentTime = 0;
      void a.play().catch(() => undefined);
    }
    if (b) {
      if (b.readyState >= 1) b.currentTime = 0;
      void b.play().catch(() => undefined);
    }
  };

  const syncPause = () => {
    const a = refVideoEl.current;
    const b = outVideoEl.current;
    if (!a && !b) return;
    lockSync(150);
    a?.pause();
    b?.pause();
  };

  const hasOutput = Boolean(job.result?.outputMp4Url);
  const hasAnyVideo = Boolean(job.result?.refClipMp4Url || job.result?.outputMp4Url);

  const refVideoAsset = job.assets?.find((a) => a.role === 'ref_video');
  const finalAsset = job.assets?.find((a) => a.role === 'final_mp4');
  const refClipSrc = withCacheBuster(job.result?.refClipMp4Url, refVideoAsset?.createdAt ?? job.updatedAt);
  const outputSrc = withCacheBuster(job.result?.outputMp4Url, finalAsset?.createdAt ?? job.updatedAt);

  const voiceExt = getAudioExtension(job.result?.clonedWavUrl);
  const voiceDownloadHref = job.result?.clonedWavUrl
    ? `${job.result.clonedWavUrl.split('?')[0]}?download=1`
    : undefined;
  const outputDownloadHref = job.result?.outputMp4Url
    ? `${job.result.outputMp4Url.split('?')[0]}?download=1`
    : undefined;

  const speechShare =
    typeof job.result?.speechShare === 'number' && Number.isFinite(job.result.speechShare)
      ? job.result.speechShare
      : null;

  const handleOpenStudio = async (inline: boolean) => {
    if (!hasOutput) return;
    setOpeningStudio(true);
    setBlockedStudioUrl(null);
    onError('');
    const targetJobId = job.id;
    const popup = !inline ? window.open('about:blank', '_blank') : null;
    try {
      const session = await api.openStudio(targetJobId);
      if (jobIdRef.current !== targetJobId) {
        if (popup && !popup.closed) popup.close();
        return;
      }
      setStudio(session);
      if (inline) {
        setEmbedStudio(true);
        setStudioReloadKey((k) => k + 1);
      } else if (popup && !popup.closed) {
        popup.opener = null;
        popup.location.href = session.url;
      } else {
        const opened = window.open(session.url, '_blank', 'noopener,noreferrer');
        if (!opened) {
          setBlockedStudioUrl(session.url);
          onError('浏览器拦截了弹窗，请点击下方链接在新标签页打开 Popost Video Studio。');
        }
      }
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      if (jobIdRef.current === targetJobId) {
        onError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (jobIdRef.current === targetJobId) {
        setOpeningStudio(false);
      }
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="wb-card">
        <div className="wb-card-title">
          <span>原片 vs 复刻成片并排同步对比</span>
          <div className="wb-row">
            {speechShare !== null && (
              <span className={`wb-badge ${speechShare < 0.7 ? 'wb-badge-warn' : 'wb-badge-ok'}`}>
                口播词级匹配 {Math.round(speechShare * 100)}%
              </span>
            )}
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              disabled={!hasAnyVideo}
              onClick={syncPlay}
            >
              ▶ 同步从头播放
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={!hasAnyVideo}
              onClick={syncPause}
            >
              ⏸ 暂停
            </button>
          </div>
        </div>

        {job.result?.limitations && job.result.limitations.length > 0 && (
          <div className="wb-alert-warn" role="status">
            <strong>质检说明：</strong>
            {job.result.limitations.join('；')}
          </div>
        )}

        <div className="wb-compare-grid">
          <div className="wb-field">
            <span className="wb-label">参考原片片段</span>
            {refClipSrc ? (
              <video
                ref={refVideoEl}
                controls
                src={refClipSrc}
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
            {outputSrc ? (
              <video
                ref={outVideoEl}
                controls
                src={outputSrc}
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
            {outputDownloadHref ? (
              <a
                className="wb-btn"
                href={outputDownloadHref}
                download="remake-final.mp4"
                style={{ textDecoration: 'none' }}
              >
                下载成片 MP4
              </a>
            ) : (
              <button type="button" className="wb-btn" disabled title="请先完成成片渲染">
                下载成片 MP4
              </button>
            )}
            {voiceDownloadHref && (
              <a
                className="wb-btn"
                href={voiceDownloadHref}
                download={`cloned-voice.${voiceExt}`}
                style={{ textDecoration: 'none' }}
              >
                下载克隆音频 ({voiceExt.toUpperCase()})
              </a>
            )}
          </div>

          <div className="wb-row">
            <button
              type="button"
              className="wb-btn"
              onClick={() => void handleOpenStudio(true)}
              disabled={openingStudio || !hasOutput}
              title={!hasOutput ? '请先完成成片渲染后再打开 Studio' : undefined}
            >
              {openingStudio ? '启动 Studio...' : embedStudio ? '刷新内嵌 Studio' : '内嵌打开 Studio'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-primary"
              onClick={() => void handleOpenStudio(false)}
              disabled={openingStudio || !hasOutput}
              title={!hasOutput ? '请先完成成片渲染后再打开 Studio' : undefined}
            >
              新标签页打开 Popost Studio ↗
            </button>
          </div>
        </div>
        {blockedStudioUrl && (
          <div className="wb-alert-warn wb-alert-dismissible" role="status">
            <span>
              弹窗已被浏览器拦截，请手动打开：{' '}
              <a
                href={blockedStudioUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: 'inherit', textDecoration: 'underline' }}
              >
                {blockedStudioUrl}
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
        )}
      </div>

      {embedStudio && studio && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>Popost Video Studio ({studio.url})</span>
            <button type="button" className="wb-btn wb-btn-sm" onClick={() => setEmbedStudio(false)}>
              收起内嵌视图
            </button>
          </div>
          <iframe
            key={studioReloadKey}
            className="wb-studio-iframe"
            src={withCacheBuster(studio.url, String(studioReloadKey))}
            title="Popost Video Studio"
            sandbox="allow-scripts allow-same-origin allow-downloads"
            allow="clipboard-write"
            referrerPolicy="no-referrer"
          />
        </div>
      )}
    </div>
  );
}
