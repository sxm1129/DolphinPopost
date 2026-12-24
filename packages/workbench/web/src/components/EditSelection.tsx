import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { trackAt, type EditBox, type EditRect, type EditTrack, type JobAsset } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import { displayedTime, MASK_HEIGHT, MASK_WIDTH, pixelMaskAt } from '../../../shared/subject-mask.ts';
import './EditSelection.css';

interface SelectionProps {
  asset: JobAsset;
  target: 'person' | 'object';
  start: number;
  end: number;
  saved?: EditBox;
  disabled: boolean;
  trimDirty: boolean;
  rangeInvalid: boolean;
  onSave: (box: EditBox | null) => Promise<boolean | undefined>;
}

export function EditSelection(props: SelectionProps) {
  const { saved, target, disabled, trimDirty, rangeInvalid } = props;
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const subject = target === 'person' ? '人物' : '物品';
  const unavailable = trimDirty || rangeInvalid;
  useEffect(() => {
    const el = dialog.current;
    if (!open || !el) return;
    el.showModal();
    return () => el.close();
  }, [open]);

  return <div className="wb-field wb-edit-selection">
    <div className="wb-row">
      <button type="button" className="wb-btn wb-btn-sm" disabled={disabled || unavailable}
        onClick={() => setOpen(true)}>{saved ? '查看或重画' : '框选' + subject}</button>
      {saved ? <>
        <span className="wb-badge wb-badge-ok">已框选{subject} · 原片 {saved.atSec.toFixed(2)}s</span>
        <button type="button" className="wb-btn wb-btn-sm" disabled={disabled || trimDirty}
          onClick={() => void props.onSave(null)}>清除框选</button>
      </> : <span className="wb-muted">可选 · 同框有多个{subject}时，指定要替换的那一个。</span>}
    </div>
    {unavailable ? <span role="status" className="wb-label">请先{rangeInvalid ? '调整' : '保存'}裁切区间，再框选目标。</span>
      : saved && <span className="wb-muted">分析后可在步骤②核对跟踪。更换原视频、修改区间或替换对象会清除框选。</span>}
    {open && <dialog ref={dialog} className="wb-edit-dialog" aria-label={'框选' + subject}
      onCancel={e => { e.preventDefault(); if (!disabled) setOpen(false); }}>
      <div className="wb-field">
        <strong>框选{subject}</strong>
        <span className="wb-label">拖动进度条，暂停在目标清晰的一帧。在画面上拖出矩形，尽量只框住这个{subject}。</span>
        <EditVideo asset={props.asset} start={props.start} end={props.end}
          editor={{ ...props, disabled: disabled || unavailable, close: () => setOpen(false) }} />
      </div>
    </dialog>}
  </div>;
}

export function TrackReview({ asset, track, duration }: { asset: JobAsset; track: EditTrack; duration: number }) {
  const covered = track.points.filter(p => p.box).length;
  const matches = track.points.filter(p => p.reidentified !== undefined);
  return <div className="wb-field">
    <div className="wb-row">
      <strong>跟踪预览</strong>
      <span className="wb-label">采样点覆盖 {covered} / {track.points.length}</span>
      <span className="wb-edit-key">替换目标</span>
      <span className="wb-edit-key wb-edit-key-other">保护其他主体</span>
    </div>
    {track.segmentation && <div className="wb-label">
      可见轮廓 · {track.segmentation === 'sam2' ? 'SAM 2' : 'GrabCut 估算，请仔细核对遮挡处'}
      {track.points.some(p => p.temporal) && ` · 前后帧联合分割 ${track.points.filter(p => p.temporal).length} 点`}
      {' · '}检测到 {track.points.filter(p => p.cut).length} 次切镜，跨镜重识别 {matches.length} 次
      {matches.map(p => <span key={p.t}> · {p.t.toFixed(2)}s</span>)}
      {matches.length > 0 && '。请确认切镜前后是同一主体。'}
      {track.points.some(p => p.recovered) && ` · 遮挡后重新关联 ${track.points.filter(p => p.recovered).length} 点，请核对身份`}
    </div>}
    <EditVideo asset={asset} start={0} end={duration} track={track} />
    <span className="wb-label">目标丢失时保留原画面。若框选偏移或跟错主体，请回到步骤①重画并重新分析。</span>
  </div>;
}

function Silhouette({ track, time }: { track: EditTrack; time: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const mask = pixelMaskAt(track, time);
    const image = ctx.createImageData(MASK_WIDTH, MASK_HEIGHT);
    if (mask) for (let i = 0; i < mask.length; i++) {
      if (mask[i]) image.data.set([33, 233, 158, 108], i * 4);
    }
    ctx.putImageData(image, 0, 0);
  }, [track, time]);
  return <canvas ref={canvas} aria-label="目标可见区域" width={MASK_WIDTH} height={MASK_HEIGHT}
    style={{ pointerEvents: 'none', position: 'absolute', inset: 0, width: '100%', height: '100%' }} />;
}

function Overlay({ rect: [x, y, w, h], protect }: { rect: EditRect; protect?: boolean }) {
  return <span className={protect ? 'wb-edit-box wb-edit-protected' : 'wb-edit-box'}
    style={{ left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' }} />;
}

function position(e: PointerEvent<HTMLDivElement>) {
  const bounds = e.currentTarget.getBoundingClientRect();
  const ratio = (n: number) => Math.min(1, Math.max(0, n));
  return { x: ratio((e.clientX - bounds.left) / bounds.width), y: ratio((e.clientY - bounds.top) / bounds.height) };
}

interface VideoProps {
  asset: JobAsset;
  start: number;
  end: number;
  editor?: SelectionProps & { close: () => void };
  track?: EditTrack;
}

function EditVideo({ asset, start, end, editor, track }: VideoProps) {
  const video = useRef<HTMLVideoElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [time, setTime] = useState(editor?.saved?.atSec ?? start);
  const [ratio, setRatio] = useState(0);
  const [last, setLast] = useState(end - .01);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [selection, setSelection] = useState(editor?.saved);
  const [drawing, setDrawing] = useState(false);
  const frameTime = displayedTime(track, time);
  const point = track && ready ? trackAt(track, frameTime) : undefined;
  const paused = ready && !playing && !editor?.disabled;
  const box = paused && selection && Math.abs(selection.atSec - time) < .001 ? selection : undefined;
  const small = box && !drawing && (box.w < .03 || box.h < .03);
  const canSave = box && box !== editor?.saved && !drawing && !small;

  function reset() {
    drag.current = null;
    setDrawing(false);
    setSelection(undefined);
  }

  function seek(t: number) {
    const el = video.current!;
    el.pause();
    reset();
    setReady(false);
    setTime(t);
    el.currentTime = t;
  }

  // timeupdate alone can lag a moving target by several frames.
  useEffect(() => {
    if (!playing) return;
    const el = video.current!;
    let raf: number;
    const update = () => {
      if (el.currentTime >= last) {
        el.pause();
        el.currentTime = last;
      } else {
        setTime(el.currentTime);
        raf = requestAnimationFrame(update);
      }
    };
    raf = requestAnimationFrame(update);
    return () => cancelAnimationFrame(raf);
  }, [last, playing]);

  function sync() {
    const el = video.current!;
    const available = !el.seeking && el.readyState >= 2 && el.currentTime >= start && el.currentTime < end;
    setReady(available);
    if (available) setTime(el.currentTime);
  }

  function currentFrame() {
    const el = video.current!;
    return paused && el.paused && !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - time) < .001;
  }

  function move(e: PointerEvent<HTMLDivElement>, finish: boolean) {
    const from = drag.current;
    if (!from || from.id !== e.pointerId) return;
    if (!currentFrame()) return reset();
    const to = position(e);
    const w = Number(Math.abs(from.x - to.x).toFixed(6));
    const h = Number(Math.abs(from.y - to.y).toFixed(6));
    if (!Number.isFinite(w + h)) return reset();
    setSelection({ assetId: asset.id, atSec: time, x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w, h });
    if (finish) {
      drag.current = null;
      setDrawing(false);
    }
  }

  async function save() {
    if (!editor || !canSave || !currentFrame()) return;
    setError('');
    const saved = await editor.onSave(box);
    if (saved) editor.close();
    else if (saved === false) setError('框选未保存，请重试。');
  }

  return <>
    <div className="wb-edit-stage">
      <div className="wb-edit-frame" style={{ width: ratio ? `min(100%, ${ratio * 52}dvh)` : '100%' }}>
        <video ref={video} src={withCacheBuster(asset.url, asset.id)} muted playsInline preload="auto"
          aria-label={editor ? '原视频' : '裁切原片'}
          onLoadedMetadata={({ currentTarget: el }) => {
            setRatio(el.videoWidth / el.videoHeight);
            if (Number.isFinite(el.duration)) setLast(Math.min(end, el.duration) - .01);
            if (el.currentTime !== time) el.currentTime = time;
          }}
          onLoadedData={sync} onSeeking={() => setReady(false)} onSeeked={sync} onTimeUpdate={sync}
          onPlay={() => { reset(); setPlaying(true); }}
          onPause={() => { setPlaying(false); sync(); }}
          onError={() => { setReady(false); setError('无法预览视频，请检查文件格式或重新上传。'); }} />
        {editor && paused && <div className="wb-edit-surface" role="group" aria-label="在原视频上框选目标"
          onPointerDown={e => {
            if (e.button !== 0 || drag.current || !currentFrame()) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            reset();
            drag.current = { id: e.pointerId, ...position(e) };
            setDrawing(true);
          }}
          onPointerMove={e => move(e, false)} onPointerUp={e => move(e, true)}
          onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) reset(); }}
          onPointerCancel={e => { if (drag.current?.id === e.pointerId) reset(); }} />}
        {box && <Overlay rect={[box.x, box.y, box.w, box.h]} />}
        {point?.box && (track?.segmentation ? <Silhouette track={track} time={frameTime} /> : <Overlay rect={point.box} />)}
        {point?.others.map((rect, i) => <Overlay key={i} rect={rect} protect />)}
      </div>
    </div>
    <div className="wb-row wb-edit-controls">
      <button className="wb-btn wb-btn-sm" type="button" disabled={!ratio || editor?.disabled} onClick={() => {
        const el = video.current!;
        if (!el.paused) return el.pause();
        if (el.currentTime >= last) seek(start);
        void el.play().catch(() => setError('播放失败，请重试或拖动进度条查看。'));
      }}>{playing ? '暂停' : '播放'}</button>
      <input type="range" aria-label={editor ? '选择框选时间' : '查看跟踪时间'} min={start} max={last} step={.01}
        value={time} disabled={!ratio || editor?.disabled} onChange={e => seek(e.target.valueAsNumber)} />
      <span>{time.toFixed(2)} / {end.toFixed(2)}s</span>
    </div>
    {error && <span role="alert" className="wb-alert-err">{error}</span>}
    {track && <span className="wb-label">{!ready ? '正在读取画面…' : point?.box ? '当前目标已定位。'
      : <strong style={{ color: 'var(--warn)' }}>当前未跟踪到目标，保留原画面。</strong>}</span>}
    {editor && <>
      <span role="status" className="wb-label">{small ? '选框过小，请重新框选，宽高至少各占画面的 3%。'
        : playing ? '请暂停后框选。' : box ? '移动进度或播放会清除本次选框。' : ready ? '在画面上拖动框选。' : '正在读取画面…'}</span>
      <div className="wb-row wb-edit-actions">
        <button type="button" className="wb-btn" onClick={reset} disabled={!box}>重画</button>
        <button type="button" className="wb-btn" onClick={editor.close} disabled={editor.disabled}>取消</button>
        <button type="button" className="wb-btn wb-btn-primary" onClick={() => void save()}
          disabled={!canSave}>保存框选</button>
      </div>
    </>}
  </>;
}
