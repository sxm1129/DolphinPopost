import { trackAt, type EditTrack } from './types.ts';

export const MASK_WIDTH = 384;
export const MASK_HEIGHT = 216;
type Point = EditTrack['points'][number];

// Binary plane in row-major order, shared by browser preview and FFmpeg.
export function decodePlane(data: unknown): Uint8Array | undefined {
  if (typeof data !== 'string' || !data || data.length > 5464) return;
  let runs: string;
  try { runs = atob(data); } catch { return; }
  if (runs.length > 4096 || runs.charCodeAt(runs.length-1) === 255) return;
  const plane = new Uint8Array(MASK_WIDTH * MASK_HEIGHT);
  let offset = 0, value = 0;
  for (let i = 0; i < runs.length; i++) {
    const count = runs.charCodeAt(i);
    if (offset + count > plane.length) return;
    if (value) plane.fill(value, offset, offset + count);
    if (count !== 255) value ^= 255;
    offset += count;
  }
  return offset === plane.length ? plane : undefined;
}

export function validPlanes(p: Point, segmented: boolean) {
  if (!segmented || !p.box) return p.mask === undefined && p.protected === undefined;
  const mask = decodePlane(p.mask);
  const keep = p.protected === undefined ? undefined : decodePlane(p.protected);
  if (!mask || (p.protected !== undefined && !keep)) return false;
  const [x,y,w,h] = p.box;
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const col = i % MASK_WIDTH, row = Math.floor(i / MASK_WIDTH);
    if (keep?.[i] || col < Math.floor(x*MASK_WIDTH) || col >= Math.ceil((x+w)*MASK_WIDTH) ||
        row < Math.floor(y*MASK_HEIGHT) || row >= Math.ceil((y+h)*MASK_HEIGHT)) return false;
    count++;
  }
  return count > 0;
}

export function displayedTime(track: EditTrack | undefined, t: number) {
  return track?.segmentation && track.fps ? Math.floor(t * track.fps + 1e-6) / track.fps : t;
}

// Transport the closest measured silhouette in subject coordinates. Never
// extrapolate over a lost sample or across a shot boundary.
export function pixelMaskAt(track: EditTrack, t: number): Uint8Array | undefined {
  const current = trackAt(track, t);
  if (!current?.box || !track.segmentation) return;
  const best = track.points.reduce((a,b) => Math.abs(a.t-t) <= Math.abs(b.t-t) ? a : b);
  const plane = decodePlane(best.mask);
  if (!plane || !best.box) return;
  if (current === best) return plane;
  const [x,y,w,h] = current.box;
  const [u,v,s,d] = best.box;
  const out = new Uint8Array(plane.length);
  // A stationary occluder must not move with the selected subject.
  const next = track.points.findIndex(p => p.t >= t);
  const neighbours = next < 0 ? [best] : track.points.slice(Math.max(0, next-1), next+1);
  const keep = neighbours.map(p => {
    const blocked = decodePlane(p.protected) ?? new Uint8Array(plane.length);
    const [left,top,width,height] = p.box!;
    for (const [l,r,a,b] of p.others) {
      // Non-overlapping boxes at the measured instant have no SAM prompt.
      if (l < left+width && l+a > left && r < top+height && r+b > top) continue;
      if (l >= x+w || l+a <= x || r >= y+h || r+b <= y) continue;
      for (let j = Math.floor(r*MASK_HEIGHT); j < Math.ceil((r+b)*MASK_HEIGHT); j++) {
        blocked.fill(255, j*MASK_WIDTH+Math.floor(l*MASK_WIDTH), j*MASK_WIDTH+Math.min(MASK_WIDTH, Math.ceil((l+a)*MASK_WIDTH)));
      }
    }
    return blocked;
  });
  for (let j = Math.floor(y*MASK_HEIGHT); j < Math.min(MASK_HEIGHT, Math.ceil((y+h)*MASK_HEIGHT)); j++) {
    const row = Math.floor(v*MASK_HEIGHT + (j+.5-y*MASK_HEIGHT)*d/h);
    if (row < 0 || row >= MASK_HEIGHT) continue;
    for (let i = Math.floor(x*MASK_WIDTH); i < Math.min(MASK_WIDTH, Math.ceil((x+w)*MASK_WIDTH)); i++) {
      const col = Math.floor(u*MASK_WIDTH + (i+.5-x*MASK_WIDTH)*s/w);
      const index = j*MASK_WIDTH+i;
      if (col >= 0 && col < MASK_WIDTH && !keep[0]?.[index] && !keep[1]?.[index]) {
        out[index] = plane[row*MASK_WIDTH+col]!;
      }
    }
  }
  return out;
}
