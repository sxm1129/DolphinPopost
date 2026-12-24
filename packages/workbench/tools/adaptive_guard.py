"""Pair selected source instances with independently segmented return frames."""
import json
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from edit_regions import Detector, MODEL
from subject_masks import WIDTH, HEIGHT, decode, region, Segmenter
from subject_time import Observation, Layer, project
from track_edit import Detection, select, protected, overlap, area


def affinity(a, b):
    return overlap(a, b) / np.sqrt(area(a)*area(b))


def associate(frame, point, person, detect):
    rows = [Detection(frame, *d) for d in detect(frame)]
    candidate = select(rows, person, point["box"])
    if not isinstance(candidate, Detection) or candidate.confidence < .4:
        return None
    score = affinity(candidate.box, point["box"])
    # The return must also select this source, not a nearby rival. Do not
    # require the old object class: a replacement may belong to a new one.
    if score < .55 or any(affinity(candidate.box, r) >= .9*score for r in point["others"]):
        return None
    return candidate.box, protected(rows, candidate)


def observed(frame, point, person, detect, segmenter):
    if not point["box"]:
        return None
    pair = associate(frame, point, person, detect)
    if not pair:
        return None
    box, others = pair
    target, layers = segmenter.measure(frame, box, others)
    excluded = np.zeros_like(target)
    for _, mask, _ in layers:
        excluded |= mask
    # SAM prompts only intersecting boxes. A disjoint bystander can still
    # occupy the old silhouette or contaminate a background repair.
    measured = {index for index, _, _ in layers}
    for index, rect in enumerate(others):
        if index not in measured:
            excluded[region(rect)] = 1
    target &= 1-excluded
    source = decode(point["mask"])
    common = (source & target).sum()
    if common < max(12, .3*np.sqrt(source.sum()*target.sum())) or not .32 <= target.sum()/source.sum() <= 2.8:
        return None
    gray = cv.cvtColor(cv.resize(frame, (WIDTH, HEIGHT), interpolation=cv.INTER_AREA), cv.COLOR_BGR2GRAY)
    return Observation(gray, target, [Layer(0, excluded, 0, 1., True, True)])


def protection(p):
    veto = decode(p["protected"]) if p.get("protected") else np.zeros((HEIGHT, WIDTH), np.uint8)
    for rect in p["others"]:
        # A disjoint box had no prompt in the source. Even for overlapping
        # prompts, never grow behind the unobserved side of another subject.
        if not overlap(rect, p["box"]) or not veto[region(rect)].any():
            veto[region(rect)] = 1
    return veto != 0


def restore(ref, source, veto, donors, edited, occupied):
    """Borrow background only where two source observations agree after camera motion."""
    kernel = np.ones((5, 5), np.uint8)
    holes = cv.dilate(source.astype(np.uint8), kernel)
    # An unregistered plate can still supply small, flat patches (sky,
    # pavement). Reject texture, occluders and colours unsupported by the
    # local source background. This stops shadows bleeding across wide gaps.
    visible = (holes == 0) & ~veto
    weight = visible.astype(np.float32)
    support = cv.blur(weight, (41,41))
    mean = cv.blur(ref*weight[:,:,None], (41,41))/np.maximum(support[:,:,None], .001)
    near = cv.dilate(occupied.astype(np.uint8), kernel) != 0
    flat = (cv.dilate(edited, kernel)-cv.erode(edited, kernel)).max(2) < 25
    seeds = source & ~near & flat & (support > .1) & (np.abs(mean-edited).max(2) < 28)
    base = ref.copy()
    base[seeds] = edited[seeds]
    holes[seeds] = 0
    clean = cv.inpaint(base, holes, 3, cv.INPAINT_NS)
    if len(donors) < 2:
        return clean
    gray = cv.cvtColor(ref, cv.COLOR_BGR2GRAY)
    corners = cv.goodFeaturesToTrack(gray, 180, .01, 5, mask=visible.astype(np.uint8))
    if corners is None or len(corners) < 12:
        return clean
    plates = []
    for image, excluded in donors:
        points, ok, err = cv.calcOpticalFlowPyrLK(gray, cv.cvtColor(image,cv.COLOR_BGR2GRAY), corners, None)
        good = (ok[:,0] != 0) & (err[:,0] < 14)
        if good.sum() < 10:
            continue
        matrix, fit = cv.estimateAffinePartial2D(points[good], corners[good], ransacReprojThreshold=1.5)
        if matrix is None or fit.sum() < max(9, good.sum()*.55):
            continue
        plate = cv.warpAffine(image, matrix, (WIDTH,HEIGHT))
        available = cv.warpAffine(1-cv.dilate(excluded, kernel), matrix, (WIDTH,HEIGHT), flags=cv.INTER_NEAREST)
        support = visible & (available != 0)
        if support.sum() < 200 or np.median(cv.absdiff(ref,plate)[support]) > 12:
            continue
        for prev, valid in plates:
            agree = np.max(cv.absdiff(prev, plate),2) <= 14
            use = source & agree & valid & (available != 0)
            clean[use] = cv.addWeighted(prev, .5, plate, .5, 0)[use]
        plates.append((plate, available != 0))
    return clean


def compose(ref, edited, source, target, blocked, veto, donors=(), certain=None):
    # A continuous spatial budget limits an erroneous return mask even when
    # its main component overlaps the source well.
    radius = np.clip(np.sqrt(source.sum())*.32, 3, 36)
    distance = cv.distanceTransform((~source).astype(np.uint8), cv.DIST_L2, 3)
    target = target & ~blocked
    permitted = target & (distance <= radius) & (~veto | source)
    _, labels = cv.connectedComponents(permitted.astype(np.uint8))
    attached = np.unique(labels[permitted & source])
    extra = permitted & ~source & np.isin(labels, attached)
    abandoned = source & ~target
    if certain is not None:
        # Unknown motion keeps the source guard. It cannot connect two
        # components of the return or authorize background repair.
        abandoned &= certain | blocked
    patch = np.zeros((*source.shape, 4), np.uint8)
    delta = cv.absdiff(ref, edited).mean(2)
    far = (distance > radius) & ~veto
    aligned = far.sum() > 200 and np.mean(delta[far] < 12) > .72
    # For registered plates, the returned background already fills the
    # vacancy. Only extend into connected, actually changed target pixels.
    if aligned:
        extra &= delta > 15
        abandoned &= blocked & (delta > 15)
    else:
        # A changed background makes the outermost segmentation pixels
        # unreliable. Do not pull in the return's fringe around a new limb.
        extra &= cv.erode(target.astype(np.uint8), np.ones((3,3),np.uint8)) != 0
    # Unrelated scenery (or a generated bystander) in the old silhouette
    # cannot be trusted. Reconstruct only the vacated strip from source context.
    if abandoned.any():
        occupied = target | blocked
        if certain is not None:
            occupied |= ~certain
        patch[:,:,:3] = restore(ref, source, veto, donors, edited, occupied)
        patch[:,:,3] = abandoned.astype(np.uint8)*255
        if not aligned:
            # Feather only the immediate source rim. No returned foreground
            # is allowed to cross a protection plane, even by one pixel.
            edge = cv.dilate(abandoned.astype(np.uint8), np.ones((3,3),np.uint8)) != 0
            patch[edge & ~source & ~target & ~veto & ~blocked,3] = 160
    return ((source & ~abandoned & ~blocked) | extra).astype(np.uint8)*255, patch, int(extra.sum()), int(abandoned.sum())


def transport(image, left, right, flow):
    here = Observation(cv.cvtColor(image, cv.COLOR_BGR2GRAY), None, [])
    a, b = (project(here, side, flow) for side in (left, right))
    # Disagreement is not proof of empty background.
    visible = a[0] & b[0]
    blocked = a[2][0][1] | b[2][0][1]
    agreed = a[1] == b[1]
    # At a disocclusion only one direction can be valid. Never overrule
    # conflicting valid measurements.
    one = a[0] ^ b[0]
    foreground = (a[0] & a[1]) | (b[0] & b[1])
    return foreground & (agreed | one), blocked, (visible & agreed) | one


def run(detect, segmenter):
    root = Path(sys.argv[1])
    data = json.load(sys.stdin)
    track, count = data["track"], data["frames"]
    stats = dict(adapted=0, expanded=0, repaired=0, vetoed=0)
    pts = {round(p["t"]*data["fps"]): p for p in track["points"]}
    if not detect or not segmenter or segmenter.kind != track["segmentation"] or len(pts) != len(track["points"]):
        print(json.dumps(stats))
        return
    cv.setNumThreads(2)
    flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_FAST)
    capture = cv.VideoCapture(str(root/"pair.mkv"))
    try:
        samples, plates = {}, {}
        scene = 0
        for i in range(count):
            if not capture.grab():
                raise ValueError("short frame pair")
            if i in pts:
                ok, frame = capture.retrieve()
                if not ok:
                    raise ValueError("invalid frame pair")
                p = pts[i]
                a,b = np.hsplit(frame,2)
                samples[i] = observed(b, p, track["label"] == 0, detect, segmenter)
                if not p["box"] or p.get("cut"):
                    scene += 1
                if p["box"]:
                    excluded = protection(p).astype(np.uint8)
                    excluded[region(p["box"])] = 1
                    plates[i] = scene, cv.resize(a,(WIDTH,HEIGHT),interpolation=cv.INTER_AREA), excluded
    finally:
        capture.release()
    # Decode sequentially on both passes. No random seeking, no frame cache
    # proportional to the resolution or duration of the user's video.
    capture = cv.VideoCapture(str(root/"pair.mkv"))
    try:
        with (root/"source.gray").open("rb") as masks, (root/"blend.gray").open("xb") as out, (root/"repair.bgra").open("xb") as repair:
            for i in range(count):
                ok, frame = capture.read()
                if not ok:
                    raise ValueError("short frame pair")
                original = np.frombuffer(masks.read(WIDTH*HEIGHT), np.uint8).reshape(HEIGHT,WIDTH)
                pixels = original
                patch = np.zeros((HEIGHT, WIDTH, 4), np.uint8)
                lo = max((k for k in samples if k <= i), default=None)
                hi = min((k for k in samples if k >= i), default=None)
                left, right = samples.get(lo), samples.get(hi)
                if original.any() and left and right and (lo == hi or not pts[hi].get("cut")):
                    ref, edit = [cv.resize(part, (WIDTH,HEIGHT), interpolation=cv.INTER_AREA)
                                 for part in np.hsplit(frame, 2)]
                    source = original != 0
                    veto = protection(pts[lo]) | protection(pts[hi])
                    certain = None
                    if lo == hi:
                        target, blocked = left.target != 0, left.layers[0].mask != 0
                    else:
                        target, blocked, certain = transport(edit, left, right, flow)
                    if (source & target & ~blocked).sum() >= .2*source.sum():
                        donors = [row[1:] for k,row in plates.items() if row[0] == plates[lo][0]
                                  and .1 <= abs(k-i)/data["fps"] <= .28]
                        pixels, patch, added, fixed = compose(ref, edit, source, target, blocked, veto, donors, certain)
                        stats["adapted"] += 1
                        stats["expanded"] += added
                        stats["repaired"] += fixed
                    elif (source & blocked).any():
                        pixels = original.copy()
                        pixels[blocked] = 0
                        stats["vetoed"] += 1
                out.write(pixels)
                repair.write(patch)
    finally:
        capture.release()
    print(json.dumps(stats))


if __name__ == "__main__":
    run(Detector() if MODEL.is_file() else None, Segmenter())
