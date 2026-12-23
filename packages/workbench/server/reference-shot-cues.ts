import type { ShotTemplate } from './reference-shots.ts';

type Slot = NonNullable<ShotTemplate['shots']>[number];
type Span = { slot: Slot; frame: number; frames: number };
type Fields = Record<string, unknown>;
type Window = { start: number; end: number; fps: number; ratio: number; shotStart: number; shotEnd: number };

const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const bounded = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const fraction = (n: unknown): n is number => bounded(n, 0, 1);
const frameNumber = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const hex = (v: unknown) => typeof v === 'string' && /^#[a-f\d]{6}$/i.test(v) ? v : '';
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
const label = (v: unknown, names: Record<string, string>) =>
  typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : '';

// templateFrom rounds absolute source frames, not each shot's length independently.
function matchShot(measured: unknown, index: number, count: number, span: Span, fps: number) {
  const { source, shots } = fields(measured);
  const sourceFps = fields(source).fps;
  if (!bounded(sourceFps, 1, 1000) || !Array.isArray(shots) || shots.length !== count) return;
  const shot = fields(shots[index]);
  const { start, end } = shot;
  const ratio = fps / sourceFps;
  if ((shot.index !== undefined && shot.index !== index) || !frameNumber(start) || !frameNumber(end) ||
      Math.round(start * ratio) !== span.frame || Math.round(end * ratio) !== span.frame + span.frames) return;
  return { shot, ratio };
}

// frame * (target / source) and (frame / source) * target can straddle the
// same half-frame. Snap only floating point round-off, not real sub-frame timing.
function snapHalfFrame(value: number) {
  const half = Math.round(value * 2) / 2;
  return Math.abs(value - half) <= 4 * Number.EPSILON * Math.max(1, value) ? half : value;
}

// Round once on the whole shot before splitting clips. If a one-frame change
// collapses at a lower rate, the frame containing its onset owns it.
export function templateInterval(a: number, b: number, shotStart: number, shotEnd: number) {
  if (!(b > a) || shotEnd <= shotStart) return;
  const onset = snapHalfFrame(a);
  const start = Math.round(onset), end = Math.round(snapHalfFrame(b));
  if (end > start) return { start, end };
  if (start < shotStart || start > shotEnd) return;
  const frame = Math.max(shotStart, Math.min(shotEnd - 1, Math.floor(onset)));
  return { start: frame, end: frame + 1 };
}

function timing(item: Fields, w: Window) {
  if (!frameNumber(item.start) || !frameNumber(item.end)) return;
  const interval = templateInterval(item.start * w.ratio, item.end * w.ratio, w.shotStart, w.shotEnd);
  if (!interval) return;
  const { start, end } = interval;
  const from = Math.max(start, w.start), to = Math.min(end, w.end);
  if (to <= from) return;
  const sec = (frame: number) => Number(((frame - w.start) / w.fps).toFixed(3));
  const text = `${sec(from)}–${sec(to)} 秒${start < from ? '延续上段' : ''}`;
  return { text, continues: end > to };
}

function area(box: unknown): string {
  if (!Array.isArray(box) || box.length !== 4) return '';
  const [x, y, width, height] = box;
  if (!fraction(x) || !fraction(y) || !fraction(width) || !fraction(height)) return '';
  // The measurement rounds position and size separately to three decimal places.
  if (!width || !height || x + width > 1.001 || y + height > 1.001) return '';
  return `左${pct(x)}、上${pct(y)}、宽${pct(width)}、高${pct(height)}`;
}

const actions = {
  appear: { instant: '瞬间出现', fade: '淡入', slide: '滑入', scale: '放大出现', wipe: '擦入' },
  disappear: { instant: '瞬间消失', fade: '淡出', slide: '滑出', scale: '缩小消失', wipe: '擦除' },
  change: { instant: '瞬间变化', fade: '渐变', slide: '滑动', scale: '缩放', wipe: '擦拭变化' },
};

function localMotion(e: Fields, w: Window): string {
  const when = timing(e, w);
  const box = area(e.box);
  if (!when || !box || (e.kind !== 'appear' && e.kind !== 'disappear' && e.kind !== 'change')) return '';
  const action = label(e.how, actions[e.kind]) || { appear: '出现', disappear: '消失', change: '变化' }[e.kind];
  const direction = label(e.direction, { left: '向左', right: '向右', up: '向上', down: '向下' });
  const ease = label(e.ease, { linear: '匀速', in: '缓入', out: '缓出', 'in-out': '缓入缓出' });
  const colour = hex(e.colour);
  return [`${when.text}，局部（${box}）${direction}${action}`, ease, colour && `色调 ${colour}`,
    when.continues && '动作延续至下一段'].filter(Boolean).join('，');
}

function cameraCue(slot: Slot, camera: Fields, w: Window): string {
  if (camera.kind === 'static') return '固定机位';
  if (camera.kind === 'unsteady') return '保留手持晃动';
  const zoom = camera.kind === 'move' ? camera.zoomPerS : slot.camera?.zoom;
  const pan = camera.kind === 'move' ? camera.panPerS : slot.camera?.pan;
  const [x, y] = Array.isArray(pan) ? pan : [];
  const parts: string[] = [];
  if (camera.kind === 'move' && Array.isArray(camera.moves) && camera.moves.length) {
    for (const raw of camera.moves.slice(0, 4)) {
      const move = fields(raw);
      const when = timing(move, w);
      if (!when || !Array.isArray(move.scale)) continue;
      const [a, b] = move.scale;
      if (!bounded(a, 1, 100) || !bounded(b, 1, 100) || a === b) continue;
      const [fx, fy] = Array.isArray(move.focus) ? move.focus : [];
      const focus = fraction(fx) && fraction(fy) ? `以左${pct(fx)}、上${pct(fy)}为中心` : '';
      const finish = when.continues ? '，动作延续至下一段' : `至${Number(b.toFixed(3))}倍`;
      parts.push(`${when.text}${focus}${b > a ? '推进' : '拉远'}${finish}`);
    }
    if (!parts.length) parts.push('保持当前镜头倍率');
  } else if (bounded(zoom, -10, 10) && Math.abs(zoom) >= 0.005) {
    parts.push(`镜头${zoom > 0 ? '推进' : '拉远'}，每秒${pct(Math.abs(zoom))}`);
  }
  if (bounded(x, -10, 10) && x) parts.push(`画面每秒向${x > 0 ? '右' : '左'}移${pct(Math.abs(x))}画宽`);
  if (bounded(y, -10, 10) && y) parts.push(`画面每秒向${y > 0 ? '下' : '上'}移${pct(Math.abs(y))}画高`);
  return parts.join('，');
}

// Only numeric facts, validated colours and known labels leave the local measurement.
// The reader's free text, OCR, original layer contents and transition descriptions stay out.
export function shotCues(span: Span, index: number, count: number, fps: number, measured: unknown) {
  const { slot, frame, frames } = span;
  const match = matchShot(measured, index, count, span, fps);
  const shot = match?.shot ?? {};
  const background = hex(shot.background) || (typeof slot.note === 'string' && /\bground (#[a-f\d]{6})\b/i.exec(slot.note)?.[1]);
  const fill = fraction(shot.fill) ? shot.fill : slot.fill;
  const palette = Array.isArray(shot.palette) ? shot.palette.slice(0, 6).map((raw) => {
    const { hex: colour, share } = fields(raw);
    return hex(colour) && fraction(share) && share ? `${hex(colour)} ${pct(share)}` : '';
  }).filter(Boolean) : [];
  const look = [
    count > 1 && (index === 0 ? '开场' : index === count - 1 ? '收尾' : '展开'),
    label(slot.elements?.frame, { full: '全画幅', designed: '分层构图' }),
    label(slot.source, { picture: '保持静态底图', colour: '简洁色块构图', footage: '保持画面连续运动' }),
    fraction(fill) && `非背景区域约占${pct(fill)}`,
    background && `背景主色 ${background}`,
    palette.length && `按画面占比配色 ${palette.join('、')}`,
  ].filter(Boolean).join('，');
  function cue(start: number, end: number, limit: number): string {
    const window = { start, end, fps, ratio: match?.ratio ?? 1, shotStart: frame, shotEnd: frame + frames };
    const events = Array.isArray(shot.events) ? shot.events.slice(0, 24) : [];
    const target = area(slot.aim?.box);
    const opening = slot.aim?.at === 'start' && start === frame && target && `起始画面取自末帧区域（${target}）`;
    const closing = slot.aim?.at === 'end' && end === frame + frames && target && `结束时对准首帧区域（${target}）`;
    const parts = [look, opening, cameraCue(slot, fields(shot.camera), window), closing, ...events.map(e => localMotion(fields(e), window))];
    let text = '';
    for (const part of parts) {
      if (!part) continue;
      const next = text ? `${text}。${part}` : part;
      if (next.length > limit) break;
      text = next;
    }
    return text;
  }
  return { matched: !!match, summary: cue(frame, frame + frames, 320), clip: (a: number, b: number) => cue(a, b, 1200) };
}
