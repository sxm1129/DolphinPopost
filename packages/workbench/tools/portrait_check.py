"""Local face evidence from aligned tracked frames. Never serialize embeddings or crops."""
from pathlib import Path

import cv2 as cv
import numpy as np

from subject_masks import decode


def face_in_scope(point, u, v):
    if not point.get("box") or not point.get("mask"):
        return False
    x, y, w, h = point["box"]
    if not (x <= u < min(1, x+w) and y <= v < min(1, y+.55*h)):
        return False
    plane = decode(point["mask"])
    pos = int(v*plane.shape[0]), int(u*plane.shape[1])
    return plane[pos] and not (point.get("protected") and decode(point["protected"])[pos])


SFACE_MATCH_THRESHOLD = .38
SFACE_CONFLICT_THRESHOLD = .23


def compare_face_feature(a, b):
    """Scalar cosine similarity in [-1, 1] between two unit-normalized face vectors."""
    return float(np.clip(a @ b, -1., 1.))


def classify_face_similarity(score):
    """Operating-margin tier matching summary() thresholds."""
    if score >= SFACE_MATCH_THRESHOLD:
        return "matched"
    if score < SFACE_CONFLICT_THRESHOLD:
        return "conflict"
    return "uncertain"


def summary(pairs, available, times, reference_times=None):
    # Conservative operating margins on raw cosine, never a probability.
    before, after = np.median(pairs, axis=0) if pairs else (0., 0.)
    conflicts = [i for i,(a,b) in enumerate(pairs) if b < SFACE_CONFLICT_THRESHOLD or b-a <= .01]
    first = {}
    if conflicts:
        first["firstConflictSec"] = times[conflicts[0]]
        if reference_times is not None:
            first["firstConflictRefSec"] = reference_times[conflicts[0]]
    return dict(available=available, before=round(float(before), 4), after=round(float(after), 4),
                comparable=len(pairs), matched=sum(b >= SFACE_MATCH_THRESHOLD and b-a >= .08 for a,b in pairs),
                conflicts=len(conflicts), **first)


class PortraitCheck:
    def __init__(self, image):
        self.samples = {}
        self.target = None
        cache = Path.home()/".cache/popost"
        detector = cache/"face_detection_yunet_2023mar.onnx"
        recognizer = cache/"face_recognition_sface_2021dec.onnx"
        if not detector.is_file() or not recognizer.is_file():
            return
        try:
            det_bytes = detector.read_bytes()
            rec_bytes = recognizer.read_bytes()
            if not det_bytes or not rec_bytes:
                return
            try:
                self.detector = cv.FaceDetectorYN.create("onnx", det_bytes, b"", (320,320), .65, .35, 2500)
                self.net = cv.FaceRecognizerSF.create("onnx", rec_bytes, b"")
            except TypeError:
                self.detector = cv.FaceDetectorYN.create(str(detector), "", (320,320), .65, .35, 2500)
                self.net = cv.FaceRecognizerSF.create(str(recognizer), "")
            self.target = self.feature(image)
        except (AttributeError, OSError, cv.error):
            pass

    def feature(self, image, point=None):
        h,w = image.shape[:2]
        scale = min(1., (960 if point else 1440)/max(w,h))
        if scale < 1:
            image = cv.resize(image, (max(1, round(w*scale)), max(1, round(h*scale))), interpolation=cv.INTER_AREA)
        h,w = image.shape[:2]
        self.detector.setInputSize((w,h))
        rows = self.detector.detect(image)[1]
        if rows is None:
            return None
        faces = [r for r in rows if min(r[2:4]) >= 26 and
                 (not point or face_in_scope(point, (r[0]+r[2]/2)/w, (r[1]+r[3]/2)/h))]
        if len(faces) != 1:
            return None
        face = faces[0]
        # On a turned back YuNet can put both eyes on the same edge.
        # A collapsed baseline cannot orient the SFace crop. Check both
        # clocks before measuring similarity, independent of nose position.
        if np.linalg.norm(face[4:6] - face[6:8]) < face[2] / 8:
            return None
        values = self.net.feature(self.net.alignCrop(image, face)).flatten()
        norm = np.linalg.norm(values)
        return values/norm if norm > 0 and np.isfinite(norm) else None

    def sample(self, key, t, frame, point):
        if self.target is None or not point.get("box"):
            return
        try:
            face = self.feature(frame, point)
            if face is not None:
                self.samples[key,t] = compare_face_feature(self.target, face)
        except cv.error:
            self.target = None
            self.samples.clear()

    def report(self, times):
        paired = [(t,u) for t,u in times if ("reference",t) in self.samples and ("other",u) in self.samples]
        pairs = [(self.samples["reference",t], self.samples["other",u]) for t,u in paired]
        return summary(pairs, self.target is not None, [u for _,u in paired], [t for t,_ in paired])
