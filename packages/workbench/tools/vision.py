"""Offline workbench adapter: one model load per video, no frame files or remote code."""
import json
import os
from pathlib import Path
import sys

import cv2
import numpy as np
import torch
from PIL import Image, ImageOps
from transformers import CLIPModel, CLIPProcessor


# Restricted vocabulary. Only stable labels, never OCR or generated text, go into prompts.
SUBJECTS = {
    "a person": "人物", "a group of people": "多人", "a pair of hands": "双手",
    "a domestic cat": "猫", "a dog": "狗", "a wild animal": "动物",
    "food or a drink": "食物饮品", "a product package": "商品包装",
    "a vehicle": "车辆", "flowers or plants": "花草", "a building": "建筑",
    "a landscape": "风景", "a screen interface": "屏幕界面", "graphics or text": "图形文字",
}
ACTIONS = {
    "a person talking to the camera": "面对镜头讲解", "a person holding up a product": "手持商品展示",
    "hands unboxing a package": "拆开包装", "hands preparing food": "制作食物",
    "someone pouring liquid into a cup": "向杯中倾倒液体", "someone drinking": "饮用",
    "someone eating": "进食", "someone dancing": "舞蹈", "someone running": "跑步",
    "someone walking": "行走", "someone applying makeup": "上妆", "a person writing": "书写",
    "a close-up product demonstration": "产品特写展示", "a car driving on a road": "车辆行驶",
    "a static scene or something else": None,
}
PHASES = (.08, .29, .5, .71, .92)
DEFAULT_SOURCE_CLIP = "inputs/ref-clip.mp4"
ALLOWED_SOURCE_CLIPS = frozenset({DEFAULT_SOURCE_CLIP, "inputs/ref-clip-clean.mp4"})


def resolve_source_clip(request):
    if "sourceClip" not in request:
        return DEFAULT_SOURCE_CLIP
    value = request["sourceClip"]
    if type(value) is not str or value not in ALLOWED_SOURCE_CLIPS:
        raise ValueError("invalid sourceClip")
    return value


def local_model():
    explicit = os.environ.get("POPOST_VISION_MODEL")
    if explicit:
        folder = Path(explicit).expanduser().resolve(strict=True)
    else:
        from huggingface_hub import try_to_load_from_cache
        file = try_to_load_from_cache("sentence-transformers/clip-ViT-B-32", "0_CLIPModel/config.json")
        if not isinstance(file, str):
            raise FileNotFoundError("no cached CLIP model")
        folder = Path(file).parent
    if not (folder / "model.safetensors").is_file():
        raise FileNotFoundError("expected local CLIP safetensors")
    return (CLIPModel.from_pretrained(folder, local_files_only=True, use_safetensors=True).eval(),
            CLIPProcessor.from_pretrained(folder, local_files_only=True))


def video_windows(file, windows, key, track=None, probes=None, clock=None, portrait=None):
    capture = cv2.VideoCapture(file)
    if not capture.isOpened():
        raise ValueError("cannot decode video")
    # Use the decoded timeline, not an assumed shared FPS or an output frame index.
    try:
        rate = capture.get(cv2.CAP_PROP_FPS)
        if not 0 < rate <= 1000:
            raise ValueError("bad frame rate")

        def boundary(seconds):
            # CLI compare rounds cuts to hundredths. Undo only that rounding,
            # independently for each stream, before applying [start, end).
            nearest = round(seconds * rate) / rate
            return nearest if abs(nearest - seconds) <= .005001 else seconds

        for window in windows:
            if probes is not None:
                probes.clear()
            span = window[key]
            # User-entered layer windows and analysis times are already exact.
            start = span["from"] if window.get("exactStart", "other" not in window) else boundary(span["from"])
            end = span["to"] if window.get("exactEnd", "other" not in window) else boundary(span["to"])
            if not 0 <= start < end <= 125:
                yield None
                continue
            if not capture.set(cv2.CAP_PROP_POS_MSEC, max(0, start - 1/rate) * 1000):
                raise ValueError("cannot seek")
            frames = []
            step = max(1 / 12, (end - start) / 90)
            # Decode the exact CFR tracking frames as well as the regular
            # motion samples. Extra probes must not change trajectory timing.
            requested = {}
            if track and window.get("edit") and probes is not None:
                # Consume paired generators in lockstep. Both streams and
                # inspect_track must use the decoder's half-open cut bounds.
                if clock is not None:
                    clock[key] = {"from": start, "to": end}
                ref = (clock or {}).get("reference", window["reference"])
                for p in track["points"]:
                    if ref["from"] - 1e-6 <= p["t"] < ref["to"] - 1e-6:
                        phase = (p["t"] - ref["from"]) / (ref["to"] - ref["from"])
                        requested[round(rate * (start + phase * (end - start)))] = p
            while capture.grab():
                t = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000
                if t >= end - 1e-6:
                    break
                regular = not frames or t >= frames[-1][0] + step - 1e-5
                probe = round(t * rate) in requested
                if t < start - 1e-6 or not (regular or probe):
                    continue
                ok, frame = capture.retrieve()
                if not ok:
                    raise ValueError("bad frame")
                h, w = frame.shape[:2]
                sample = (t, cv2.resize(frame, (max(1, round(320*w/max(w, h))), max(1, round(320*h/max(w, h)))),
                                        interpolation=cv2.INTER_AREA))
                if regular:
                    frames.append(sample)
                if probe:
                    probes.append(sample)
                    if portrait is not None and window.get("portrait"):
                        portrait.sample(key, t, frame, requested[round(t*rate)])
            if not frames or end - frames[-1][0] > max(1/rate + step, 2 * step) + .005001:
                yield None
                continue
            samples = [min(frames, key=lambda pair: abs(pair[0] - start - p * (end-start))) for p in PHASES]
            pan = np.zeros((len(frames), 2))
            direction = motion([f for _, f in frames], pan)
            yield [f for _, f in samples], direction, [t for t, _ in samples], frames, pan.cumsum(axis=0)
    finally:
        capture.release()


def trajectory(ref, other):
    """Compare changes over time without letting a shared static background dominate."""
    n = min(len(ref), len(other))
    if n < 6:
        return None, None

    def trace(frames):
        times = [t for t, _ in frames]
        targets = np.linspace(times[0], times[-1], n)
        indices = np.abs(np.subtract.outer(targets, times)).argmin(axis=1)
        small = np.array([cv2.resize(frames[i][1], (48, 28), interpolation=cv2.INTER_AREA)
                          for i in indices], dtype=np.float32)
        return small, indices

    a, left = trace(ref)
    b, right = trace(other)
    # Check the most conspicuous local disagreement even between CLIP probes.
    # Allow small editing offsets so fast movement alone won't choose the probe.
    lag = min(2, n // 7)
    errors = np.array([np.abs(a[max(0, i-lag):i+lag+1] - frame).mean(axis=(1, 2, 3)).min()
                       for i, frame in enumerate(b)])
    pos = int(errors.argmax())
    extra = (ref[left[pos]], other[right[pos]]) if errors[pos] > max(18, np.median(errors) + 8) else None

    def changes(rgb):
        gray = rgb.mean(axis=3)
        centered = gray - gray.mean(axis=(1, 2), keepdims=True)
        return centered - centered.mean(axis=0)

    x, y = changes(a), changes(b)
    if x.std() >= 5 and y.std() < .75:
        return "frozen", extra
    if min(x.std(), y.std()) < 3:
        return None, extra

    def agreement(first, second):
        scores = []
        for shift in range(-lag, lag + 1):
            u = first[max(0, shift):n + min(0, shift)]
            v = second[max(0, -shift):n - max(0, shift)]
            scores.append((u*v).mean() / max(.01, np.sqrt((u*u).mean() * (v*v).mean())))
        return max(scores)

    # Also test a mild centre crop, common after reframing a shot.
    cropped = np.array([cv2.resize(frame[1:-1, 2:-2], (48, 28)) for frame in x])
    forward = max(agreement(x, y), agreement(cropped, y))
    backward = max(agreement(x, y[::-1]), agreement(cropped, y[::-1]))
    # A flip preserves the order of motion. Require a clear advantage over
    # both unflipped timelines so symmetric action stays ambiguous.
    mirrored = max(agreement(x, y[:, :, ::-1]), agreement(cropped, y[:, :, ::-1]))
    if mirrored >= .8 and mirrored - max(forward, backward) >= .25:
        return "mirrored", extra
    if backward >= .6 and backward - forward >= .25:
        return "reversed", extra
    if forward >= .65 and forward - backward >= .25:
        return "aligned", extra
    return None, extra


def motion(frames, pan=None):
    """Signed local optical flow after subtracting coherent background translation."""
    if len(frames) < 3:
        return "unknown"
    gray = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames]
    h, w = gray[0].shape
    vectors, change, central = [], [], []
    for i, (a, b) in enumerate(zip(gray, gray[1:]), 1):
        change.append(np.mean(cv2.absdiff(a, b) > 14))
        points = cv2.goodFeaturesToTrack(a, 180, .01, 5)
        if points is None:
            continue
        moved, good, _ = cv2.calcOpticalFlowPyrLK(a, b, points, None)
        back, valid, _ = cv2.calcOpticalFlowPyrLK(b, a, moved, None)
        keep = (good & valid).ravel().astype(bool) & (np.linalg.norm(back - points, axis=2).ravel() < 1.5)
        origin = points[keep, 0] / [w, h]
        screen = (moved[keep, 0] - points[keep, 0]) / [w, h]
        delta = screen.copy()
        border = np.max(abs(origin - .5), axis=1) > .38
        if border.sum() >= 6 and np.ptp(origin[border], axis=0).min() > .55:
            shift = np.median(delta[border], axis=0)
            delta -= shift
            if pan is not None:
                pan[i] = shift
        active = delta[np.linalg.norm(delta, axis=1) > .003]
        if len(active) >= 2:
            vectors.append(np.median(active, axis=0))
        # Recover a subject moving against a moving background only when
        # both relative movement and on-screen displacement agree.
        core = (np.max(abs(origin - .5), axis=1) < .35) & (np.linalg.norm(delta, axis=1) > .006)
        if core.sum() >= 3:
            central.append([np.median(field[core], axis=0) for field in (screen, delta)])
    if len(vectors) >= 2:
        total = np.sum(vectors, axis=0)
        distance = np.linalg.norm(total)
        travel = np.linalg.norm(vectors, axis=1).sum()
        if distance >= .045 and distance >= .7 * travel:
            x, y = total
            if abs(x) > abs(y) * 1.25:
                return "right" if x > 0 else "left"
            if abs(y) > abs(x) * 1.25:
                return "down" if y > 0 else "up"
    if len(central) >= max(4, len(change) * .6):
        total = np.sum(central, axis=0)
        axis = int(np.abs(total[0]).argmax())
        displacement = total[:, axis]
        travel = np.linalg.norm(central, axis=2).sum(axis=0)
        if (displacement.prod() > 0 and np.all(abs(displacement) > .1)
                and np.all(abs(displacement) > .65 * travel)
                and np.all(abs(displacement) > 1.5 * abs(total[:, 1-axis]))):
            return (("left", "right"), ("up", "down"))[axis][int(displacement[0] > 0)]
    return "still" if max(change) < .005 else "unknown"


def foreground(frame):
    # Prefer a distinct foreground on a plain backdrop. Fall back to a central
    # crop on textured scenes. This assesses appearance, not personal identity.
    h, w = frame.shape[:2]
    border = np.concatenate((frame[0], frame[-1], frame[:, 0], frame[:, -1]))
    bg = np.median(border, axis=0)
    if np.mean(np.max(abs(border - bg), axis=1) < 25) > .8:
        mask = np.max(abs(frame - bg), axis=2) > 35
        x, y, width, height = cv2.boundingRect(mask.astype(np.uint8))
        if mask.mean() > .004 and width * height < w * h * .8:
            pad = int(.08 * max(width, height))
            return frame[max(0, y-pad):y+height+pad, max(0, x-pad):x+width+pad]
    return frame[h//8:h-h//8, w//6:w-w//6]


def embed(features):
    matrix = getattr(features, "pooler_output", features)
    return torch.nn.functional.normalize(matrix, dim=-1).cpu().numpy()


def target_mean(scores):
    # Keep a trajectory outlier in the hard floor, not in the paired mean.
    # Float32 accumulation can round the mean below even a constant minimum.
    return round(float(scores[:len(PHASES)].mean(dtype=np.float64)), 4)


def classify(vectors, labels, text):
    scores = vectors @ text.T
    first, second = np.argsort(scores.mean(axis=0))[-2:][::-1]
    if scores[:, first].mean() < .23 or (scores[:, first] - scores[:, second]).mean() < .018:
        return None
    if (scores.argmax(axis=1) == first).sum() <= len(vectors) // 2:
        return None
    return list(labels.values())[first]


def visual_floors(subject, semantic):
    return dict(subject=float(subject.min()), semantic=float(semantic.min()),
                pairedFloor=float(np.maximum(subject, semantic).min()))


def review_sample(row, subject, semantic):
    # Portrait identity has its own tracked conflict times. The scene
    # warning must point to its semantic minimum, not the least similar
    # full-body crop compared with the headshot.
    if "portrait" in row.get("instance", {}):
        return int(semantic.argmin())
    return int(np.minimum(semantic, subject).argmin())


@torch.inference_mode()
def inspect(request):
    source_clip = resolve_source_clip(request)
    torch.set_num_threads(2)
    cv2.setNumThreads(1)
    model, processor = local_model()
    tokens = processor(text=list(SUBJECTS) + list(ACTIONS), padding=True, return_tensors="pt")
    text = embed(model.get_text_features(**tokens))

    def encode(frames):
        images = [ImageOps.pad(Image.fromarray(cv2.cvtColor(f, cv2.COLOR_BGR2RGB)), (224, 224),
                               color=(123, 117, 104)) for f in frames]
        inputs = processor(images=images, return_tensors="pt")
        return embed(model.get_image_features(**inputs))

    windows = request["windows"]
    paired = "other" in windows[0]
    ref_probes, out_probes, clock = [], [], {}
    anchor = regions = portrait = None
    if request.get("anchor"):
        path = Path(request["anchor"]).resolve(strict=True)
        if not path.is_relative_to(Path.cwd().resolve()):
            raise ValueError("invalid anchor")
        image = cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError("invalid anchor image")
        anchor = encode([foreground(image)])
        if any(window.get("edit") for window in windows):
            # Isolated Python excludes the script directory. Only import the
            # bundled adapter, never a module in the job's working directory.
            sys.dont_write_bytecode = True
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from edit_regions import MODEL, Regions
            from instance_check import inspect_track
            if MODEL.is_file():
                try:
                    regions = Regions(image, encode)
                except (OSError, cv2.error):
                    regions = None
                if regions is not None and any(window.get("portrait") for window in windows):
                    from portrait_check import PortraitCheck
                    portrait = PortraitCheck(image)
    source_path = Path(source_clip).resolve(strict=True)
    if not source_path.is_relative_to(Path.cwd().resolve()):
        raise ValueError("invalid sourceClip")
    reference = video_windows(source_clip, windows, "reference", request.get("track"), ref_probes, clock, portrait)
    output_path = "project/out/main.mp4" if request.get("reviewMain") else "project/out/final.mp4"
    output = video_windows(output_path, windows, "other", request.get("track"), out_probes, clock, portrait) if paired else None
    results, recurring = [], []
    for index, sample in enumerate(reference):
        other_sample = next(output) if paired else None
        if sample is None or (paired and other_sample is None):
            results.append(None)
            continue
        ref, direction, times, ref_frames, ref_pan = sample
        if paired:
            other, other_direction, other_times, other_frames, other_pan = other_sample
            temporal, extra = trajectory(ref_frames, other_frames)
            if extra and extra[1][0] not in other_times:
                for (t, frame), images, stamps in zip(extra, (ref, other), (times, other_times)):
                    images.append(frame)
                    stamps.append(t)
        full = encode(ref)
        crops = encode([foreground(frame) for frame in ref])
        row = dict(index=index, direction=direction, subjectLabel=classify(crops[:len(PHASES)], SUBJECTS, text[:len(SUBJECTS)]),
                   action=classify(full[:len(PHASES)], ACTIONS, text[len(SUBJECTS):]))
        if paired:
            scenes = encode(other)
            subjects = encode([foreground(frame) for frame in other])
            semantic = (full * scenes).sum(axis=1).clip(0, 1)
            anchored = anchor is not None and windows[index].get("useAnchor", False)
            subject = ((anchor if anchored else crops) * subjects).sum(axis=1).clip(0, 1)
            if anchored and windows[index].get("sourceEdit"):
                before = (anchor * crops[:len(PHASES)]).sum(axis=1).clip(0, 1)
                row["editMatch"] = dict(before=target_mean(before), after=target_mean(subject))
                edit = windows[index].get("edit")
                if edit and regions and request.get("track"):
                    scoped_motion = [] if direction == other_direction == "unknown" else None
                    from protection_detail import ProtectionDetail
                    from scene_context import measure_scene
                    window = {**windows[index], **clock}
                    detail = ProtectionDetail((source_clip, output_path),
                                              request["track"], window, temporal == "aligned")
                    row["instance"] = inspect_track(regions, request["track"], window, ref_probes,
                                                    out_probes, scoped_motion, detail=detail,
                                                    portrait=portrait if window.get("portrait") else None)
                    context = measure_scene(regions, request["track"], window,
                                            row["instance"], ref, other, times, other_times, scenes, encode,
                                            aligned=temporal == "aligned", detail=detail)
                    row["instance"].update(detail.summary())
                    del detail
                    if context is not None:
                        row["scopedScene"] = context
                    if scoped_motion:
                        row["direction"], other_direction = scoped_motion
                elif edit and regions:
                    row["regions"] = regions.inspect(edit, ref_frames, other_frames, ref_pan, other_pan,
                                                     times, other_times, len(PHASES))
            # Demand both a substantial state change and a better match at
            # *both* ends when swapped. Static scenes have no testable order.
            last = len(PHASES) - 1
            swapped = np.array([full[0] @ scenes[last], full[last] @ scenes[0]])
            reversed_order = (full[0] @ full[last] < .88 and scenes[0] @ scenes[last] < .88 and
                              np.all(swapped > .86) and np.all(swapped > semantic[[0, last]] + .09))
            if temporal == "mirrored":
                reversed_order = False
                row["temporal"] = temporal
            elif temporal == "reversed":
                reversed_order = True
            elif temporal and not reversed_order:
                row["temporal"] = temporal
            # Only compare against a previous good rendition of the same
            # reference appearance. A deliberate cut to another subject is fine.
            middle = len(PHASES) // 2
            if not anchored and not windows[index].get("mixed", False):
                for earlier, rendered in recurring:
                    if earlier @ crops[middle] >= .94:
                        row["continuity"] = round(float(np.clip(rendered @ subjects[middle], 0, 1)), 4)
                        break
                if subject.min() >= .84:
                    recurring.append((crops[middle], subjects[middle]))
            worst = review_sample(row, subject, semantic)
            paired_worst = int(np.maximum(semantic, subject).argmin())
            span = windows[index]["reference"]
            phase = PHASES[worst] if worst < len(PHASES) else float(np.clip(
                (times[worst] - span["from"]) / (span["to"] - span["from"]), 0, .999999))
            floors = visual_floors(subject, semantic)
            if "scopedScene" in row:
                # The raw hard floor must never round up to a pass. Keep
                # paired comparisons and the corresponding means consistent.
                row["editMatch"] = dict(before=float(before.mean(dtype=np.float64)),
                                        after=float(subject[:len(PHASES)].mean(dtype=np.float64)))
            else:
                floors = {k: round(v, 4) for k,v in floors.items()}
            row.update(**floors, pairedAtSec=times[paired_worst], pairedOutputAtSec=other_times[paired_worst],
                       atSec=times[worst], outputAtSec=other_times[worst],
                       reversed=bool(reversed_order), phase=phase, otherDirection=other_direction,
                       otherAction=classify(scenes[:len(PHASES)], ACTIONS, text[len(SUBJECTS):]))
        results.append(row)
    return results


if __name__ == "__main__":
    request = json.load(sys.stdin) if sys.argv[1] == "-" else json.loads(sys.argv[1])
    print(json.dumps(inspect(request), allow_nan=False))
