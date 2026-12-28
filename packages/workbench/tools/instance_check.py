"""Check only the selected track against the target. Compare other detections to the source."""
import cv2 as cv
import numpy as np

from edit_regions import number, single_target
from subject_masks import decode
from subject_identity import verify


def bounds(box, shape):
    x, y, w, h = box
    rows, cols = shape[:2]
    return (slice(round(y*rows), round((y+h)*rows)), slice(round(x*cols), round((x+w)*cols)))


def target_crop(regions, role):
    image, candidates = regions.image, regions.objects
    if not candidates:
        # A tightly cropped product can touch all four image borders.
        pad = round(max(image.shape[:2]) * .5)
        image = cv.copyMakeBorder(image, pad, pad, pad, pad, cv.BORDER_CONSTANT, value=(114, 114, 114))
        candidates = regions.detect(image)
    if role == "object":
        # Class-local NMS sometimes reports both car and truck for one vehicle.
        rows = [(k, p, (x, y, r-x, d-y)) for k, p, (x, y, r, d) in candidates if k]
        keep = cv.dnn.NMSBoxes([r[2] for r in rows], [r[1] for r in rows], 0., .83)
        candidates = [(k, p, (x, y, x+w, y+h)) for k, p, (x, y, w, h) in (rows[i] for i in keep)]
    target = single_target(candidates, role, "any")
    if target:
        (x, y, r, d), _ = target
        return image[y:d, x:r]
    return None


def motion_axis(path):
    delta = path[-1]-path[0]
    axis = int(np.argmax(abs(delta)))
    travel = np.abs(np.diff(path[:, axis])).sum()
    if abs(delta[axis]) < max(.09, 2*abs(delta[1-axis]), .8*travel):
        return None
    return (("left", "right"), ("up", "down"))[axis][int(delta[axis] > 0)]


def measured_directions(detect, label, samples):
    """Measure the output independently when global motion is ambiguous."""
    if len(samples) < 7:
        return None
    source, result = [], []
    for i in np.linspace(0, len(samples)-1, 7, dtype=int):
        (x, y, w, h), frame = samples[i]
        rows, cols = frame.shape[:2]
        candidates = []
        for kind, confidence, rect in detect(frame):
            if kind != label or confidence < .38:
                continue
            l, t, r, b = np.array(rect) / [cols, rows, cols, rows]
            area = max(0, min(x+w,r)-max(x,l)) * max(0, min(y+h,b)-max(y,t))
            iou = area / (w*h+(r-l)*(b-t)-area)
            if iou > .25:
                candidates.append((iou, ((l+r)/2, (t+b)/2)))
        if len(candidates) != 1 or candidates[0][0] < .5:
            return None
        source.append((x+w/2, y+h/2))
        result.append(candidates[0][1])
    directions = tuple(motion_axis(np.array(path)) for path in (source, result))
    return directions if all(directions) else None


def part_residual(target, point, roi, pixels, original, edited):
    """Verify the actual replacement texture, not just co-motion or proximity."""
    if target is None or pixels.sum() < 12:
        return None
    y,x = roi
    top,left = bounds(point["box"], edited.shape)
    w,h = left.stop-left.start, top.stop-top.start
    if w < 1 or h < 1:
        return None
    # Register local context to the target image, within a small spatial
    # tolerance. A flat, isolated or unrelated patch cannot establish ownership.
    ref = cv.resize(target, (w,h), interpolation=cv.INTER_AREA)
    pad = max(3,min(12,max(x.stop-x.start,y.stop-y.start)//2))
    a,b = max(top.start,y.start-pad),max(left.start,x.start-pad)
    sample = edited[a:min(top.stop,y.stop+pad),b:min(left.stop,x.stop+pad)]
    if sample.size < 3*48 or np.std(cv.cvtColor(sample,cv.COLOR_BGR2GRAY)) < 10:
        return None
    _,score,_,(u,v) = cv.minMaxLoc(cv.matchTemplate(ref,sample,cv.TM_CCOEFF_NORMED))
    if score < .85 or abs(u-b+left.start) > w*.1 or abs(v-a+top.start) > h*.1:
        return None
    u += x.start-b
    v += y.start-a
    if u < 0 or v < 0 or u+x.stop-x.start > w or v+y.stop-y.start > h:
        return None
    patch = ref[v:v+y.stop-y.start,u:u+x.stop-x.start]
    before,after = [cv.absdiff(frame[roi],patch).mean(axis=2)[pixels] for frame in (original,edited)]
    if after.mean() > 16 or before.mean()-after.mean() < 16:
        return None
    return (after > 32).mean()


def inspect_track(regions, track, window, reference, output, motion=None, *, detail=None, portrait=None):
    start, end = (window["reference"][k] for k in ("from", "to"))
    a, b = (window["other"][k] for k in ("from", "to"))
    points = [p for p in track["points"] if start - 1e-6 <= p["t"] < end - 1e-6]
    role = window["edit"]["target"]
    segmented = bool(track.get("segmentation"))
    target = target_crop(regions, role)
    collateral = enclosed = outside = None
    others = tracked = attributed = 0
    pairs, changes, identity_pairs = [], [], []
    samples, times = [], []
    for point in points:
        if not point["box"] or not reference or not output:
            continue
        t, original = min(reference, key=lambda row: abs(row[0]-point["t"]))
        u = a+(t-start)*(b-a)/(end-start)
        out_time, edited = min(output, key=lambda row: abs(row[0]-u))
        # Never apply a moving box to a neighbouring motion sample. A missing
        # pair counts as interrupted evidence and requires human review.
        if abs(t-point["t"]) > 1e-5 or abs(out_time-u) > .025:
            continue
        if detail is not None and point.get("protected") and abs(t-out_time) <= 1e-5:
            detail.samples[t] = (original,edited)
        if edited.shape != original.shape:
            edited = cv.resize(edited, (original.shape[1], original.shape[0]))
        # Ignore small changes from scaling, video compression and edge ringing.
        delta = cv.absdiff(original, edited).mean(axis=2) > 32
        scope = np.zeros(delta.shape, dtype=np.uint8)
        protected = np.zeros_like(delta)
        if segmented:
            scope = cv.resize(decode(point["mask"]), delta.shape[::-1], interpolation=cv.INTER_NEAREST)
            if point.get("protected"):
                protected = cv.resize(decode(point["protected"]), delta.shape[::-1],
                                      interpolation=cv.INTER_NEAREST) != 0
        else:
            scope[bounds(point["box"], original.shape)] = 1
        exterior = cv.dilate(scope, np.ones((5, 5), np.uint8)) == 0
        core = cv.erode(protected.astype(np.uint8), np.ones((3, 3), np.uint8)) != 0 if segmented else None
        others = max(others, len(point["others"]))
        for index, box in enumerate(point["others"]):
            roi = bounds(box, original.shape)
            if segmented and (index in point.get("embedded", []) or index in point.get("contested", [])):
                # A changing target may contain a changing passenger. Even
                # ambiguous joint changes must be reviewed independently.
                y, x = roi
                pad = max(3, x.stop-x.start, y.stop-y.start)
                ring = (slice(max(0,y.start-pad),y.stop+pad), slice(max(0,x.start-pad),x.stop+pad))
                around = scope.copy()
                around[roi] = 0
                context = delta[ring][around[ring] != 0]
                together = context.size >= 48 and context.mean() > .35
                disputed = index in point.get("contested", [])
                # An isolated edit to the neighbour remains independent
                # damage even when two source masks overlap.
                # A large conflict may leave fewer than 48 independent
                # target pixels. Such frames cannot prove ownership.
                sparse = scope.sum() < 48 and context.size and context.mean() > .35
                if together or (disputed and (sparse or context.sum() >= 48)):
                    # Disagreement inside the selected box cannot explain
                    # damage to an independently visible neighbour outside it.
                    # Apply the same two-pixel boundary tolerance as exterior,
                    # including where the protection cut a hole in the mask.
                    top, left = bounds(point["box"], original.shape)
                    remote = exterior[roi].copy()
                    remote[max(0,top.start-2-y.start):max(0,top.stop+2-y.start),
                           max(0,left.start-2-x.start):max(0,left.stop+2-x.start)] = False
                    other_core = remote & core[roi]
                    if other_core.sum() >= 16:
                        collateral = max(collateral or 0., delta[roi][other_core].mean())
                    if remote.sum() >= max(25, remote.size*.25):
                        collateral = max(collateral or 0., delta[roi][remote].mean())
                    # Match the independent check below: resampling a binary
                    # plane into YUV can blend pixels along the outer edge.
                    pixels = core[roi] if core[roi].any() else protected[roi]
                    damage = delta[roi][pixels] if pixels.any() else delta[roi]
                    if damage.size:
                        residual = None
                        if (together and point.get("temporal") and index in point.get("parts", [])
                                and index in point.get("embedded", []) and index in point.get("contested", [])):
                            residual = part_residual(target, point, roi, pixels, original, edited)
                        if residual is not None:
                            attributed += 1
                        enclosed = max(enclosed or 0., damage.mean() if residual is None else residual)
                        if disputed and residual is None:
                            # Do not let contradictory masks silently hide damage.
                            # Unattributable change has to go to human review.
                            visible = exterior[roi]
                            if index not in point.get("embedded", []) and protected[roi].any():
                                local = cv.erode(protected[roi].astype(np.uint8), np.ones((3,3),np.uint8)) != 0
                                check = local if local.sum() >= 16 else protected[roi]
                                enclosed = max(enclosed, delta[roi][check].mean())
                            if visible.sum() >= max(25, visible.size*.25):
                                enclosed = max(enclosed, delta[roi][visible].mean())
                    continue
            if not segmented:
                protected[roi] = True
            # A box can contain both the intended edit and a bystander.
            # Only count pixels independently attributable to the latter.
            visible = exterior[roi]
            if segmented and protected[roi].any():
                # Distinguish a separately segmented occluder from pixels
                # belonging to the selected subject in the same rectangle.
                # Do not erode a narrow subject across its detection boundary.
                local = cv.erode(protected[roi].astype(np.uint8), np.ones((3, 3), np.uint8)) != 0
                if local.sum() >= 16:
                    collateral = max(collateral or 0., delta[roi][local].mean())
                else:
                    # A different, intact neighbour cannot verify this sliver.
                    fraction = delta[roi][protected[roi]].mean()
                    if detail is not None and fraction and abs(t-out_time) <= 1e-5:
                        from protection_detail import MAX_PIXELS
                        if protected[roi].sum() <= MAX_PIXELS:
                            selected = np.zeros_like(protected)
                            selected[roi] = protected[roi]
                            fraction = detail.check(t, original, edited, selected, int(delta[selected].sum()),
                                                    tracking=True)
                    enclosed = max(enclosed or 0., fraction)
            if visible.sum() >= max(25, visible.size * .25):
                collateral = max(collateral or 0., delta[roi][visible].mean())
            elif not segmented and visible.size >= 25 and scope[roi].all():
                # The mask protects this entire rectangle, but the detector
                # cannot separate e.g. a passenger from the car window.
                enclosed = max(enclosed or 0., delta[roi].mean())
        roi = bounds(point["box"], original.shape)
        tracked += 1
        visible = (scope[roi] != 0) & ~protected[roi] if segmented else ~protected[roi]
        if (visible.sum() >= 48 if segmented else visible.size >= 64 and visible.mean() >= .35):
            views = [f[roi].copy() for f in (original, edited)]
            if segmented and target is not None:
                identity_pairs.append((original[roi], edited[roi], visible))
                # Compare before/after to a reference with the exact same
                # visible support. Neutral padding should not decide identity.
                views.append(cv.resize(target, visible.shape[::-1], interpolation=cv.INTER_AREA))
            for crop in views:
                crop[~visible] = (104, 117, 123)
            pairs.append(views)
            if portrait is not None:
                # Unchanged clothing should not dilute evidence of a face edit.
                times.append((t, out_time))
                visible = visible.copy()
                visible[round(.4*len(visible)):] = False
            changes.append(delta[roi][visible].mean() if visible.sum() >= 12 else 0.)
            if motion is not None:
                samples.append((point["box"], edited))
        if exterior.any():
            outside = max(outside or 0., delta[exterior].mean())

    if (motion is not None and segmented and track["label"] >= 0 and len(samples) == len(points)
            and not any(p.get("cut") or "reidentified" in p for p in points)):
        directions = measured_directions(regions.detect, track["label"], samples)
        if directions:
            motion.extend(directions)
    n = min(len(pairs), 10)
    before = after = improved = 0.
    detail = {"portrait": portrait.report(times)} if portrait is not None else {}
    if role == "object" and target is not None and points:
        th, tw = target.shape[:2]
        if th > 0 and tw > 0:
            ref_ar = tw / float(th)
            drifts = []
            for p in points:
                box = p.get("box")
                if not box or len(box) != 4:
                    continue
                _, _, bw, bh = box
                if bw > 1e-4 and bh > 1e-4 and reference:
                    fh, fw = reference[0][1].shape[:2]
                    out_ar = (bw * fw) / float(bh * fh)
                    drifts.append(abs(out_ar - ref_ar) / max(ref_ar, 1e-6))
            if drifts:
                # No local OCR is executed here; report available=False honestly while keeping measured aspectDrift.
                detail["product"] = dict(
                    available=False,
                    matchedRatio=0.0,
                    missingKeywords=[],
                    aspectDrift=number(float(np.median(drifts))),
                )
    if target is not None and n:
        indices = np.linspace(0, len(pairs)-1, n, dtype=int)
        if segmented:
            detail["identity"] = verify([identity_pairs[i] for i in indices], target)
        selected = [f for i in indices for f in pairs[i]]
        vectors = np.concatenate([regions.encode(selected[i:i+10]) for i in range(0, len(selected), 10)])
        if segmented:
            triplets = vectors.reshape(n, 3, -1)
            scores = (triplets[:, :2] * triplets[:, 2:]).sum(axis=2)
        else:
            scores = vectors @ regions.encode([target])[0]
        pre, post = np.clip(scores.reshape(n, 2), 0, 1).T
        before, after = np.median(pre), np.median(post)
        improved = (post > pre+.01).mean()
    return dict(total=len(points), tracked=tracked, samples=n, targetFound=target is not None,
                **detail, **(dict(segmentation=track["segmentation"], reidentified=sum("reidentified" in p for p in points),
                        recovered=sum(bool(p.get("recovered")) for p in points),
                        attributed=attributed)
                   if segmented else {}),
                before=number(before), after=number(after), improved=number(improved),
                changed=number(np.median(changes)) if changes else 0., others=others,
                collateral=number(collateral) if collateral is not None else None,
                enclosed=number(enclosed) if enclosed is not None else None,
                outside=number(outside) if outside is not None else None,
                interrupted=len(pairs) < tracked or any(max(i, j) <= .02 for i, j in zip(changes, changes[1:])))
