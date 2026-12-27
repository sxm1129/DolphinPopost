"""Detect per-shot frontal speaking presence using local YuNet face detector + ref/transcript.json."""
import json
import sys
from pathlib import Path

import cv2 as cv


YUNET_MODEL = Path.home() / ".cache/popost/face_detection_yunet_2023mar.onnx"


def _emit(payload):
    print(json.dumps(payload, separators=(",", ":"), ensure_ascii=False))


def main():
    try:
        req = json.loads(sys.argv[1])
        clip = Path(req["clip"]).resolve()
        shots = req.get("shots") or []
        speech = req.get("speech") or []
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

    fps = cap.get(cv.CAP_PROP_FPS) or 25.0
    width = int(cap.get(cv.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv.CAP_PROP_FRAME_HEIGHT))
    if width < 16 or height < 16:
        cap.release()
        _emit({"ok": False, "error": "bad_dimensions"})
        return 0

    detector = cv.FaceDetectorYN.create(str(YUNET_MODEL), "", (width, height), 0.72, 0.3, 500)
    results = []
    try:
        for idx, shot in enumerate(shots):
            s_from = float(shot.get("fromSec", 0))
            s_to = float(shot.get("toSec", s_from))
            has_speech = any(
                float(seg.get("end", 0)) > s_from and float(seg.get("start", 0)) < s_to
                for seg in speech
            )
            if not has_speech or s_to <= s_from:
                results.append({"shotIndex": idx, "speakingOnCamera": False})
                continue
            # Sample 3 frames inside the shot during speech to check for a prominent frontal face.
            sample_times = [s_from + (s_to - s_from) * f for f in (0.25, 0.5, 0.75)]
            face_hits = 0
            for t in sample_times:
                cap.set(cv.CAP_PROP_POS_FRAMES, max(0, int(round(t * fps))))
                ok, frame = cap.read()
                if not ok:
                    continue
                _, faces = detector.detect(frame)
                if faces is None or len(faces) == 0:
                    continue
                for face in faces:
                    fw, fh = float(face[2]), float(face[3])
                    if (fw * fh) / float(width * height) >= 0.015:
                        face_hits += 1
                        break
            results.append({"shotIndex": idx, "speakingOnCamera": face_hits >= 2})
    finally:
        cap.release()

    _emit({"ok": True, "shots": results})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
