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


def local_model():
    explicit = os.environ.get("POPOST_VISION_MODEL")
    if explicit:
        folder = Path(explicit).expanduser().resolve(strict=True)
    else:
        from huggingface_hub import try_to_load_from_cache
        file = try_to_load_from_cache("sentence-transformers/clip-ViT-B-32", "0_CLIPModel/config.json")
        if not file:
            raise FileNotFoundError("no cached CLIP model")
        folder = Path(file).parent
    if not (folder / "model.safetensors").is_file():
        raise FileNotFoundError("expected local CLIP safetensors")
    return (CLIPModel.from_pretrained(folder, local_files_only=True, use_safetensors=True).eval(),
            CLIPProcessor.from_pretrained(folder, local_files_only=True))


def video_windows(file, windows, key):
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
            while capture.grab():
                t = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000
                if t >= end - 1e-6:
                    break
                if t < start - 1e-6 or (frames and t < frames[-1][0] + step - 1e-5):
                    continue
                ok, frame = capture.retrieve()
                if not ok:
                    raise ValueError("bad frame")
                h, w = frame.shape[:2]
                frames.append((t, cv2.resize(frame, (round(320*w/max(w, h)), round(320*h/max(w, h))),
                                             interpolation=cv2.INTER_AREA)))
            if not frames or end - frames[-1][0] > max(1/rate + step, 2 * step) + .005001:
                yield None
                continue
            samples = [min(frames, key=lambda pair: abs(pair[0] - start - p * (end-start))) for p in PHASES]
            yield [f for _, f in samples], motion([f for _, f in frames]), [t for t, _ in samples]
    finally:
        capture.release()


def motion(frames):
    """Signed local optical flow after subtracting coherent background translation."""
    if len(frames) < 3:
        return "unknown"
    gray = [cv2.cvtColor(f, cv2.COLOR_BGR2GRAY) for f in frames]
    h, w = gray[0].shape
    vectors, change = [], []
    for a, b in zip(gray, gray[1:]):
        change.append(np.mean(cv2.absdiff(a, b) > 14))
        points = cv2.goodFeaturesToTrack(a, 180, .01, 5)
        if points is None:
            continue
        moved, good, _ = cv2.calcOpticalFlowPyrLK(a, b, points, None)
        back, valid, _ = cv2.calcOpticalFlowPyrLK(b, a, moved, None)
        keep = (good & valid).ravel().astype(bool) & (np.linalg.norm(back - points, axis=2).ravel() < 1.5)
        origin = points[keep, 0] / [w, h]
        delta = (moved[keep, 0] - points[keep, 0]) / [w, h]
        border = np.max(abs(origin - .5), axis=1) > .38
        if border.sum() >= 6 and np.ptp(origin[border], axis=0).min() > .55:
            delta -= np.median(delta[border], axis=0)
        active = delta[np.linalg.norm(delta, axis=1) > .003]
        if len(active) >= 2:
            vectors.append(np.median(active, axis=0))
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


def classify(vectors, labels, text):
    scores = vectors @ text.T
    first, second = np.argsort(scores.mean(axis=0))[-2:][::-1]
    if scores[:, first].mean() < .23 or (scores[:, first] - scores[:, second]).mean() < .018:
        return None
    if (scores.argmax(axis=1) == first).sum() <= len(vectors) // 2:
        return None
    return list(labels.values())[first]


@torch.inference_mode()
def inspect(request):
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
    reference = video_windows("inputs/ref-clip.mp4", windows, "reference")
    output = video_windows("project/out/final.mp4", windows, "other") if paired else None
    anchor = None
    if request.get("anchor"):
        path = Path(request["anchor"]).resolve(strict=True)
        if not path.is_relative_to(Path.cwd()):
            raise ValueError("invalid anchor")
        anchor = encode([foreground(cv2.imread(str(path)))])
    results, recurring = [], []
    for index, sample in enumerate(reference):
        other_sample = next(output) if paired else None
        if sample is None or (paired and other_sample is None):
            results.append(None)
            continue
        ref, direction, times = sample
        full = encode(ref)
        crops = encode([foreground(frame) for frame in ref])
        row = dict(index=index, direction=direction, subjectLabel=classify(crops, SUBJECTS, text[:len(SUBJECTS)]),
                   action=classify(full, ACTIONS, text[len(SUBJECTS):]))
        if paired:
            other, other_direction, other_times = other_sample
            scenes = encode(other)
            subjects = encode([foreground(frame) for frame in other])
            semantic = (full * scenes).sum(axis=1).clip(0, 1)
            anchored = anchor is not None and windows[index].get("useAnchor", False)
            subject = ((anchor if anchored else crops) * subjects).sum(axis=1).clip(0, 1)
            # Demand both a substantial state change and a better match at
            # *both* ends when swapped. Static scenes have no testable order.
            swapped = np.array([full[0] @ scenes[-1], full[-1] @ scenes[0]])
            reversed_order = (full[0] @ full[-1] < .88 and scenes[0] @ scenes[-1] < .88 and
                              np.all(swapped > .86) and np.all(swapped > semantic[[0, -1]] + .09))
            # Only compare against a previous good rendition of the same
            # reference appearance. A deliberate cut to another subject is fine.
            middle = len(crops) // 2
            if not anchored and not windows[index].get("mixed", False):
                for earlier, rendered in recurring:
                    if earlier @ crops[middle] >= .94:
                        row["continuity"] = round(float(np.clip(rendered @ subjects[middle], 0, 1)), 4)
                        break
                if subject.min() >= .84:
                    recurring.append((crops[middle], subjects[middle]))
            worst = int(np.minimum(semantic, subject).argmin())
            row.update(subject=round(float(subject.min()), 4), semantic=round(float(semantic.min()), 4),
                       atSec=times[worst], outputAtSec=other_times[worst],
                       reversed=bool(reversed_order), phase=PHASES[worst], otherDirection=other_direction,
                       otherAction=classify(scenes, ACTIONS, text[len(SUBJECTS):]))
        results.append(row)
    return results


if __name__ == "__main__":
    print(json.dumps(inspect(json.loads(sys.argv[1])), allow_nan=False))
