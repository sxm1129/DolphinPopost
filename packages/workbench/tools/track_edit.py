"""Track a selected COCO detection on the workbench's local, constant-rate clip."""
from bisect import bisect_left
import json
import math
from pathlib import Path
import sys

try:
    import cv2 as cv
    import numpy as np
except ImportError:
    if __name__ == "__main__":
        print('{"error":"unavailable"}')
        sys.exit()
    raise


DEFAULT_SOURCE_CLIP = "inputs/ref-clip.mp4"
ALLOWED_SOURCE_CLIPS = frozenset({DEFAULT_SOURCE_CLIP, "inputs/ref-clip-clean.mp4"})


def resolve_source_clip(request):
    if "sourceClip" not in request:
        return DEFAULT_SOURCE_CLIP
    value = request["sourceClip"]
    if type(value) is not str or value not in ALLOWED_SOURCE_CLIPS:
        raise ValueError("invalid sourceClip")
    return value


def _clip_load_errors():
    errors = [ImportError, OSError, ValueError, RuntimeError, KeyError, TypeError]
    try:
        from safetensors import SafetensorError
        errors.append(SafetensorError)
    except Exception:
        pass
    return tuple(errors)


def area(box):
    return box[2]*box[3]


def overlap(a, b):
    x, y, w, h = a
    u, v, s, t = b
    return max(0, min(x+w, u+s)-max(x, u)) * max(0, min(y+h, v+t)-max(y, v))


class Detection:
    def __init__(self, frame, label, confidence, rect):
        self.label = label
        self.confidence = confidence
        height, width = frame.shape[:2]
        x, y, r, b = map(int, rect)
        left, top = round(x/width, 6), round(y/height, 6)
        self.patch = cv.cvtColor(cv.resize(frame[y:b, x:r], (96, 96)), cv.COLOR_BGR2RGB)
        self.box = [left, top, min(1-left, round((r-x)/width, 6)), min(1-top, round((b-y)/height, 6))]
        self.size = np.array(self.box[2:])
        self.center = self.size/2 + self.box[:2]
        # A small colour grid retains e.g. shirt vs trousers. Avoid the background
        # on either side of the subject and downweight changes in illumination.
        dx, dy = (r-x)//5, (b-y)//10
        crop = cv.resize(frame[y+dy:b-dy, x+dx:r-dx], (6, 8), interpolation=cv.INTER_AREA)
        self.colours = cv.cvtColor(crop, cv.COLOR_BGR2LAB).astype(np.float32)
        self.colours[:, :, 0] *= .55

    def difference(self, other):
        return np.linalg.norm(self.colours - other.colours, axis=2).mean()


def distinct(rows, target=None):
    # Detector runs NMS per label. Conflicting labels for the *same* object
    # would otherwise compete for the selection and also mask it as a bystander.
    people = [d for d in rows if d.label == 0]
    objects = [d for d in rows if d.label != 0]
    if not objects:
        return people
    scores = [1.1 if d is target else d.confidence for d in objects]
    keep = cv.dnn.NMSBoxes([d.box for d in objects], scores, 0, .83)
    return people + [objects[i] for i in keep]


def select(detections, person, rect):
    # Geometric mean of coverage in each direction penalizes a box enclosing
    # the entire group and still accepts a selection inside the target.
    scored = [(overlap(rect, d.box) / math.sqrt(area(rect)*area(d.box)), d)
              for d in distinct(detections) if (d.label == 0) == person]
    scored.sort(key=lambda pair: pair[0], reverse=True)
    if not scored or scored[0][0] < .3:
        return "lost"
    if len(scored) > 1 and scored[1][0] >= .78*scored[0][0]:
        return "ambiguous"
    return scored[0][1]


def match(anchor, last, previous, current, velocity, elapsed, missed):
    # Predict only to rank actual detections. Never emit an extrapolated box.
    predicted = last.center + velocity*elapsed
    scale = np.maximum(last.size, .075)
    scores = []
    for d in current:
        if d.label != anchor.label:
            continue
        distance = np.linalg.norm((d.center - predicted)/scale)
        change = np.max(np.abs(np.log(d.size/last.size)))
        if distance > 1.15 or change > .65:
            continue
        recent, initial = d.difference(last), d.difference(anchor)
        if recent > 35 or initial > 48 or (missed and max(recent, initial) > 32):
            continue
        cost = .35*distance + .25*change + .01*recent + .007*initial
        if cost < .69:
            scores.append((cost, d))
    scores.sort(key=lambda pair: pair[0])
    if not scores or (len(scores) > 1 and scores[1][0]-scores[0][0] < .1):
        return None
    best = scores[0][1]
    # A small bystander inside the target box is still protected, but cannot
    # hide most of the target. Measure coverage of the target itself.
    for d in current:
        if d is not best and d.label == best.label:
            if overlap(d.box, best.box) > .55*area(best.box):
                return None
    # A merged or lone detection may belong to a neighbour from the preceding
    # reliable sample. Require a clear advantage over that possible identity.
    for d in previous:
        if d is last or d.label != best.label or np.max(np.abs(np.log(d.size/best.size))) > .65:
            continue
        near = np.linalg.norm((d.center - best.center)/scale) < .85
        # After a merge, either subject could have emerged on either side.
        crossed = missed and np.linalg.norm((d.center-last.center)/scale) < 1.6 and d.difference(last) < 12
        if (near or crossed) and best.difference(d) < best.difference(last) + 5:
            return None
    return best


def protected(detections, target):
    def significant(d):
        if d is target or area(d.box) < .001:
            return False
        if target is None or d.label in (0, target.label):
            return True
        if d.confidence < .35:
            return False
        # Only small worn accessories (COCO backpack/tie) belong to the person.
        return not (target.label == 0 and d.label in (24, 27) and area(d.box) < .2*area(target.box)
                    and overlap(d.box, target.box) > .85*area(d.box))

    def priority(d):
        intersects = target is not None and overlap(d.box, target.box) > 0
        return intersects, d.confidence*area(d.box)

    others = sorted(filter(significant, distinct(detections, target)), key=priority, reverse=True)
    return [d.box for d in others[:12]]


def embedded_candidates(rows, target, others):
    # Weak, small detections nested in a different object may be parts of it.
    # Keep them protected during composition regardless of attribution.
    if target is None:
        return []
    return [i for i, box in enumerate(others) if area(box) <= .15*area(target.box)
            and overlap(box, target.box) >= .65*area(box)
            and all(d.label != target.label and d.confidence < .6 for d in rows if d.box == box)]


def _append_sample(frame, previous, histogram, frames, cuts, detect):
    small = cv.resize(frame, (128, 88), interpolation=cv.INTER_AREA)
    colours = cv.calcHist([small], [0, 1, 2], None, [8]*3, [0, 256]*3)
    if previous is not None:
        delta = cv.absdiff(small, previous).mean()
        shift = cv.compareHist(histogram, colours, cv.HISTCMP_BHATTACHARYYA)
        if (delta > 25 and shift > .35) or delta > 72:
            cuts.add(len(frames))
    frames.append([Detection(frame, *row) for row in detect(frame)])
    return small, colours


def sample(capture, indices, detect, _out_info=None):
    frames, cuts = [], set()
    previous = histogram = None
    max_index = max(indices)
    penultimate = None
    for i in range(max_index + 1):
        if not capture.grab():
            # OpenCV CAP_PROP_FRAME_COUNT can overestimate by 1 frame on MP4 containers.
            if i == max_index and max_index >= 1:
                if (max_index - 1) not in indices:
                    if penultimate is None:
                        raise ValueError("bad frame")
                    previous, histogram = _append_sample(penultimate, previous, histogram, frames, cuts, detect)
                if _out_info is not None:
                    _out_info["dropped_last"] = max_index
                return frames, cuts
            raise ValueError("short clip")
        if i not in indices:
            if i == max_index - 1 and max_index >= 1:
                ok, frame = capture.retrieve()
                penultimate = frame if ok else None
            continue
        ok, frame = capture.retrieve()
        if not ok:
            raise ValueError("bad frame")
        previous, histogram = _append_sample(frame, previous, histogram, frames, cuts, detect)
    return frames, cuts


def track(request, detect=None):
    if not isinstance(request, dict) or request.get("target") not in ("person", "object"):
        return {"error": "invalid"}
    extra = request.get("additional", [])
    if not isinstance(extra, list) or len(extra) >= 12:
        return {"error": "invalid"}
    automatic = request.get("automatic") is True
    if automatic and (request["target"] != "person" or extra or "atSec" in request):
        return {"error": "invalid"}
    raw_max_sec = request.get("maxDurationSec", 15)
    if type(raw_max_sec) not in (int, float) or not math.isfinite(raw_max_sec) or not 15 <= raw_max_sec <= 60:
        return {"error": "invalid"}
    max_sec = float(raw_max_sec)
    # Match instance-track.ts (481 probes at 8 fps for 60s, plus optional mid-interval marks).
    max_points = 481 if max_sec > 15 else 160
    marks = []
    for row in ([] if automatic else [request, *extra]):
        if not isinstance(row, dict):
            return {"error": "invalid"}
        at, u, v, a, b = mark = [row.get(k) for k in ("atSec", "x", "y", "w", "h")]
        if (any(type(n) not in (int, float) or not math.isfinite(n) for n in mark)
                or not 0 <= at <= max_sec
                or any(not 0 <= n <= 1 for n in (u, v, a, b))
                or min(a, b) < .03 or u+a > 1.000001 or v+b > 1.000001):
            return {"error": "invalid"}
        marks.append(mark)
    try:
        source_clip = resolve_source_clip(request)
    except ValueError:
        return {"error": "invalid"}
    cwd = Path.cwd().resolve()
    path = cwd / source_clip
    if path.is_symlink() or not path.resolve().is_relative_to(cwd) or path.resolve() != path or not path.is_file():
        return {"error": "unavailable"}
    local = detect is None
    # -I excludes the script directory. Only import our bundled modules.
    sys.dont_write_bytecode = True
    directory = str(Path(__file__).resolve().parent)
    if not sys.path or sys.path[0] != directory:
        sys.path.insert(0, directory)
    from subject_marks import associate, boundaries, propagate
    if local:
        from edit_regions import Detector
        from subject_gap import confirm
        from subject_link import reconnect, recover
        from subject_masks import Segmenter
        from subject_time import observe, refine
        try:
            detect = Detector()
        except FileNotFoundError:
            return {"error": "unavailable"}
    capture = cv.VideoCapture(str(path))
    try:
        width, height = capture.get(cv.CAP_PROP_FRAME_WIDTH), capture.get(cv.CAP_PROP_FRAME_HEIGHT)
        fps = capture.get(cv.CAP_PROP_FPS)
        raw_count = capture.get(cv.CAP_PROP_FRAME_COUNT)
        if (not math.isfinite(fps) or not math.isfinite(raw_count) or not math.isfinite(width)
                or not math.isfinite(height) or width <= 0 or height <= 0
                or not 1 <= fps <= 1000 or raw_count < 1):
            return {"error": "unavailable"}
        count = round(raw_count)
        if count > max_sec*fps + .5 or any(m[0]*fps > count for m in marks):
            return {"error": "invalid"}
        # The source-edit trim is CFR. Include the exact frame displayed at
        # the selection time and the last frame even between regular probes.
        selected = {min(int(m[0]*fps+1e-6), count-1): m for m in marks}
        if len(selected) != len(marks):
            return {"error": "duplicate"}
        indices = {round(k*fps/8) for k in range(math.ceil(count*8/fps))}
        indices = {i for i in indices if i < count} | set(selected) | {count-1}
        applied_measured = set()
        if automatic or extra:
            measured = boundaries(count, fps)
            # Sample both sides, so interpolation never crosses a cut.
            for boundary in sorted(measured):
                missing = {boundary-1, boundary} - indices
                if len(indices) + len(missing) > max_points:
                    continue
                indices.update(missing)
                applied_measured.add(boundary)
        sample_info = {}
        frames, cuts = sample(capture, indices, detect, sample_info)
        if "dropped_last" in sample_info:
            dropped = sample_info["dropped_last"]
            last_valid = dropped - 1
            indices.discard(dropped)
            applied_measured.discard(dropped)
            if dropped in selected:
                if last_valid in selected:
                    return {"error": "duplicate"}
                selected[last_valid] = selected.pop(dropped)
            indices.add(last_valid)
            count = dropped
    finally:
        capture.release()
    order = sorted(indices)
    times = [i/fps for i in order]
    seeds = {}
    box_prompted = False
    segmenter = None
    lost_seed = None
    ambiguous_seed = None
    for frame, (at, u, v, a, b) in sorted(selected.items()):
        index = order.index(frame)
        subject = select(frames[index], request["target"] == "person", (u, v, a, b))
        if isinstance(subject, str):
            if subject == "ambiguous":
                ambiguous_seed = (subject, at)
                break
            if lost_seed is None:
                lost_seed = (subject, at)
            continue
        seeds[index] = subject
    if ambiguous_seed is not None:
        subject, at = ambiguous_seed
        return {"error": subject, **({"atSec": at} if extra else {})}
    if lost_seed is not None:
        if local and request["target"] == "object" and not seeds:
            from box_track import track_boxes
            if extra:
                cuts.update(bisect_left(order, boundary) for boundary in applied_measured)
            segmenter = Segmenter()
            chosen, box_seeds = track_boxes(path, order, times, cuts, selected, segmenter, Detection)
            if chosen == "conflict":
                return {"error": "conflict"}
            if chosen is None or not box_seeds or sum(d is not None for d in chosen) < 3:
                return {"error": "lost", **({"atSec": lost_seed[1]} if extra else {})}
            seeds = box_seeds
            linked = {}
            recovered = set()
            box_prompted = True
        else:
            subject, at = lost_seed
            return {"error": subject, **({"atSec": at} if extra else {})}
    if not box_prompted and (automatic or extra):
        pixel_cuts = bool(cuts)
        cuts.update(bisect_left(order, boundary) for boundary in applied_measured)
        try:
            if automatic:
                from portrait_selection import continuous, primary
                auto_cuts = 32 if max_sec > 15 else 12
                auto_pool = 1536 if max_sec > 15 else 384
                selection = primary(frames, cuts, times, match, max_cuts=auto_cuts, max_pool=auto_pool)
                if not selection and not pixel_cuts:
                    selection = continuous(frames, cuts, order, count, fps, match, max_cuts=auto_cuts, max_pool=auto_pool)
                if not selection:
                    return {"error": "ambiguous"}
                seeds, merged = selection
            else:
                merged = associate(frames, cuts, seeds, times, match)
        except _clip_load_errors():
            return {"error": "identity_unavailable"}
        if merged is None:
            return {"error": "conflict"}
        chosen, linked, recovered = merged
    start = next(iter(seeds))
    anchor = seeds[start]
    if not box_prompted and not (extra or automatic):
        chosen = propagate(frames, cuts, start, anchor, times, match)
        if sum(d is not None for d in chosen) < 3:
            return {"error": "lost"}
        if local:
            linked = reconnect(frames, cuts, start, anchor, chosen, times, match)
            recovered = recover(frames, cuts, chosen, times)
    result = {"label": anchor.label, "fps": fps, "points": [
        dict(t=round(t, 6), box=d.box if d else None, others=protected(rows, d))
        for t, d, rows in zip(times, chosen, frames)
    ]}
    if local:
        if segmenter is None:
            segmenter = Segmenter()
        result["segmentation"] = segmenter.kind
        capture = cv.VideoCapture(str(path))
        try:
            by_index = dict(zip(order, enumerate(result["points"])))
            observations = [None]*len(order)
            for i in range(count):
                if not capture.grab():
                    return {"error": "unavailable"}
                if i not in by_index:
                    continue
                j, p = by_index[i]
                if j in cuts:
                    p["cut"] = True
                if not p["box"]:
                    continue
                ok, frame = capture.retrieve()
                if not ok:
                    return {"error": "unavailable"}
                embedded = embedded_candidates(frames[j], chosen[j], p["others"])
                if embedded:
                    p["embedded"] = embedded
                if segmenter.kind == "sam2":
                    observations[j] = observe(segmenter, frame, p, frames[j], detect)
                else:
                    planes = segmenter.extract(frame, p["box"], p["others"])
                    if planes is None:
                        p["box"] = None
                        p.pop("embedded", None)
                    else:
                        p.update(planes)
            if segmenter.kind == "sam2":
                refine(result["points"], observations)
                if anchor.label >= 0:
                    confirm(capture, result["points"], order, frames, chosen, recovered, segmenter, protected)
        finally:
            capture.release()
        relink = linked.get(0)
        for j, p in enumerate(result["points"]):
            if p["box"] and j in recovered:
                p["recovered"] = True
            if j in cuts:
                relink = linked.get(j)
            if p["box"] and relink is not None:
                p["reidentified"], relink = relink, None
    if automatic:
        for left, right in zip(sorted({0, *cuts}), sorted({*cuts, len(times)})):
            if sum(bool(p["box"]) for p in result["points"][left:right]) < .85*(right-left):
                return {"error": "lost"}
    if local and (automatic or request.get("portraitEdit")):
        from portrait_matte import usable_heads
        if not usable_heads(result["points"], width, height, fps):
            return {"error": "no_head"}
    if automatic or extra:
        for index in seeds:
            p = result["points"][index]
            if not p["box"]:
                return {"error": "lost", "atSec": p["t"]}
            p["automatic" if automatic else "manual"] = True
    return result


if __name__ == "__main__":
    cv.setNumThreads(3)
    try:
        request = json.loads(sys.argv[1])
    except (IndexError, ValueError):
        result = {"error": "invalid"}
    else:
        try:
            result = track(request)
        except ImportError:
            result = {"error": "unavailable"}
        except (*_clip_load_errors(), cv.error) as exc:
            message = str(exc).strip()
            detail = f"{type(exc).__name__}: {message}" if message else type(exc).__name__
            detail = detail[:400]
            print(detail, file=sys.stderr)
            result = {"error": "failed", "detail": detail}
    print(json.dumps(result, separators=(",", ":"), allow_nan=False))
