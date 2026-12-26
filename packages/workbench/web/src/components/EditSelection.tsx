import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { editMarks, packMarks, MAX_EDIT_MARKS, trackAt, type EditMark, type EditBox, type EditRect, type EditTrack, type JobAsset } from '../../../shared/types.ts';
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
    if (typeof el.showModal === 'function') {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute('open', '');
    }
    return () => {
      if (typeof el.close === 'function' && el.open) el.close();
      else el.removeAttribute('open');
    };
  }, [open]);

  return <div className="wb-field wb-edit-selection">
    <div className="wb-row">
      <button type="button" className="wb-btn wb-btn-sm" disabled={disabled || unavailable}
        onClick={() => setOpen(true)}>{saved ? '查看或重画' : '框选' + subject}</button>
      {saved ? <>
        <span className="wb-badge wb-badge-ok">已框选{subject} · {saved.additional ? editMarks(saved).length + ' 处' : '原片 ' + saved.atSec.toFixed(2) + 's'}</span>
        <button type="button" className="wb-btn wb-btn-sm" disabled={disabled || trimDirty}
          onClick={() => void props.onSave(null)}>清除框选</button>
      </> : <span className="wb-muted">可选 · 同框有多个{subject}时，指定要替换的那一个。</span>}
    </div>
    {unavailable ? <span role="status" className="wb-label">请先{rangeInvalid ? '调整' : '保存'}裁切区间，再框选目标。</span>
      : saved && <span className="wb-muted">切镜或遮挡后可继续补框。分析后到步骤②核对跟踪。更换原片、区间或替换对象会清除全部框选。</span>}
    {open && <dialog ref={dialog} className="wb-edit-dialog" aria-label={'框选' + subject}
      onCancel={e => { e.preventDefault(); if (!disabled) setOpen(false); }}>
      <div className="wb-field">
        <strong>框选{subject}</strong>
        <span className="wb-label">暂停在清晰画面，框住一个{subject}，点「记下此框」。切镜或遮挡后再框同一{subject}，最后一起保存。</span>
        <EditVideo asset={props.asset} start={props.start} end={props.end}
          editor={{ ...props, disabled: disabled || unavailable, close: () => setOpen(false) }} />
      </div>
    </dialog>}
  </div>;
}

export function TrackReview({ asset, track, duration }: { asset: JobAsset; track: EditTrack; duration: number }) {
  const covered = track.points.filter(p => p.box).length;
  const automatic = track.points.filter(p => p.automatic).length;
  const manual = track.points.filter(p => p.manual).length;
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
      {' · '}检测到 {track.points.filter(p => p.cut).length} 次切镜
      {automatic > 0 && ' · 自动定位 ' + automatic + ' 处'}
      {manual > 0 && ' · 已关联 ' + manual + ' 处框选'}
      {matches.length > 0 && ' · 自动跨镜关联 ' + matches.length + ' 次'}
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
  const [marks, setMarks] = useState(() => editMarks(editor?.saved));
  const [selection, setSelection] = useState<EditMark>();
  const [drawing, setDrawing] = useState(false);
  const [coordDrafts, setCoordDrafts] = useState<Partial<Record<'x' | 'y' | 'w' | 'h', string>>>({});
  const frameTime = displayedTime(track, time);
  const point = track && ready ? trackAt(track, frameTime) : undefined;
  const paused = ready && !playing && !editor?.disabled;
  const recorded = marks.find(m => Math.abs(m.atSec - time) < .001);
  const draft = selection && Math.abs(selection.atSec - time) < .001 ? selection : undefined;
  const box = paused ? draft ?? recorded : undefined;
  const small = box && !drawing && (box.w < .03 || box.h < .03);
  const full = marks.length >= MAX_EDIT_MARKS && !recorded;
  const pending = draft ? [...marks.filter(m => m !== recorded), draft].sort((a,b) => a.atSec-b.atSec) : marks;
  const packed = packMarks(pending);
  const savedMarks = editMarks(editor?.saved);
  const changed = pending.length !== savedMarks.length || pending.some((m, i) => {
    const other = savedMarks[i]!;
    return m.atSec !== other.atSec || m.x !== other.x || m.y !== other.y || m.w !== other.w || m.h !== other.h;
  });
  const canSave = paused && changed && !drawing && !small && !(draft && full);
  const manualTimes = track?.points.filter((p, i, all) => p.automatic || p.manual || p.cut || (p.recovered && !all[i-1]?.recovered));

  function reset() {
    drag.current = null;
    setDrawing(false);
    setSelection(undefined);
    setCoordDrafts({});
  }

  function seek(t: number) {
    const el = video.current!;
    el.pause();
    reset();
    if (el.currentTime === t) return sync();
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

  function clampMarkRect(nextX: number, nextY: number, nextW: number, nextH: number) {
    const w = Number(Math.min(1, Math.max(0.03, nextW)).toFixed(4));
    const h = Number(Math.min(1, Math.max(0.03, nextH)).toFixed(4));
    const x = Number(Math.min(1 - w, Math.max(0, nextX)).toFixed(4));
    const y = Number(Math.min(1 - h, Math.max(0, nextY)).toFixed(4));
    setSelection({ assetId: asset.id, atSec: time, x, y, w, h });
  }

  function placeDefaultBox() {
    if (!currentFrame()) return;
    clampMarkRect(0.25, 0.15, 0.5, 0.7);
  }

  function handleSurfaceKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || !currentFrame()) return;
    const base = box;
    if (!base) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        placeDefaultBox();
      }
      return;
    }
    const step = e.shiftKey ? 0.05 : 0.01;
    let dx = 0;
    let dy = 0;
    let dw = 0;
    let dh = 0;
    if (e.key === 'ArrowLeft') {
      if (e.shiftKey) dw = -step;
      else dx = -step;
    } else if (e.key === 'ArrowRight') {
      if (e.shiftKey) dw = step;
      else dx = step;
    } else if (e.key === 'ArrowUp') {
      if (e.shiftKey) dh = -step;
      else dy = -step;
    } else if (e.key === 'ArrowDown') {
      if (e.shiftKey) dh = step;
      else dy = step;
    } else {
      return;
    }
    e.preventDefault();
    clampMarkRect(base.x + dx, base.y + dy, base.w + dw, base.h + dh);
  }

  async function save() {
    if (!editor || !canSave || !currentFrame()) return;
    setError('');
    const saved = await editor.onSave(packed ?? null);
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
        {editor && paused && <div className="wb-edit-surface" role="group" tabIndex={0} aria-label="在原视频上框选目标"
          onKeyDown={handleSurfaceKeyDown}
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
      <input id="edit-selection-time" name="editSelectionTime" type="range" aria-label={editor ? '选择框选时间' : '查看跟踪时间'} min={start} max={last} step={.01}
        value={time} disabled={!ratio || editor?.disabled} onChange={e => seek(e.target.valueAsNumber)} />
      <span>{time.toFixed(2)} / {end.toFixed(2)}s</span>
    </div>
    {editor && <div className="wb-edit-marks">
      <strong>同一{editor.target === 'person' ? '人物' : '物品'} · 已记下 {marks.length}/{MAX_EDIT_MARKS}</strong>
      {marks.map(m => <button type="button" key={m.atSec} className="wb-btn wb-btn-sm"
        aria-pressed={recorded === m} disabled={!ratio || editor.disabled || drawing}
        onClick={() => seek(m.atSec)}>{m.atSec.toFixed(2)}s</button>)}
    </div>}
    {!!manualTimes?.length && <div className="wb-edit-marks">
      <strong>核对选段</strong>
      {manualTimes.map(p => <button type="button" key={p.t} className="wb-btn wb-btn-sm"
        disabled={!ratio} onClick={() => seek(p.t)}>{p.automatic ? '自动定位' : p.manual ? '框选' : p.cut ? '切镜' : '恢复'} · {p.t.toFixed(2)}s</button>)}
    </div>}
    {error && <span role="alert" className="wb-alert-err">{error}</span>}
    {track && <span className="wb-label">{!ready ? '正在读取画面…' : point?.box ? '当前目标已定位。'
      : <strong style={{ color: 'var(--warn)' }}>当前未跟踪到目标，保留原画面。</strong>}</span>}
    {editor && <>
      <div className="wb-row">
        <button type="button" className="wb-btn wb-btn-sm" disabled={!paused || drawing || (!recorded && full)} onClick={placeDefaultBox}>
          放置默认框
        </button>
        {box && paused && (
          <div className="wb-row wb-edit-coords" role="group" aria-label="选框坐标百分比">
            {([
              ['x', 'X%', box.x],
              ['y', 'Y%', box.y],
              ['w', 'W%', box.w],
              ['h', 'H%', box.h],
            ] as const).map(([field, label, val]) => {
              const draftVal = coordDrafts[field];
              const commitCoord = (raw: string) => {
                setCoordDrafts((prev) => {
                  if (!(field in prev)) return prev;
                  const next = { ...prev };
                  delete next[field];
                  return next;
                });
                if (raw.trim() === '' || !currentFrame()) return;
                const num = Number(raw);
                if (!Number.isFinite(num)) return;
                const ratioVal = num / 100;
                clampMarkRect(
                  field === 'x' ? ratioVal : box.x,
                  field === 'y' ? ratioVal : box.y,
                  field === 'w' ? ratioVal : box.w,
                  field === 'h' ? ratioVal : box.h,
                );
              };
              return (
                <label key={field} className="wb-edit-coord-field">
                  <span>{label}</span>
                  <input
                    id={`edit-coord-${field}`}
                    name={`editCoord_${field}`}
                    type="number"
                    className="wb-input wb-trim-num"
                    aria-label={`选框 ${label}`}
                    min={field === 'w' || field === 'h' ? 3 : 0}
                    max={100}
                    step={1}
                    value={draftVal ?? String(Math.round(val * 100))}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setCoordDrafts((prev) => ({ ...prev, [field]: raw }));
                    }}
                    onBlur={(e) => commitCoord(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitCoord(e.currentTarget.value);
                      }
                    }}
                  />
                </label>
              );
            })}
          </div>
        )}
        <span className="wb-muted" style={{ fontSize: 11 }}>
          键盘：聚焦画面后方向键移动 1%，Shift+方向键缩放 5%
        </span>
      </div>
      <span role="status" className="wb-label">{small ? '选框过小，请重新框选，宽高至少各占画面的 3%。'
        : playing ? '请暂停后框选。' : full ? '已达到上限，可点时间修改或移除已有框。'
          : draft ? '当前框还没记下，切换画面前请先记下，或直接保存所有框。'
            : recorded ? '当前帧已记下。在画面上拖动可重新框选，或拖动时间轴继续补框。'
              : ready ? '在画面上拖动框选。' : '正在读取画面…'}</span>
      <div className="wb-row wb-edit-actions">
        <button type="button" className="wb-btn" onClick={reset} disabled={!draft || !paused}>重画</button>
        {recorded && <button type="button" className="wb-btn wb-btn-danger" disabled={!paused || drawing}
          onClick={() => { setMarks(marks.filter(m => m !== recorded)); reset(); }}>移除此框</button>}
        <button type="button" className="wb-btn" disabled={!draft || !paused || small || drawing || full}
          onClick={() => { setMarks(pending); reset(); }}>{recorded ? '更新此框' : '记下此框'}</button>
        <button type="button" className="wb-btn" onClick={editor.close} disabled={editor.disabled}>取消</button>
        <button type="button" className="wb-btn wb-btn-primary" onClick={() => void save()}
          disabled={!canSave}>{!packed && editor.saved ? '保存并清除框选' : '保存框选'}</button>
      </div>
    </>}
  </>;
}
