"""Detect per-shot frontal speaking presence using local YuNet face detector + ref/transcript.json."""
import json
import math
import os
import sys
import tempfile
from pathlib import Path
from time import monotonic

import cv2 as cv


YUNET_MODEL = Path.home() / ".cache/popost/face_detection_yunet_2023mar.onnx"
MAX_DETECT_SIDE = 1280
MAX_WALL_SEC = 45.0


def _emit(payload):
    print(json.dumps(payload, separators=(",", ":"), ensure_ascii=False))


def _finite_float(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    val = float(value)
    return val if math.isfinite(val) else None


def _ascii_temp_parent():
    for raw in (tempfile.gettempdir(), os.environ.get("PUBLIC"), os.environ.get("ProgramData")):
        if not raw or not str(raw).isascii():
            continue
        p = Path(raw)
        if p.is_dir():
            return str(p)
    return None


def _load_face_detector(model_path, input_size, score_threshold=0.72, nms_threshold=0.3, top_k=500):
    model_str = str(model_path)
    if model_str.isascii():
        return cv.FaceDetectorYN.create(model_str, "", input_size, score_threshold, nms_threshold, top_k)

    # OpenCV C++ file loaders fail on non-ASCII Windows paths; load from memory bytes first
    # (matching portrait_check.py), with an ASCII temp-dir fallback for older OpenCV builds.
    model_bytes = Path(model_path).read_bytes()
    if not model_bytes:
        raise ValueError("empty_model")
    try:
        return cv.FaceDetectorYN.create("onnx", model_bytes, b"", input_size, score_threshold, nms_threshold, top_k)
    except TypeError:
        if os.name != "nt":
            return cv.FaceDetectorYN.create(model_str, "", input_size, score_threshold, nms_threshold, top_k)
        temp_parent = _ascii_temp_parent()
        if temp_parent is None:
            raise
        with tempfile.TemporaryDirectory(prefix="popost-yunet-", dir=temp_parent) as tmp_dir:
            tmp_model = Path(tmp_dir) / "model.onnx"
            tmp_model.write_bytes(model_bytes)
            return cv.FaceDetectorYN.create(str(tmp_model), "", input_size, score_threshold, nms_threshold, top_k)


def main():
    cv.setNumThreads(3)
    try:
        req = json.loads(sys.argv[1])
        clip = Path(req["clip"]).resolve()
        shots = req.get("shots")
        speech = req.get("speech")
        if shots is None:
            shots = []
        if speech is None:
            speech = []
        if not isinstance(shots, list) or not isinstance(speech, list):
            raise ValueError("shots/speech must be lists")
    except Exception:
        _emit({"ok": False, "error": "invalid"})
        return 0

    if not clip.is_file() or not YUNET_MODEL.is_file():
        _emit({"ok": False, "error": "unavailable"})
        return 0

    cap = cv.VideoCapture(str(clip))
    if not cap.isOpened():
        _emit({"ok": False, "error": "open_failed"})
        return 0

    raw_fps = cap.get(cv.CAP_PROP_FPS)
    fps = float(raw_fps) if math.isfinite(raw_fps) and 1.0 <= raw_fps <= 1000.0 else 25.0
    raw_w = cap.get(cv.CAP_PROP_FRAME_WIDTH)
    raw_h = cap.get(cv.CAP_PROP_FRAME_HEIGHT)
    if not math.isfinite(raw_w) or not math.isfinite(raw_h) or raw_w < 16 or raw_h < 16:
        cap.release()
        _emit({"ok": False, "error": "bad_dimensions"})
        return 0
    width = int(raw_w)
    height = int(raw_h)

    longest = max(width, height)
    if longest > MAX_DETECT_SIDE:
        scale = MAX_DETECT_SIDE / float(longest)
        det_w = max(16, int(round(width * scale)))
        det_h = max(16, int(round(height * scale)))
    else:
        det_w, det_h = width, height

    try:
        detector = _load_face_detector(YUNET_MODEL, (det_w, det_h), 0.72, 0.3, 500)
    except Exception:
        cap.release()
        _emit({"ok": False, "error": "model_load_failed"})
        return 0
    valid_speech = []
    for seg in speech:
        if not isinstance(seg, dict):
            continue
        seg_start = _finite_float(seg.get("start", 0))
        seg_end = _finite_float(seg.get("end", 0))
        if seg_start is not None and seg_end is not None and seg_end > seg_start:
            valid_speech.append((seg_start, seg_end))

    started = monotonic()
    results = []
    try:
        for idx, shot in enumerate(shots):
            if monotonic() - started >= MAX_WALL_SEC:
                _emit({"ok": False, "error": "timeout"})
                return 0
            if not isinstance(shot, dict):
                results.append({"shotIndex": idx, "speakingOnCamera": False})
                continue
            s_from = _finite_float(shot.get("fromSec", 0))
            s_to = _finite_float(shot.get("toSec", s_from))
            if s_from is None or s_to is None or s_to <= s_from:
                results.append({"shotIndex": idx, "speakingOnCamera": False})
                continue
            has_speech = any(seg_end > s_from and seg_start < s_to for seg_start, seg_end in valid_speech)
            if not has_speech:
                results.append({"shotIndex": idx, "speakingOnCamera": False})
                continue
            # Sample 3 frames inside the shot during speech to check for a prominent frontal face.
            sample_times = [s_from + (s_to - s_from) * f for f in (0.25, 0.5, 0.75)]
            face_hits = 0
            for t in sample_times:
                if monotonic() - started >= MAX_WALL_SEC:
                    _emit({"ok": False, "error": "timeout"})
                    return 0
                scaled = t * fps
                if not math.isfinite(scaled) or scaled < 0:
                    continue
                cap.set(cv.CAP_PROP_POS_FRAMES, int(round(scaled)))
                ok, frame = cap.read()
                if not ok or frame is None or getattr(frame, "size", 0) == 0:
                    continue
                try:
                    if frame.shape[:2] != (det_h, det_w):
                        frame = cv.resize(frame, (det_w, det_h), interpolation=cv.INTER_AREA)
                    _, faces = detector.detect(frame)
                except cv.error:
                    continue
                if faces is None or len(faces) == 0:
                    continue
                for face in faces:
                    fw, fh = float(face[2]), float(face[3])
                    if fw > 0 and fh > 0 and (fw * fh) / float(det_w * det_h) >= 0.015:
                        face_hits += 1
                        break
            results.append({"shotIndex": idx, "speakingOnCamera": face_hits >= 2})
    finally:
        cap.release()

    _emit({"ok": True, "shots": results})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
