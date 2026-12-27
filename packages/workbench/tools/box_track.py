"""Open-vocabulary box-prompted tracking fallback for non-COCO objects (gift boxes, bottles, signs)."""
import cv2 as cv
import numpy as np


def _clamp_box(x, y, w, h):
    x = max(0.0, min(1.0 - 0.03, float(x)))
    y = max(0.0, min(1.0 - 0.03, float(y)))
    w = max(0.03, min(1.0 - x, float(w)))
    h = max(0.03, min(1.0 - y, float(h)))
    return [x, y, w, h]


def _px_rect(box, width, height):
    x, y, w, h = box
    left = max(0, min(width - 2, int(round(x * width))))
    top = max(0, min(height - 2, int(round(y * height))))
    right = max(left + 2, min(width, int(round((x + w) * width))))
    bottom = max(top + 2, min(height, int(round((y + h) * height))))
    return (left, top, right, bottom)


def _snap_box_with_segmenter(segmenter, frame, box):
    """Snap a rough user box to the object silhouette when the mask is well-formed."""
    if segmenter is None or getattr(segmenter, "kind", None) != "sam2":
        return _clamp_box(*box)
    try:
        mask = segmenter.predict(frame, [[float(v) for v in box]])[0]
    except Exception:
        return _clamp_box(*box)
    ys, xs = np.nonzero(mask)
    if xs.size == 0:
        return _clamp_box(*box)
    mh, mw = mask.shape[:2]
    tx, ty = float(xs.min()) / mw, float(ys.min()) / mh
    tw, th = float(xs.max() - xs.min() + 1) / mw, float(ys.max() - ys.min() + 1) / mh
    user_area = max(box[2] * box[3], 1e-6)
    mask_ratio = float(xs.size) / max(user_area * mw * mh, 1.0)
    if mask_ratio < 0.08 or tw < 0.03 or th < 0.03:
        return _clamp_box(*box)
    return _clamp_box(tx, ty, tw, th)


def _track_step(prev_thumb, cur_thumb, prev_box, prior_box=None, search_pad=0.45, seed_tpl=None):
    """Locate prev_box inside cur_thumb via normalized cross-correlation."""
    th, tw = cur_thumb.shape[:2]
    tpl = None
    tpl_w = tpl_h = 0
    if prev_thumb is not None:
        px, py, pr, pb = _px_rect(prev_box, tw, th)
        cand_tpl = prev_thumb[py:pb, px:pr]
        ch, cw = cand_tpl.shape[:2]
        if cw >= 8 and ch >= 8 and float(cand_tpl.std()) >= 1.5:
            tpl, tpl_h, tpl_w = cand_tpl, ch, cw

    ref_h, ref_w = (tpl_h, tpl_w)
    if (ref_w < 8 or ref_h < 8) and seed_tpl is not None:
        ref_h, ref_w = seed_tpl.shape[:2]
    if ref_w < 8 or ref_h < 8:
        return None, 0.0

    # Cover both the previous frame's location and any interpolated prior box
    # so fast motion between two user marks never clips the target out of search.
    boxes = [prev_box] + ([prior_box] if prior_box is not None else [])
    min_x = min(b[0] for b in boxes)
    min_y = min(b[1] for b in boxes)
    max_x = max(b[0] + b[2] for b in boxes)
    max_y = max(b[1] + b[3] for b in boxes)
    pad = max(14.0, max(ref_w, ref_h) * search_pad)
    sx0 = max(0, int(round(min_x * tw - pad)))
    sy0 = max(0, int(round(min_y * th - pad)))
    sx1 = min(tw, int(round(max_x * tw + pad)))
    sy1 = min(th, int(round(max_y * th + pad)))
    search = cur_thumb[sy0:sy1, sx0:sx1]

    # Score the seed template when present (even if prev_tpl has high correlation)
    # so a static background sliver inside prev_box never drags the box off target.
    if seed_tpl is not None:
        sh, sw = seed_tpl.shape[:2]
        if sh >= 8 and sw >= 8:
            ih = min(sh, max(8, int(sh * 0.8)))
            iw = min(sw, max(8, int(sw * 0.8)))
            iy0, ix0 = (sh - ih) // 2, (sw - iw) // 2
            inner = seed_tpl[iy0:iy0 + ih, ix0:ix0 + iw]
            if search.shape[0] >= ih and search.shape[1] >= iw and float(inner.std()) >= 1.5:
                sres = cv.matchTemplate(search, inner, cv.TM_CCOEFF_NORMED)
                _, s_val, _, s_loc = cv.minMaxLoc(sres)
                if np.isfinite(s_val) and float(s_val) >= 0.45:
                    nx = (sx0 + s_loc[0] - ix0) / float(tw)
                    ny = (sy0 + s_loc[1] - iy0) / float(th)
                    return _clamp_box(nx, ny, sw / float(tw), sh / float(th)), float(s_val)

    if tpl is None or search.shape[0] < tpl_h or search.shape[1] < tpl_w:
        return None, 0.0
    res = cv.matchTemplate(search, tpl, cv.TM_CCOEFF_NORMED)
    _, max_val, _, max_loc = cv.minMaxLoc(res)
    if not np.isfinite(max_val):
        return None, 0.0
    nx = (sx0 + max_loc[0]) / float(tw)
    ny = (sy0 + max_loc[1]) / float(th)
    return _clamp_box(nx, ny, tpl_w / float(tw), tpl_h / float(th)), float(max_val)


def track_boxes(path, order, times, cuts, selected, segmenter, detection_cls):
    """Track non-COCO object user marks across sampled frames without crossing shot cuts.

    Returns (chosen, seeds_dict) using synthetic label=-1 Detection objects so the
    rest of track_edit.py can run SAM 2 segmentation and bystander separation unchanged.
    """
    n = len(order)
    order_pos = {frame_idx: idx for idx, frame_idx in enumerate(order)}
    capture = cv.VideoCapture(str(path))
    thumbs = [None] * n
    full_seeds = {}
    width = height = 0
    try:
        for frame_idx in range(max(order) + 1):
            if not capture.grab():
                raise ValueError("short clip")
            idx = order_pos.get(frame_idx)
            if idx is None:
                continue
            ok, frame = capture.retrieve()
            if not ok:
                raise ValueError("bad frame")
            if width == 0:
                height, width = frame.shape[:2]
            scale = min(1.0, 480.0 / max(width, height))
            thumbs[idx] = cv.resize(
                frame,
                (max(16, int(round(width * scale))), max(16, int(round(height * scale)))),
                interpolation=cv.INTER_AREA,
            )
            if frame_idx in selected:
                full_seeds[idx] = frame
    finally:
        capture.release()

    if width == 0 or height == 0:
        return None, None

    seed_boxes = {}
    chosen = [None] * n
    seeds = {}
    for frame_idx, (_, u, v, a, b) in sorted(selected.items()):
        idx = order_pos[frame_idx]
        frame = full_seeds[idx]
        snapped = _snap_box_with_segmenter(segmenter, frame, (u, v, a, b))
        det = detection_cls(frame, -1, 1.0, _px_rect(snapped, width, height))
        seed_boxes[idx] = snapped
        chosen[idx] = det
        seeds[idx] = det

    # Reject obviously inconsistent multi-seed selections (e.g. gift box vs water bottle).
    ordered_seed_ids = sorted(seeds)
    for idx_a, s_a in enumerate(ordered_seed_ids):
        for s_b in ordered_seed_ids[idx_a + 1:]:
            if chosen[s_a].difference(chosen[s_b]) > 58:
                return "conflict", None

    # Partition sampled indices into contiguous shot runs bounded by cuts.
    boundaries = sorted({0, *(c for c in cuts if 0 < c < n), n})
    for left, right in zip(boundaries, boundaries[1:]):
        shot_seeds = sorted(i for i in seed_boxes if left <= i < right)
        if not shot_seeds:
            continue

        # Interpolate + refine between consecutive seeds inside the same shot.
        # Fail closed (leave chosen[j] = None) whenever matching collapses or drifts.
        for s_a, s_b in zip(shot_seeds, shot_seeds[1:]):
            box_a, box_b = seed_boxes[s_a], seed_boxes[s_b]
            anchor_a, anchor_b = chosen[s_a], chosen[s_b]
            ax0, ay0, ax1, ay1 = _px_rect(box_a, thumbs[s_a].shape[1], thumbs[s_a].shape[0])
            bx0, by0, bx1, by1 = _px_rect(box_b, thumbs[s_b].shape[1], thumbs[s_b].shape[0])
            tpl_a = thumbs[s_a][ay0:ay1, ax0:ax1]
            tpl_b = thumbs[s_b][by0:by1, bx0:bx1]
            prev_box = box_a
            prev_rejected = False
            for j in range(s_a + 1, s_b):
                alpha = (j - s_a) / float(s_b - s_a)
                prior = [box_a[k] * (1.0 - alpha) + box_b[k] * alpha for k in range(4)]
                seed_tpl = tpl_b if alpha > 0.5 else tpl_a
                cand, score = _track_step(
                    None if prev_rejected else thumbs[j - 1],
                    thumbs[j],
                    prev_box,
                    prior_box=prior,
                    search_pad=0.35,
                    seed_tpl=seed_tpl,
                )
                if cand is None or score < 0.35:
                    prev_box = _clamp_box(*prior)
                    prev_rejected = True
                    continue
                det = detection_cls(thumbs[j], -1, score, _px_rect(cand, thumbs[j].shape[1], thumbs[j].shape[0]))
                if min(det.difference(anchor_a), det.difference(anchor_b)) > 65:
                    prev_box = _clamp_box(*prior)
                    prev_rejected = True
                    continue
                chosen[j] = det
                prev_box = cand
                prev_rejected = False

        # Extrapolate backward before first seed in shot.
        first = shot_seeds[0]
        anchor = chosen[first]
        fx0, fy0, fx1, fy1 = _px_rect(seed_boxes[first], thumbs[first].shape[1], thumbs[first].shape[0])
        first_tpl = thumbs[first][fy0:fy1, fx0:fx1]
        prev_box = seed_boxes[first]
        for j in range(first - 1, left - 1, -1):
            cand, score = _track_step(
                thumbs[j + 1], thumbs[j], prev_box, prior_box=None, search_pad=0.45, seed_tpl=first_tpl
            )
            if cand is None or score < 0.42:
                break
            det = detection_cls(thumbs[j], -1, score, _px_rect(cand, thumbs[j].shape[1], thumbs[j].shape[0]))
            if det.difference(anchor) > 52:
                break
            chosen[j] = det
            prev_box = cand

        # Extrapolate forward after last seed in shot.
        last = shot_seeds[-1]
        anchor = chosen[last]
        lx0, ly0, lx1, ly1 = _px_rect(seed_boxes[last], thumbs[last].shape[1], thumbs[last].shape[0])
        last_tpl = thumbs[last][ly0:ly1, lx0:lx1]
        prev_box = seed_boxes[last]
        for j in range(last + 1, right):
            cand, score = _track_step(
                thumbs[j - 1], thumbs[j], prev_box, prior_box=None, search_pad=0.45, seed_tpl=last_tpl
            )
            if cand is None or score < 0.42:
                break
            det = detection_cls(thumbs[j], -1, score, _px_rect(cand, thumbs[j].shape[1], thumbs[j].shape[0]))
            if det.difference(anchor) > 52:
                break
            chosen[j] = det
            prev_box = cand

    return chosen, seeds
