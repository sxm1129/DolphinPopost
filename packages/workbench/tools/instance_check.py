"""Check only the selected track against the target. Compare other detections to the source."""
import cv2 as cv
import numpy as np

from edit_regions import number, single_target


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


def inspect_track(regions, track, window, reference, output):
    start, end = (window["reference"][k] for k in ("from", "to"))
    a, b = (window["other"][k] for k in ("from", "to"))
    points = [p for p in track["points"] if start - 1e-6 <= p["t"] < end - 1e-6]
    role = window["edit"]["target"]
    target = target_crop(regions, role)
    collateral = enclosed = outside = None
    others = tracked = 0
    pairs, changes = [], []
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
        if edited.shape != original.shape:
            edited = cv.resize(edited, (original.shape[1], original.shape[0]))
        # Ignore small changes from scaling, video compression and edge ringing.
        delta = cv.absdiff(original, edited).mean(axis=2) > 32
        scope = np.zeros(delta.shape, dtype=np.uint8)
        scope[bounds(point["box"], original.shape)] = 1
        exterior = cv.dilate(scope, np.ones((5, 5), np.uint8)) == 0
        protected = np.zeros_like(delta)
        others = max(others, len(point["others"]))
        for box in point["others"]:
            roi = bounds(box, original.shape)
            protected[roi] = True
            # A box can contain both the intended edit and a bystander.
            # Only count pixels independently attributable to the latter.
            visible = exterior[roi]
            if visible.sum() >= max(25, visible.size * .25):
                collateral = max(collateral or 0., delta[roi][visible].mean())
            elif visible.size >= 25 and scope[roi].all():
                # The mask protects this entire rectangle, but the detector
                # cannot separate e.g. a passenger from the car window.
                enclosed = max(enclosed or 0., delta[roi].mean())
        roi = bounds(point["box"], original.shape)
        tracked += 1
        visible = ~protected[roi]
        if visible.size >= 64 and visible.mean() >= .35:
            views = [f[roi].copy() for f in (original, edited)]
            for crop in views:
                crop[~visible] = (104, 117, 123)
            pairs.append(views)
            changes.append(delta[roi][visible].mean())
        if exterior.any():
            outside = max(outside or 0., delta[exterior].mean())

    n = min(len(pairs), 10)
    before = after = improved = 0.
    if target is not None and n:
        features = regions.encode([target])[0]
        selected = [f for i in np.linspace(0, len(pairs)-1, n, dtype=int) for f in pairs[i]]
        scores = np.concatenate([regions.encode(selected[i:i+10]) for i in range(0, 2*n, 10)]) @ features
        pre, post = np.clip(scores.reshape(n, 2), 0, 1).T
        before, after = np.median(pre), np.median(post)
        improved = (post > pre+.01).mean()
    return dict(total=len(points), tracked=tracked, samples=n, targetFound=target is not None,
                before=number(before), after=number(after), improved=number(improved),
                changed=number(np.median(changes)) if changes else 0., others=others,
                collateral=number(collateral) if collateral is not None else None,
                enclosed=number(enclosed) if enclosed is not None else None,
                outside=number(outside) if outside is not None else None,
                interrupted=len(pairs) < tracked or any(max(i, j) <= .02 for i, j in zip(changes, changes[1:])))
