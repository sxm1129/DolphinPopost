/** Explain the whole-video motion and camera dimensions alongside each shot's time-mapped scores. */
import { allEvents, fpsOf, pairEvents, pairShots } from '../score/pair';
import type { ShotDifference } from '../score/shots';
import { camera } from '../score/time';
import type { Measure, MotionEvent } from '../types';

type MissedEvent = Pick<MotionEvent, 'kind' | 'how' | 'direction' | 'box'> & { fromSec: number; toSec: number };
interface MotionEvents { reference: number; other: number; matched: number; missed: MissedEvent[] }

/** Preserve the camera dimension's one-to-one shot pairing, including its overlap threshold. */
const cameraScores = (ref: Measure, other: Measure): Map<number, number> => {
  const scores = new Map<number, number>();
  for (const { r, o } of pairShots(ref, other)) {
    const a = ref.shots[r], b = other.shots[o];
    if (!a || !b) continue;
    const result = camera({ ...ref, shots: [a] }, { ...other, shots: [b] });
    if (result.n) scores.set(r, result.score);
  }
  return scores;
};

export const withMotionEvidence = (
  shots: ShotDifference[], ref: Measure, other: Measure, map: (seconds: number) => number,
): (ShotDifference & { motionEvents: MotionEvents; cameraScore?: number })[] => {
  const a = allEvents(ref), b = allEvents(other);
  const pairs = pairEvents(a, b);
  const matchedRef = new Set(pairs.map((p) => p.r)), matchedOther = new Set(pairs.map((p) => p.o));
  const fps = fpsOf(ref), ends = ref.shots.map((s) => map(s.end / fps));
  const cameras = cameraScores(ref, other);
  // A match across a cut belongs to the reference event. Only unpaired extras follow the mapped shot spans.
  const extras = new Map<number, number>();
  b.forEach(({ t0 }, i) => {
    if (matchedOther.has(i)) return;
    const k = ends.findIndex((end) => t0 < end);
    const owner = k < 0 ? ends.length - 1 : k;
    extras.set(owner, (extras.get(owner) ?? 0) + 1);
  });
  // allEvents flattens in shot order. Use the original indices so even identical events stay distinct.
  let offset = 0;
  return shots.map((shot, k) => {
    const reference = ref.shots[k]?.events.length ?? 0;
    const missed = a.slice(offset, offset + reference).flatMap(({ e, t0, t1 }, i) => matchedRef.has(offset + i) ? [] : [{
      fromSec: t0, toSec: t1, kind: e.kind, how: e.how, direction: e.direction, box: e.box,
    }]);
    offset += reference;
    const matched = reference - missed.length;
    const cameraScore = cameras.get(k);
    return {
      ...shot, motionEvents: { reference, other: matched + (extras.get(k) ?? 0), matched, missed },
      ...(cameraScore === undefined ? {} : { cameraScore }),
    };
  });
};
