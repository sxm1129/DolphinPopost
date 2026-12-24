"""Optional local LaMa keyframes. Never download a model or send frames."""
import hashlib
from pathlib import Path
from time import monotonic

import cv2 as cv
import numpy as np

from subject_plate import Plate, register


# https://huggingface.co/Carve/LaMa-ONNX/blob/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx
MODEL = Path.home()/".cache/popost/lama_fp32.onnx"
DIGEST = "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6"


def _session(path):
    if not path.is_file() or path.stat().st_size != 208044816:
        return None
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        return None
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = 6
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_free_dimension_override_by_name("batch", 1)
    return ort.InferenceSession(data, options, providers=["CPUExecutionProvider"])


def _predict(session, image, hidden):
    # Erase excluded pixels *before* interpolation. Reflect-pad to preserve
    # image geometry for the fixed-size 512 x 512 RGB model.
    h, w = hidden.shape
    side = max(h,w)
    top, left = (side-h)//2, (side-w)//2
    def square(a):
        padded = cv.copyMakeBorder(a, top, side-h-top, left, side-w-left, cv.BORDER_REFLECT)
        return cv.resize(padded, (512,512))
    clean = image.copy()
    clean[hidden] = 0
    rgb = square(clean)[:,:,::-1].transpose(2,0,1).astype(np.float32)/255
    mask = square(hidden.astype(np.float32)) > 0
    inputs = {"image":rgb[None], "mask":mask[None,None].astype(np.float32)}
    output = session.run(["output"], inputs)[0]
    if output.shape != (1,3,512,512) or not np.isfinite(output).all():
        raise ValueError("Invalid local inpainting output")
    bgr = np.clip(output[0,::-1].transpose(1,2,0),0,255).astype(np.uint8)
    return cv.resize(bgr,(side,side),interpolation=cv.INTER_AREA)[top:top+h,left:left+w]


def _supported(regions, needed, clear, error, *, radius, tolerance, valid=None):
    """Validate each requested component against its own band of observations."""
    count, labels, stats, _ = cv.connectedComponentsWithStats(regions.astype(np.uint8))
    accepted = np.zeros(count, bool)
    kernel = np.ones((2*radius+1, 2*radius+1), np.uint8)
    for label in np.unique(labels[needed]):
        if not label:
            continue
        x,y,w,h = stats[label,:4]
        area = np.s_[max(0,y-radius):y+h+radius, max(0,x-radius):x+w+radius]
        component = (labels[area] == label).astype(np.uint8)
        rim = (cv.dilate(component, kernel) != 0) & clear[area]
        visible = rim if valid is None else rim & (valid[area] != 0)
        if visible.sum() < max(48,.4*rim.sum()):
            continue
        accepted[label] = np.median(error[area][visible]) <= tolerance
    return accepted[labels]


class NeuralPlate:
    """One inference session per decode. Keep at most one shot-local prediction."""
    def __init__(self, path=MODEL):
        self.path = path
        self.session = None
        self.calls = self.accepted = self.reused = 0
        self.now = self.elapsed = 0.
        self.reset()

    def reset(self):
        self.key = None
        self.next = 0.

    def advance(self, frame, fps):
        self.now = frame/fps

    def paint(self, base, gap, veto, needed):
        if self.path is None or not needed.any():
            return None
        hidden = gap | veto
        if hidden.mean() > .6:
            return None
        # Feature descriptors span beyond their centres. Remove protected
        # appearance even before estimating camera motion.
        context = base.copy()
        context[hidden] = 0
        current = Plate(None, context, hidden)
        if self.now < self.next:
            if self.key is None:
                return None
            prior, plate, stencil = self.key
            fit = register(current, prior, with_motion=True)
            if fit is None:
                return None
            aligned, valid, matrix = fit
            size = gap.shape[::-1]
            projected = cv.warpAffine(stencil, matrix, size)
            use = (projected == 255) & needed
            if not use.any():
                return None
            # Check local parallax against original observations. A good
            # camera fit elsewhere cannot authorize a moving foreground.
            clear = (projected == 0) & (current.clear != 0)
            use &= _supported(gap & (projected == 255), use, clear, cv.absdiff(aligned,base),
                              radius=8, tolerance=15, valid=valid)
            if not use.any():
                return None
            self.reused += 1
            return cv.warpAffine(plate, matrix, size), use
        self.key = None
        # Reserve most of the analysis deadline for detection, tracking
        # and registration. Do not spend a keyframe on a thin matte seam.
        if self.calls >= 16 or self.elapsed >= 45 or needed.sum() < 256:
            return None
        if not cv.erode(needed.astype(np.uint8), np.ones((5,5),np.uint8)).any():
            return None
        start = monotonic()
        try:
            if self.session is None:
                self.session = _session(self.path)
                if self.session is None:
                    self.path = None
                    return None
            self.calls += 1
            self.next = self.now+1
            # Withhold a band of known background to verify the prediction.
            masked = current.clear == 0
            plate = _predict(self.session, base, masked)
        except Exception:
            # Optional inference failures leave the spatial solution intact.
            self.path = self.session = None
            return None
        finally:
            self.elapsed += monotonic()-start
        supported = _supported(gap, needed, masked & ~hidden, cv.absdiff(plate,base),
                               radius=2, tolerance=25)
        use = needed & supported
        if not use.any():
            return None
        self.accepted += 1
        self.key = current, plate, supported.astype(np.uint8)*255
        return plate, use
