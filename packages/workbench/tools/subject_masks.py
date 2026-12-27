"""Local instance planes. No editing prompts, media paths or class-specific masks."""
import base64
from pathlib import Path

import cv2 as cv
import numpy as np


WIDTH, HEIGHT = 384, 216
MODEL = Path.home() / ".cache/popost/sam2-tiny"


class FragmentedPlane(ValueError):
    pass


def encode(mask):
    # Alternating black/white run lengths. 255 continues the current run.
    v = mask.reshape(-1).astype(bool)
    edges = np.flatnonzero(v[1:] != v[:-1]) + 1
    runs = np.diff(np.r_[0, edges, v.size])
    buf = bytearray([0] if v[0] else [])
    for n in runs.tolist():
        buf.extend(b'\xff' * (n // 255))
        buf.append(n % 255)
    if len(buf) > 4096:
        raise FragmentedPlane("fragmented mask")
    return base64.b64encode(buf).decode('ascii')


def decode(data):
    if not isinstance(data, str) or len(data) > 5464:
        raise ValueError("invalid mask")
    runs = np.frombuffer(base64.b64decode(data, validate=True), dtype=np.uint8)
    if not runs.size or runs.size > 4096 or runs[-1] == 255 or runs.sum() != WIDTH*HEIGHT:
        raise ValueError("invalid mask runs")
    states = np.r_[0, np.cumsum(runs[:-1] != 255) % 2].astype(np.uint8)
    return np.repeat(states, runs).reshape(HEIGHT, WIDTH)


def separate(target, protected):
    visible = target.copy()
    for neighbour in protected:
        visible[neighbour != 0] = 0
    return visible


def region(box):
    x, y, w, h = box
    return (slice(int(y*HEIGHT), int(np.ceil((y+h)*HEIGHT))),
            slice(int(x*WIDTH), int(np.ceil((x+w)*WIDTH))))


def compete(scores, boxes, reprompt):
    """Resolve double claims only. Neither prompt can acquire a new region."""
    masks = np.zeros(scores.shape, np.uint8)
    for plane, rect, logits in zip(masks, boxes, scores):
        plane[region(rect)] = logits[region(rect)] > 0
    selected = masks[0] != 0

    def interior(support):
        depth = cv.distanceTransform(support.astype(np.uint8), cv.DIST_L2, 3)
        _, radius, _, (x, y) = cv.minMaxLoc(depth)
        if radius >= 2.5:
            return x+.5, y+.5

    for i in range(1, len(masks)):
        other = masks[i] != 0
        common = selected & other
        if common.sum() < max(24, .06*min(selected.sum(), other.sum())):
            continue
        # A deep positive point exclusive to each subject is simultaneously
        # a negative prompt for its neighbour. No separation for nested boxes.
        points = [interior(selected & ~other), interior(other & ~selected)]
        if None in points:
            continue
        ours, theirs = reprompt(i, points)
        # Both subjects must survive re-prompting. Discard collapsed masks.
        if ((ours[selected & ~other] > 0).mean() < .7 or
                (theirs[other & ~selected] > 0).mean() < .7):
            continue
        won = common & (scores[0] > scores[i]+1) & (ours > 1) & (theirs < 0)
        masks[i, won] = 0
    return list(masks)


class Segmenter:
    """Box-prompted local SAM 2, or classical foreground extraction offline."""
    def __init__(self):
        self.kind = "grabcut"
        if not (MODEL / "model.safetensors").is_file():
            return
        try:
            import torch
            from safetensors import SafetensorError
            from transformers import Sam2Model
        except (ImportError, OSError, RuntimeError):
            return
        torch.set_num_threads(3)
        self.torch = torch
        self.device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
        try:
            self.model = Sam2Model.from_pretrained(MODEL, local_files_only=True,
                                                   use_safetensors=True).eval().to(self.device)
        except (OSError, ValueError, RuntimeError, KeyError, TypeError, SafetensorError):
            # The optional local weights may be incomplete or incompatible.
            return
        self.kind = "sam2"

    def predict(self, frame, boxes):
        if self.kind == "grabcut":
            return [self.foreground(frame, b) for b in boxes]
        torch = self.torch
        with torch.inference_mode():
            rgb = cv.cvtColor(cv.resize(frame, (1024, 1024)), cv.COLOR_BGR2RGB)
            image = (torch.from_numpy(rgb)/255 - torch.tensor([.485, .456, .406])) / torch.tensor([.229, .224, .225])
            prompts = torch.tensor([[[x, y, x+w, y+h] for x, y, w, h in boxes]],
                                   dtype=torch.float32, device=self.device)*1024
            prediction = self.model(pixel_values=image.permute(2, 0, 1)[None].to(self.device),
                                    input_boxes=prompts, multimask_output=False)
            def logits(result):
                return np.stack([cv.resize(plane, (WIDTH, HEIGHT))
                                 for plane in result.pred_masks[0, :, 0].cpu().numpy()])

            def reprompt(i, points):
                # Share the expensive image encoder across all competing pairs.
                coords = [(x*1024/WIDTH, y*1024/HEIGHT) for x,y in points]
                hints = torch.tensor([coords, coords[::-1]], device=self.device)[None]
                labels = torch.tensor([[[1,0],[1,0]]], device=self.device)
                return logits(self.model(image_embeddings=prediction.image_embeddings,
                                         input_boxes=prompts[:,[0,i]], input_points=hints,
                                         input_labels=labels, multimask_output=False))

            return compete(logits(prediction), boxes, reprompt)

    @staticmethod
    def foreground(frame, box):
        image = cv.resize(frame, (WIDTH, HEIGHT), interpolation=cv.INTER_AREA)
        mask = np.zeros(image.shape[:2], np.uint8)
        y, x = region(box)
        if x.stop-x.start < 4 or y.stop-y.start < 4:
            return mask
        mask[y, x] = cv.GC_PR_FGD
        mask[[0, -1], :] = mask[:, [0, -1]] = cv.GC_BGD
        cv.grabCut(image, mask, None, None, None, 3, cv.GC_INIT_WITH_MASK)
        return mask & 1

    def measure(self, frame, box, others):
        # Only run extra prompts for actual overlaps. Pixels outside the selected
        # subject are already excluded, regardless of the number of detections.
        x, y, w, h = box
        indices = [i for i,r in enumerate(others) if r[0] < x+w and r[0]+r[2] > x
                   and r[1] < y+h and r[1]+r[3] > y]
        overlaps = [others[i] for i in indices]
        masks = self.predict(frame, [box, *overlaps])
        for rect, mask in zip([box, *overlaps], masks):
            limits = np.zeros_like(mask)
            limits[region(rect)] = 1
            mask &= limits
        target, *neighbours = masks
        layers = []
        for index, rect, mask in zip(indices, overlaps, neighbours):
            # Unresolved occluders retain the conservative rectangle.
            resolved = mask.sum() >= max(6, rect[2]*rect[3]*WIDTH*HEIGHT*.035)
            if not resolved:
                mask[region(rect)] = 1
            layers.append((index, mask, resolved))
        return target, layers

    def extract(self, frame, box, others):
        target, layers = self.measure(frame, box, others)
        return self.planes(box, target, [m for _, m, _ in layers])

    @staticmethod
    def planes(box, target, neighbours):
        w, h = box[2:]
        protected = np.zeros_like(target)
        for mask in neighbours:
            protected |= mask
        visible = separate(target, [protected])
        if visible.sum() < max(12, w*h*WIDTH*HEIGHT*.025):
            return None
        try:
            return dict(mask=encode(visible), **({"protected": encode(protected)} if protected.any() else {}))
        except FragmentedPlane:
            # Lose this sample, never its protections alone.
            return None
