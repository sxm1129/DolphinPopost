"""Optional local COCO detection and time-aligned evidence for selective edits."""
from pathlib import Path

import cv2 as cv
import numpy as np


MODEL = Path.home() / ".cache/popost/object_detection_yolox_2022nov.onnx"


class Detector:
    def __init__(self):
        raw = MODEL.read_bytes()
        if not raw:
            raise OSError("empty onnx model")
        self.net = cv.dnn.readNetFromONNX(np.frombuffer(raw, dtype=np.uint8))
        grids = [np.indices((640//s, 640//s))[::-1].reshape(2, -1).T for s in (8, 16, 32)]
        self.grid = np.vstack(grids)
        self.strides = np.vstack([np.full((len(g), 1), s) for g, s in zip(grids, (8, 16, 32))])

    def __call__(self, frame):
        h, w = frame.shape[:2]
        scale = 640 / max(h, w)
        canvas = np.full((640, 640, 3), 114, np.uint8)
        resized = cv.resize(frame, (max(1, round(w*scale)), max(1, round(h*scale))))
        canvas[:resized.shape[0], :resized.shape[1]] = resized
        self.net.setInput(cv.dnn.blobFromImage(canvas, swapRB=True))
        predictions = self.net.forward()[0]
        confidence = predictions[:, 4] * predictions[:, 5:].max(1)
        idx = np.where(confidence >= .25)[0]
        scores, rows = confidence[idx], predictions[idx]
        labels = rows[:, 5:].argmax(1)
        wh = np.exp(rows[:, 2:4]) * self.strides[idx]
        xy = (self.grid[idx] + rows[:, :2]) * self.strides[idx] - wh/2
        rects = np.hstack((xy, wh)) / scale
        found = []
        for label in np.unique(labels):
            group = np.where(labels == label)[0]
            keep = cv.dnn.NMSBoxes(rects[group].tolist(), scores[group].tolist(), .24, .5)
            for i in keep:
                j = group[i]
                x, y, a, b = np.rint(rects[j]).astype(int)
                box = (max(0, x), max(0, y), min(w, x+a), min(h, y+b))
                if min(box[2]-box[0], box[3]-box[1]) >= 8:
                    found.append((int(label), float(scores[j]), box))
        return found


def pair(detections, category):
    """Prefer interacting pairs. Avoid matching a small bystander or a parked vehicle."""
    choices = []
    for label, p, person in detections:
        if label:
            continue
        x, y, r, b = person
        for kind, q, item in detections:
            if not kind or (category == "vehicle" and kind > 8) or (category == "item" and kind <= 8):
                continue
            u, v, a, d = item
            overlap = max(0, min(a, r)-max(u, x)) * max(0, min(b, d)-max(v, y))
            if overlap >= .15 * min((r-x)*(b-y), (a-u)*(d-v)):
                choices.append((overlap * (p*q)**.5, person, item, kind))
    choices.sort(reverse=True)
    if not choices or (len(choices) > 1 and choices[1][0] >= choices[0][0] * .8):
        return None
    return choices[0][1:]


def visible_item(match):
    (x, y, r, b), (u, v, a, d), _ = match
    hidden = max(0, min(r, a)-max(x, u)) * max(0, min(b, d)-max(y, v))
    return hidden <= .85 * (a-u)*(d-v)


def overlap_mask(match):
    (x, y, r, b), (u, v, a, d), _ = match
    mask = np.zeros((d-v, a-u), dtype=np.uint8)
    mask[max(0, y-v):b-v, max(0, x-u):r-u] = 1
    return mask


def crops(frame, match, mask=None):
    (x, y, r, b), (u, v, a, d), _ = match
    # Upper body avoids most of the held/ridden object. Exclude the human
    # overlap from the object view and keep a second crop for its outline.
    item = frame[v:d, u:a].copy()
    item[(overlap_mask(match) if mask is None else mask) != 0] = (104, 117, 123)
    return frame[y:y+round((b-y)*.6), x:r], item, frame[v:d, u:a]


def paired_crops(a, source, b, result):
    """Compare the same visible parts in normalized object coordinates."""
    first, second = overlap_mask(source), overlap_mask(result)
    views = []
    for frame, match, own, other in ((a, source, first, second), (b, result, second, first)):
        h, w = own.shape
        mask = own | cv.resize(other, (w, h), interpolation=cv.INTER_NEAREST)
        if mask.mean() > .85:
            return None
        views.append(crops(frame, match, mask))
    return views


def palette(frame):
    h, s, v = cv.split(cv.cvtColor(frame, cv.COLOR_BGR2HSV))
    vivid = (s >= 90) & (v >= 70)
    return np.bincount(((h[vivid].astype(int)+7)//15) % 12, minlength=12) / vivid.size


def number(value):
    return round(float(value), 4)


def clock(reference, output):
    """Estimate timing from the two sides on the original clock, independent of subject edits."""
    def edges(frames):
        gray = [cv.resize(cv.cvtColor(f, cv.COLOR_BGR2GRAY), (64, 36), interpolation=cv.INTER_AREA)
                for _, f in frames]
        return np.concatenate((np.array(gray)[:, :, :14], np.array(gray)[:, :, -14:]), axis=2).astype(np.float32)

    if min(len(reference), len(output)) < 6:
        return None
    left, right = edges(reference), edges(output)
    if min(np.mean(side.std(axis=0)) for side in (left, right)) < 5:
        return None
    times = np.array([t for t, _ in reference])
    offsets, errors = [], []
    interrupted, since, sign = False, None, 0
    uncertain_since = None
    for (t, _), f in zip(output, right):
        costs = np.abs(left - f).mean(axis=(1, 2))
        best = int(costs.argmin())
        # Periodic content can produce equally good matches far apart.
        tied = (np.abs(times-times[best]) > .2) & (costs <= costs[best]+1)
        if costs[best] >= .8 * np.median(costs) or tied.any():
            since = None
            # A long blind interval can hide a freeze even if most frames match.
            if uncertain_since is None:
                uncertain_since = t
            if t-uncertain_since >= .5:
                return None
            continue
        uncertain_since = None
        delta = t-times[best]
        offsets.append(delta)
        errors.append(costs[best])
        if abs(delta) <= .25 + 1e-6:
            since = None
        else:
            if since is None or sign != np.sign(delta):
                since, sign = t, np.sign(delta)
            interrupted |= t-since >= .33
    if len(offsets) < .5 * len(right):
        return None
    lag = np.median(offsets)
    return dict(lag=number(lag), jitter=number(np.median(np.abs(offsets-lag))), interrupted=bool(interrupted),
                backgroundError=number(np.median(errors)/255))


def reverted(pre, post, keep):
    # Two successive trajectory samples look like the unedited source.
    unchanged = (keep >= .98) & (post <= pre + .01)
    return bool(np.any(unchanged[1:] & unchanged[:-1]))


def centers(frame, match):
    h, w = frame.shape[:2]
    return np.array([[(x+r)/(2*w), (y+b)/(2*h)] for x, y, r, b in match[:2]])


def direction(points):
    total = points[-1]-points[0]
    if np.linalg.norm(total) < .6 * np.linalg.norm(np.diff(points, axis=0), axis=1).sum():
        return "unknown"
    axis = int(np.abs(total).argmax())
    if abs(total[axis]) >= .08 and abs(total[axis]) > 1.5*abs(total[1-axis]):
        return (("left", "right"), ("up", "down"))[axis][int(total[axis] > 0)]
    return "unknown"


def single_target(objects, role, category):
    candidates = [(p*(r-x)*(b-y), (x, y, r, b), label)
                  for label, p, (x, y, r, b) in objects
                  if (label == 0 if role == "person" else label != 0 and
                      (category == "any" or (label <= 8) == (category == "vehicle")))]
    candidates.sort(reverse=True)
    if not candidates or (len(candidates) > 1 and candidates[1][0] > candidates[0][0]*.6):
        return None
    return candidates[0][1:]


class Regions:
    def __init__(self, image, encode):
        self.detect = Detector()
        self.encode = encode
        self.image = image
        self.objects = self.detect(image)
        self.targets = {}

    def inspect(self, edit, original, rendered, ref_pan, other_pan, times, other_times, phases):
        category, role = edit["category"], edit["target"]
        if role not in ("person", "object"):
            return None
        key = (category, role)
        if key not in self.targets:
            match = pair(self.objects, category)
            if match:
                if not visible_item(match):
                    return "occluded"
                views = crops(self.image, match)
                kind = match[2]
            else:
                sole = single_target(self.objects, role, category)
                if not sole:
                    return None
                (x, y, r, b), kind = sole
                crop = self.image[y:y+round((b-y)*.6) if role == "person" else b, x:r]
                views = [crop]*3
            self.targets[key] = self.encode(views), palette(views[0]), kind, bool(match)
        target, colours, kind, both = self.targets[key]
        samples, tracks, shifts = [], [], []
        starts = [t for t, _ in original]
        ends = [t for t, _ in rendered]
        probes = [(starts.index(t), ends.index(u)) for t, u in zip(times, other_times)]
        used_a, used_b = set(), set()
        for i, (j, k) in enumerate(probes):
            if j in used_a or k in used_b:
                continue
            # A single missed detection gets one nearby, distinct retry within the same phase.
            step = 1 if i < phases//2 else -1
            for offset in (0, step):
                x, y = j+offset, k+offset
                if offset and (i >= phases or min(len(original), len(rendered)) < 2*phases or
                               x < 0 or y < 0 or x >= len(original) or y >= len(rendered) or
                               x in used_a or y in used_b or any(x == p or y == q for p, q in probes)):
                    break
                a, b = original[x][1], rendered[y][1]
                source, result = [pair(self.detect(f), category) for f in (a, b)]
                if not source or not result:
                    continue
                views = paired_crops(a, source, b, result)
                if not views:
                    return "occluded"
                if result[2] != (kind if role == "object" else source[2]):
                    return None
                used_a.add(x)
                used_b.add(y)
                samples.append(views)
                # An extra appearance probe can be earlier than the last phase.
                if i < phases:
                    tracks.append([centers(a, source), centers(b, result)])
                    shifts.append([ref_pan[x], other_pan[y]])
                break
        if len(tracks) < 3:
            return None
        # Occlusion or a missed detection leaves a sparse appearance sample.
        # Probe each gap once without changing the five-point trajectory.
        if len(tracks) < phases:
            for (a0, b0), (a1, b1) in zip(probes, probes[1:phases]):
                x, y = (a0+a1)//2, (b0+b1)//2
                if x in used_a or y in used_b:
                    continue
                a, b = original[x][1], rendered[y][1]
                source, result = [pair(self.detect(f), category) for f in (a, b)]
                if source and result:
                    views = paired_crops(a, source, b, result)
                    if not views:
                        return "occluded"
                    if result[2] != (kind if role == "object" else source[2]):
                        return None
                    samples.append(views)
                    used_a.add(x)
                    used_b.add(y)
        inputs = [view for sample in samples for views in sample for view in views]
        features = np.concatenate([self.encode(inputs[k:k+10]) for k in range(0, len(inputs), 10)])
        before, after = features.reshape(len(samples), 2, 3, -1).transpose(1, 0, 2, 3)
        scores = [np.clip((x*y).sum(2), 0, 1) for x, y in ((before, target), (after, target), (before, after))]
        def measure(index):
            pre, post, keep = (s[:, index] for s in scores)
            n = len(tracks)
            if not both and (index == 0) != (role == "person"):
                # No target for the protected side. Compare it only to the source.
                return dict(retention=number(np.median(keep)), floor=number(keep.min()))
            return dict(before=number(np.median(pre)), after=number(np.median(post)),
                        retention=number(np.median(keep)), floor=number(keep.min()),
                        reverted=reverted(pre[:n], post[:n], keep[:n]),
                        improved=number(np.mean(post > pre + .01)))

        old, new = np.median([[palette(a[0]), palette(b[0])] for a, b in samples], axis=0)
        left, right = np.array(tracks).transpose(1, 0, 2, 3)
        pan_a, pan_b = np.array(shifts).transpose(1, 0, 2)
        primary = 0 if role == "person" else 1
        distance = np.linalg.norm(left-right, axis=2)
        return dict(person=measure(0), masked=measure(1), object=measure(2), samples=len(tracks), appearanceSamples=len(samples),
                    paletteGain=number(np.minimum(np.maximum(colours-old, 0), np.maximum(new-old, 0)).sum()) if both else 0,
                    displacement=number(np.max(np.median(distance, axis=0))),
                    direction=direction(left[:, primary]-pan_a), otherDirection=direction(right[:, primary]-pan_b),
                    clock=clock(original, rendered))
