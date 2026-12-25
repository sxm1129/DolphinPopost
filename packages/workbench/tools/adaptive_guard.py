"""Pair selected source instances with independently segmented return frames."""
import json
from pathlib import Path
import sys

import cv2 as cv
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from edit_regions import Detector, MODEL
from portrait_backdrop import PortraitBackdrop
from portrait_risk import PortraitRisks
from portrait_detail import detail_alpha, finish_rim, refine_strands
from portrait_motion import PortraitMotion, retain_foreground
from portrait_matte import anchors, clean_rim, matte, remove_spill
from subject_masks import WIDTH, HEIGHT, decode, region, Segmenter
from subject_motion import contact, recover_visible, trajectory, translate
from subject_plate import Plate, blend_rim, neighbours, recover, synthesize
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


def observed(frame, point, person, detect, segmenter, offsets=None, frame_id=None, ref=None):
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
    image = cv.resize(frame, (WIDTH, HEIGHT), interpolation=cv.INTER_AREA)
    if offsets is not None:
        delta = (np.array(point["box"])-box)*[WIDTH, HEIGHT, WIDTH, HEIGHT]
        shift = delta[:2] + delta[2:]*[.5, .5 if person else .9]
        # A registered edit can change shape without moving. Align only
        # displaced returns, never a locally edited, already registered plate.
        far = (source | target | excluded) == 0
        if (np.all(np.abs(shift) <= [.16*WIDTH, .16*HEIGHT]) and far.sum() > 200
                and np.mean(cv.absdiff(ref,image).mean(2)[far] < 12) < .72):
            offsets[frame_id] = shift
    gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY)
    return Observation(gray, target, [Layer(0, excluded, 0, 1., True, True)])


def protection(p):
    veto = decode(p["protected"]) if p.get("protected") else np.zeros((HEIGHT, WIDTH), np.uint8)
    for rect in p["others"]:
        # A disjoint box had no prompt in the source. Even for overlapping
        # prompts, never grow behind the unobserved side of another subject.
        if not overlap(rect, p["box"]) or not veto[region(rect)].any():
            veto[region(rect)] = 1
    return veto != 0


def source_plate(scene, frame, point):
    # Two nearby masks may both miss the same limb. Only borrow outside
    # the entire detection, including any mask overhang and other subjects.
    excluded = protection(point).astype(np.uint8) | decode(point["mask"])
    excluded[region(point["box"])] = 1
    return Plate(scene, cv.resize(frame,(WIDTH,HEIGHT),interpolation=cv.INTER_AREA), excluded)


def restore(ref, source, veto, donors, edited, occupied, neural=None, vacancy=None):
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
    base, confirmed = recover(ref, source, veto, donors, holes)
    seeds &= ~confirmed & ~veto
    base[seeds] = edited[seeds]
    holes[seeds | confirmed] = 0
    return blend_rim(ref, synthesize(base, holes, source, veto, confirmed, neural=neural, vacancy=vacancy), source, veto, confirmed)


def compose(ref, edited, source, target, blocked, veto, donors=(), certain=None, neural=None):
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
        patch[:,:,:3] = restore(ref, source, veto, donors, edited, occupied, neural, abandoned)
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


def source_layers(gray, left, right, flow, original):
    """Sample each layer at the output instant instead of freezing two occluders."""
    here = Observation(gray, None, [])
    a, b = [project(here, view, flow) for view in (left,right)]
    reliable = a[0] & b[0]
    # Both temporal directions must place the same visible material here.
    # A single positive occlusion vote always blocks it. Where observations
    # disagree, retain the conservative union of the original two protections.
    clear = reliable & a[1] & b[1]
    kept = (left.layers[0].mask | right.layers[0].mask) != 0
    veto = (kept & ~clear) | (a[0] & a[2][0][1]) | (b[0] & b[2][0][1])
    mask = (original | clear) & ~veto & ~(reliable & ~a[1] & ~b[1])
    return mask, veto


def source_view(plate, point):
    return Observation(cv.cvtColor(plate.image,cv.COLOR_BGR2GRAY), decode(point["mask"]),
                       [Layer(0,protection(point).astype(np.uint8),0,1.,True,True)])


def at_boundary(frame, plate, point, label, detect, segmenter, flow):
    """Fresh measurements, never interpolate a missing detection or a cut."""
    a,b = np.hsplit(frame,2)
    anchor = source_view(plate, point)
    gray = cv.cvtColor(cv.resize(a,(WIDTH,HEIGHT),interpolation=cv.INTER_AREA),cv.COLOR_BGR2GRAY)
    found = recover_visible(gray, [(point,anchor)], flow)
    if found is None:
        return None
    visible, veto = found
    rows = [Detection(a, *d) for d in detect(a)]
    current = select(rows, label == 0, point["box"])
    if (not isinstance(current,Detection) or current.label != label or current.confidence < .5
            or affinity(current.box,point["box"]) < .65
            or any(affinity(current.box,r) >= .9*affinity(current.box,point["box"]) for r in point["others"])):
        return None
    others = protected(rows,current)
    target,layers = segmenter.measure(a,current.box,others)
    planes = Segmenter.planes(current.box,target,[m for _,m,_ in layers])
    if not planes:
        return None
    fresh = dict(box=current.box, others=others, **planes)
    veto |= protection(fresh)
    source = visible & (decode(planes["mask"]) != 0) & ~veto
    if source.sum() < .5*visible.sum():
        return None
    result = observed(b,fresh,label == 0,detect,segmenter)
    if result:
        return source, veto, result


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
        samples, plates, offsets = {}, {}, {}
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
                samples[i] = None
                if not p["box"] or p.get("cut"):
                    scene += 1
                if p["box"]:
                    plates[i] = source_plate(scene, a, p)
                    samples[i] = observed(b, p, track["label"] == 0, detect, segmenter,
                                          offsets, i, plates[i].image)
    finally:
        capture.release()
    portrait = data.get("portraitEdit") is True
    fine = portrait and data.get("detailAlpha") is True
    if portrait:
        risks = PortraitRisks(data["fps"])
        crossing = PortraitMotion()
        last_view = -2
        stats["protectedFrames"] = 0
        aspect = data["width"]*HEIGHT/(data["height"]*WIDTH)
        heads = anchors(pts, aspect, data["fps"])
        backdrop = PortraitBackdrop(plates, pts, heads, data["fps"], aspect)
    shifts = trajectory(pts, offsets, data["fps"])
    from neural_plate import NeuralPlate
    net = NeuralPlate()
    motion = [[0,0]]*count
    attempts = 0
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
                if i in pts and (pts[i].get("cut") or not pts[i]["box"]):
                    net.reset()
                    if portrait:
                        crossing.reset()
                        risks.reset()
                net.advance(i, data["fps"])
                pixels = np.zeros_like(original) if portrait else original
                patch = np.zeros((HEIGHT, WIDTH, 4), np.uint8)
                lo = max((k for k in samples if k <= i), default=None)
                hi = min((k for k in samples if k >= i), default=None)
                missing = not original.any()
                high = None
                if portrait and missing:
                    # No invented contours over a cut, explicit loss or occlusion.
                    out.write(bytes(WIDTH*HEIGHT*4) if fine else pixels)
                    repair.write(patch)
                    continue
                left, right = samples.get(lo), samples.get(hi)
                # A moving occluder can erase the whole interpolated mask.
                # Re-observe that instant, but never treat a lost sample or
                # a cut as permission to synthesize new foreground.
                paired = (missing and i not in pts and left is not None and right is not None
                          and not pts[hi].get("cut") and hi-lo <= .26*data["fps"])
                if missing and not paired:
                    left = right = None
                    # An explicit loss is final for that frame. At adjacent
                    # unsampled instants only use the visible side of the gap.
                    k = lo if lo in plates else hi if hi in plates and not pts[hi].get("cut") else None
                    if (i not in pts and lo is not None and hi is not None and k is not None
                            and (lo not in plates or hi not in plates or pts[hi].get("cut"))
                            and (not pts[hi].get("cut") or i < data.get("boundaries",{}).get(str(hi),0))
                            and abs(i-k) <= data["fps"]*.125 and attempts < 24):
                        attempts += 1
                        measured = at_boundary(frame, plates[k], pts[k], track["label"], detect, segmenter, flow)
                        if measured:
                            source, veto, left = measured
                            right, lo, hi = left, k, k
                if left and right and (lo == hi or not pts[hi].get("cut")):
                    ref, edit = [cv.resize(part, (WIDTH,HEIGHT), interpolation=cv.INTER_AREA)
                                 for part in np.hsplit(frame, 2)]
                    if not missing or paired:
                        source = original != 0
                        if lo == hi:
                            veto = protection(pts[lo])
                        else:
                            source, veto = source_layers(cv.cvtColor(ref,cv.COLOR_BGR2GRAY),
                                                         source_view(plates[lo], pts[lo]),
                                                         source_view(plates[hi], pts[hi]), flow, source)
                            if not missing and not portrait:
                                pixels = source.astype(np.uint8)*255
                    certain = None
                    if lo == hi:
                        target, blocked = left.target != 0, left.layers[0].mask != 0
                    else:
                        target, blocked, certain = transport(edit, left, right, flow)
                    shift = np.zeros(2, int)
                    common = (source & target & ~blocked).sum()
                    if portrait:
                        # No whole-body fallback when the return fails pairing.
                        if lo in heads and hi in heads:
                            view = heads[lo]+(heads[hi]-heads[lo])*(i-lo)/max(1,hi-lo)
                            if np.mean(cv.absdiff(ref, edit).mean(2) < 24) > .56:
                                if last_view != i-1:
                                    crossing.reset()
                                    risks.reset()
                                last_view = i
                                moving = crossing.protect(ref, edit, source, target, veto, view, aspect, data["fps"])
                                pixels = matte(source, target, blocked | veto, view, aspect)
                                if pixels[moving].any():
                                    stats["protectedFrames"] += 1
                                retain_foreground(pixels, moving)
                                exclusion = blocked | veto
                                veto = veto | moving
                                stats["repaired"] += clean_rim(ref, edit, pixels, patch, source, target, blocked, veto)
                                stats["repaired"] += remove_spill(ref, edit, source, target, view, aspect, pixels, patch, blocked | veto)
                                stats["repaired"] += refine_strands(ref, edit, pixels, patch, source, target, veto, view, aspect)
                                stats["repaired"] += backdrop.recover(i, lo, hi, frame, edit, source, target,
                                                                      veto, blocked, moving, view, pixels, patch)
                                stats["repaired"] += finish_rim(ref, edit, pixels, patch, source, target, blocked, veto)
                                risks.observe(i, ref, edit, source, target, exclusion, moving, view, aspect, pixels, patch, frame)
                                if fine:
                                    high = detail_alpha(pixels, frame[:, frame.shape[1]//2:], exclusion)
                        if pixels.any():
                            stats["adapted"] += 1
                            stats["expanded"] += int(((pixels != 0) & ~source).sum())
                        else:
                            stats["vetoed"] += 1
                    elif not source.any():
                        # Both projections can find a complete occlusion that
                        # was absent in the linearly interpolated source mask.
                        stats["vetoed"] += 1
                    elif missing and common >= .2*source.sum():
                        # A recovery authorizes only the measured intersection,
                        # never expansion or background synthesis.
                        pixels = (source & target & ~blocked).astype(np.uint8)*255
                        stats["adapted"] += 1
                    elif not missing and common >= .2*source.sum():
                        delta = contact(ref, edit, source, veto)
                        if delta is None and lo in shifts and hi in shifts:
                            delta = shifts[lo]+(shifts[hi]-shifts[lo])*(i-lo)/max(1,hi-lo)
                        if delta is not None and np.any(np.rint(delta)):
                            moved = translate(np.rint(delta), edit, target, blocked, certain,
                                              data.get("width",WIDTH),data.get("height",HEIGHT))
                            if (source & moved[1] & ~moved[2]).sum() >= common:
                                shift = np.rint(delta).astype(int)
                                edit,target,blocked,certain = moved
                        motion[i] = shift.tolist()
                        donors = neighbours(plates, lo, i, data["fps"])
                        pixels, patch, added, fixed = compose(ref, edit, source, target, blocked, veto, donors, certain, net)
                        stats["adapted"] += 1
                        stats["expanded"] += added
                        stats["repaired"] += fixed
                    elif not missing:
                        pixels = (source & ~blocked).astype(np.uint8)*255
                        if not np.array_equal(pixels, original):
                            stats["vetoed"] += 1
                if fine:
                    out.write(high if high is not None else bytes(WIDTH*HEIGHT*4))
                else:
                    out.write(pixels)
                repair.write(patch)
    finally:
        capture.release()
    if portrait:
        stats["risks"] = risks.peaks()
    if net.calls:
        stats.update(neural=net.calls, generated=net.accepted, reused=net.reused)
    if any(x or y for x,y in motion):
        stats["motion"] = motion
    print(json.dumps(stats))


def _load_detector():
    if not MODEL.is_file():
        return None
    try:
        return Detector()
    except (OSError, cv.error):
        return None


if __name__ == "__main__":
    run(_load_detector(), Segmenter())
