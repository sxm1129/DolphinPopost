"""ROI keyframe LaMa hard-caption eraser (<=24 inferences / <=60s CPU) with OpenCV fallback."""
import json
import math
import os
import sys
from pathlib import Path
from time import monotonic

import cv2 as cv
import numpy as np


def _emit(payload):
    print(json.dumps(payload, separators=(",", ":"), ensure_ascii=False))


def _clamp_roi(x, y, w, h, frame_w, frame_h, pad_ratio=0.35):
    px = int(round(x * frame_w))
    py = int(round(y * frame_h))
    pw = max(4, int(round(w * frame_w)))
    ph = max(4, int(round(h * frame_h)))
    pad = max(24, int(round(max(pw, ph) * pad_ratio)))
    x0 = max(0, px - pad)
    y0 = max(0, py - pad)
    x1 = min(frame_w, px + pw + pad)
    y1 = min(frame_h, py + ph + pad)
    return x0, y0, x1, y1


def _inpaint_opencv(roi_bgr, mask_u8):
    return cv.inpaint(roi_bgr, mask_u8, 5, cv.INPAINT_TELEA)


def _feathered_paste(frame, roi_bgr, mask_u8, x0, y0, x1, y1):
    # Feather mask edges softly so patched text regions blend seamlessly into 1080p footage.
    soft = cv.GaussianBlur(mask_u8.astype(np.float32) / 255.0, (9, 9), 2.5)[:, :, None]
    dst = frame[y0:y1, x0:x1].astype(np.float32)
    blended = dst * (1.0 - soft) + roi_bgr.astype(np.float32) * soft
    frame[y0:y1, x0:x1] = np.clip(blended, 0, 255).astype(np.uint8)


def _merge_boxes(boxes, frame_idx):
    # TextCue.end is exclusive (start .. end-1).
    active = [b["rect"] for b in boxes if b["startFrame"] <= frame_idx < b["endFrame"]]
    if not active:
        return None
    x0 = min(r[0] for r in active)
    y0 = min(r[1] for r in active)
    x1 = max(r[0] + r[2] for r in active)
    y1 = max(r[1] + r[3] for r in active)
    return active, (x0, y0, max(0.005, x1 - x0), max(0.005, y1 - y0))


def main():
    try:
        req = json.loads(sys.argv[1])
        src = Path(req["input"]).resolve()
        dst = Path(req["output"]).resolve()
        raw_boxes = req.get("boxes") or []
        max_calls = max(1, min(48, int(req.get("maxInferences", 24))))
        max_sec = max(5.0, min(120.0, float(req.get("maxSec", 60.0))))
        prefer_lama = bool(req.get("preferLama", True))
    except Exception:
        _emit({"ok": False, "error": "invalid"})
        return 0

    if not src.is_file() or not raw_boxes:
        _emit({"ok": False, "error": "invalid_input"})
        return 0

    boxes = []
    for b in raw_boxes:
        rect = b.get("rect")
        if (
            not isinstance(rect, list)
            or len(rect) != 4
            or any(not isinstance(v, (int, float)) or not np.isfinite(v) for v in rect)
        ):
            continue
        sf = int(b.get("startFrame", 0))
        ef = int(b.get("endFrame", sf + 1))
        if ef <= sf or rect[2] <= 0 or rect[3] <= 0:
            continue
        x, y, w, h = [float(v) for v in rect]
        x = max(0.0, min(0.995, x))
        y = max(0.0, min(0.995, y))
        w = max(0.005, min(1.0 - x, w))
        h = max(0.005, min(1.0 - y, h))
        boxes.append({"startFrame": max(0, sf), "endFrame": max(0, ef), "rect": [x, y, w, h]})

    if not boxes:
        _emit({"ok": False, "error": "no_valid_boxes"})
        return 0

    sys.dont_write_bytecode = True
    tools_dir = str(Path(__file__).resolve().parent)
    if not sys.path or sys.path[0] != tools_dir:
        sys.path.insert(0, tools_dir)

    session = None
    engine = "opencv_inpaint"
    fallback_reason = None
    if prefer_lama:
        try:
            from neural_plate import MODEL, _predict, _session
            session = _session(MODEL)
            if session is not None:
                engine = "lama"
            else:
                fallback_reason = "未检测到有效本地 lama_fp32.onnx，已降级为 OpenCV 修复。"
        except Exception:
            fallback_reason = "本地 LaMa 推理初始化失败，已降级为 OpenCV 修复。"
    else:
        fallback_reason = "已按配置使用 OpenCV 快速修复模式。"

    if session is not None:
        from neural_plate import _predict
    from subject_plate import Plate, register

    cap = cv.VideoCapture(str(src))
    if not cap.isOpened():
        _emit({"ok": False, "error": "open_failed"})
        return 0

    raw_fps = cap.get(cv.CAP_PROP_FPS)
    fps = float(raw_fps) if math.isfinite(raw_fps) and 1.0 <= raw_fps <= 1000.0 else 25.0
    width = int(cap.get(cv.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv.CAP_PROP_FRAME_HEIGHT))
    if width < 2 or height < 2:
        cap.release()
        _emit({"ok": False, "error": "bad_dimensions"})
        return 0

    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dst.with_suffix(".tmp.mp4")
    writer = cv.VideoWriter(str(tmp_path), cv.VideoWriter_fourcc(*"mp4v"), fps, (width, height))
    if not writer.isOpened():
        cap.release()
        _emit({"ok": False, "error": "writer_failed"})
        return 0

    start_time = monotonic()
    max_wall_sec = max(max_sec + 30.0, max_sec * 1.5)
    timed_out = False
    lama_calls = 0
    keyframe_interval = max(1, int(round(fps * 0.75)))
    cached_key = None  # (roi_bounds, mask_bytes, plate_obj, clean_roi, last_frame_idx)
    frame_idx = 0
    erased_frames = 0
    replaced = False
    try:
        while True:
            if monotonic() - start_time >= max_wall_sec:
                timed_out = True
                break
            ok, frame = cap.read()
            if not ok:
                break
            merged = _merge_boxes(boxes, frame_idx)
            if merged is not None:
                active_rects, union_rect = merged
                x0, y0, x1, y1 = _clamp_roi(*union_rect, width, height)
                roi = frame[y0:y1, x0:x1]
                mask = np.zeros((y1 - y0, x1 - x0), dtype=np.uint8)
                for rx, ry, rw, rh in active_rects:
                    bx0 = max(0, int(round(rx * width)) - x0 - 4)
                    by0 = max(0, int(round(ry * height)) - y0 - 4)
                    bx1 = min(x1 - x0, int(round((rx + rw) * width)) - x0 + 4)
                    by1 = min(y1 - y0, int(round((ry + rh) * height)) - y0 + 4)
                    if bx1 > bx0 and by1 > by0:
                        mask[by0:by1, bx0:bx1] = 255

                clean_roi = None
                mask_bool = mask > 0
                # Reuse affine-warped LaMa keyframe only when ROI bounds AND mask coverage match.
                if (
                    cached_key is not None
                    and cached_key[0] == (x0, y0, x1, y1)
                    and frame_idx - cached_key[4] < keyframe_interval
                    and np.all(cached_key[1][mask_bool])
                ):
                    try:
                        _, prior_mask, prior_plate, prior_clean, _ = cached_key
                        ctx = roi.copy()
                        ctx[mask_bool] = 0
                        cur_plate = Plate(None, ctx, mask_bool)
                        fit = register(cur_plate, prior_plate, with_motion=True)
                        if fit is not None:
                            aligned, valid, mat = fit
                            projected = cv.warpAffine(prior_mask.astype(np.uint8) * 255, mat, (x1 - x0, y1 - y0))
                            # Validate valid mask on the outer clear ring (prior_plate.clear excludes dilated prior_mask).
                            rim = (
                                (cv.dilate(mask_bool.astype(np.uint8), np.ones((17, 17), np.uint8)) != 0)
                                & (projected == 0)
                                & (cur_plate.clear != 0)
                            )
                            rim_count = int(rim.sum())
                            supported_rim = rim & (valid != 0)
                            supported_count = int(supported_rim.sum())
                            if (
                                np.all(projected[mask_bool] == 255)
                                and rim_count >= 48
                                and supported_count >= 0.4 * rim_count
                                and float(np.median(cv.absdiff(aligned, ctx)[supported_rim])) <= 20.0
                            ):
                                clean_roi = cv.warpAffine(prior_clean, mat, (x1 - x0, y1 - y0))
                    except Exception:
                        clean_roi = None

                if clean_roi is None:
                    elapsed = monotonic() - start_time
                    if session is not None and lama_calls < max_calls and elapsed < max_sec:
                        try:
                            clean_roi = _predict(session, roi, mask_bool)
                            lama_calls += 1
                            ctx = roi.copy()
                            ctx[mask_bool] = 0
                            cached_key = ((x0, y0, x1, y1), mask_bool.copy(), Plate(None, ctx, mask_bool), clean_roi, frame_idx)
                        except Exception:
                            session = None
                            engine = "opencv_inpaint"
                            fallback_reason = "LaMa 推理异常，已回退 OpenCV 修复。"
                            clean_roi = _inpaint_opencv(roi, mask)
                    else:
                        if session is not None and (lama_calls >= max_calls or elapsed >= max_sec) and fallback_reason is None:
                            fallback_reason = f"已达到关键帧预算上限（{lama_calls}/{max_calls} 次，{elapsed:.1f}s），其余帧平滑使用 OpenCV 修复。"
                        clean_roi = _inpaint_opencv(roi, mask)

                _feathered_paste(frame, clean_roi, mask, x0, y0, x1, y1)
                erased_frames += 1

            writer.write(frame)
            frame_idx += 1
        if not timed_out and frame_idx > 0 and tmp_path.is_file():
            writer.release()
            os.replace(tmp_path, dst)
            replaced = True
    finally:
        cap.release()
        writer.release()
        if not replaced:
            tmp_path.unlink(missing_ok=True)

    if timed_out:
        _emit({"ok": False, "error": "timeout"})
        return 0
    if not replaced:
        _emit({"ok": False, "error": "empty_output"})
        return 0
    _emit({
        "ok": True,
        "engine": engine,
        "erasedFrames": erased_frames,
        "totalFrames": frame_idx,
        "keyframesUsed": lama_calls,
        "elapsedSec": round(monotonic() - start_time, 2),
        **({"fallbackReason": fallback_reason} if fallback_reason else {}),
    })
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
