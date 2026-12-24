"""Independent scene evidence for a tightly localized, verified subject edit."""
import cv2 as cv
import numpy as np

from instance_check import bounds, target_crop
from subject_identity import matches_target, observe, verify
from subject_masks import decode, region


def source_support(points, time, shape):
    """Move only the source plane; a returned image never defines its exemption."""
    j = next((i for i,p in enumerate(points) if p["t"] >= time-1e-6), None)
    if j is None or time < points[0]["t"]-1e-6:
        return None
    b = points[j]
    a = b if abs(b["t"]-time) <= 1e-6 else points[j-1]
    if (not a.get("box") or not b.get("box") or b["t"]-a["t"] > .26
            or (a is not b and b.get("cut"))):
        return None
    nearest = min((a,b), key=lambda p: abs(p["t"]-time))
    mask = decode(nearest["mask"])
    sy,sx = mask.shape
    h,w = shape[:2]
    phase = 0 if a is b else (time-a["t"])/(b["t"]-a["t"])
    rect = [x+(y-x)*phase for x,y in zip(a["box"],b["box"])]
    x,y,s,d = rect
    u,v,m,n = nearest["box"]
    # Match pixelMaskAt's pixel centers and outward rounding at mask
    # resolution. Rounding a box again at video-probe resolution can remove
    # the first whole column of the subject during a fast pan.
    selected = np.zeros_like(mask)
    rows,cols = region(rect)
    iy = np.floor(v*sy+(np.arange(*rows.indices(sy))+.5-y*sy)*n/d).astype(int)
    ix = np.floor(u*sx+(np.arange(*cols.indices(sx))+.5-x*sx)*m/s).astype(int)
    valid = ((0 <= iy) & (iy < sy))[:,None] & ((0 <= ix) & (ix < sx))
    selected[rows,cols] = mask[np.ix_(iy.clip(0,sy-1),ix.clip(0,sx-1))] * valid
    other = np.zeros_like(selected)
    protected = np.zeros_like(selected)
    for p in ((a,) if a is b else (a,b)):
        if p.get("protected"):
            occupied = decode(p["protected"])
            selected[occupied != 0] = 0
            other |= occupied
            protected |= occupied
        for box in p["others"]:
            other[region(box)] = 1
            # A previously disjoint box can intersect the transported mask.
            l,t,r,q = box
            left,top,width,height = p["box"]
            if l >= left+width or l+r <= left or t >= top+height or t+q <= top:
                selected[region(box)] = 0
    return (bounds(rect,shape), cv.resize(selected,(w,h),interpolation=cv.INTER_NEAREST_EXACT),
            cv.resize(other,(w,h),interpolation=cv.INTER_NEAREST_EXACT),
            cv.resize(protected,(w,h),interpolation=cv.INTER_NEAREST_EXACT))


def complete_edit(original, result, visible, patch):
    # The identity check verifies changed pixels. Reuse its registration and
    # limits on the entire visible subject so a partial swap cannot suffice.
    row = observe(original, result, visible, patch, whole=True)
    return row is not None and matches_target(row)


def protected_damage(mask, changed, *, detail=None, sample=None):
    # Use the same one-pixel inner boundary as instance_check. A projected
    # edge can mix colours from the edit. Thin components without a core
    # must still be checked in full, independently of larger neighbours.
    if not np.any(changed & (mask != 0)):
        return 0.
    count, labels = cv.connectedComponents(mask)
    core = cv.erode(mask, np.ones((3,3),np.uint8)) != 0
    has_core = np.bincount(labels[core], minlength=count) > 0
    pixels = (mask != 0) & (core | ~has_core[labels])
    damage = np.bincount(labels[pixels & changed], minlength=count)
    sizes = np.bincount(labels[pixels], minlength=count)
    scores = damage[1:] / sizes[1:]
    if detail is not None:
        from protection_detail import MAX_PIXELS
        area = np.bincount(labels.ravel(), minlength=count)
        # Recompute each suspect before reducing. The next largest score
        # can be damage to a different subject in the same frame.
        tiny = (area <= MAX_PIXELS) & (area == sizes) & (damage > 0)
        for i in np.flatnonzero(tiny[1:])[:64]:
            region = labels == i+1
            scores[i] = detail.check(*sample, region, int(damage[i+1]))
    return float(scores.max())


def protection_probes(points, reference, output, times, other_times, detail=None):
    """Collect every co-timed observation before any scene eligibility decision."""
    probes = []
    peak = 0.
    for ref, result, t, u in zip(reference, output, times, other_times):
        if ref.shape != result.shape or abs(t-u) > 1e-5:
            continue
        support = source_support(points, t, ref.shape)
        if support is None:
            continue
        roi, mask, others, protected = support
        if detail is not None:
            detail.samples[t] = (ref,result)
        delta = cv.absdiff(ref, result).mean(axis=2)
        peak = max(peak, protected_damage(protected, delta > 32, detail=detail, sample=(t,ref,result)))
        probes.append((ref, result, roi, mask, others, delta))
    return probes, peak


def measure_scene(regions, track, window, instance, reference, output, times, other_times, scenes, encode,
                  *, aligned=True, detail=None):
    """Compare against the requested edit and the independently visible surroundings.

    Keep the ordinary full-frame semantic scores in the caller. This additional
    evidence is all-or-nothing, including any trajectory outlier.
    """
    count = len(times)
    edit = window["edit"]
    if (track.get("segmentation") != "sam2" or edit.get("target") not in ("person","object")
            or not edit.get("protect")):
        return None
    start,end = (window["reference"][k] for k in ("from","to"))
    if any(abs(window["other"][k]-v) > 1e-6 for k,v in (("from",start),("to",end))):
        return None
    points = [p for p in track["points"] if start-1e-6 <= p["t"] < end-1e-6]
    probes, peak = protection_probes(points, reference, output, times, other_times, detail if aligned else None)
    if detail is not None:
        peak = max(peak, detail.confirm())
    if peak:
        # A scene observation can increase the damage estimate, but it
        # cannot establish visibility at the independent tracking times.
        if instance.get("others") and instance.get("collateral") is None and instance.get("enclosed") is None:
            instance["unverifiedProtection"] = True
        instance["enclosed"] = max(instance.get("enclosed") or 0., peak)
        return None
    identity = instance.get("identity") or {}
    if (not aligned or len(probes) != count or identity.get("status") != "matched"
            or identity.get("matched") != instance["samples"] or instance["samples"] < 3
            or instance["tracked"] != instance["total"] or instance.get("interrupted")
            or count not in (5,6) or len(set(times)) != count or len(set(other_times)) != count
            or any(len(rows) != count for rows in (reference,output,other_times,scenes))):
        return None
    if len(points) != instance["total"] or any(
            not p.get("box") or p.get("cut") or p.get("recovered") or "reidentified" in p for p in points):
        return None
    target = target_crop(regions,edit["target"])
    if target is None:
        return None
    pairs, expected, before, after = [], [], [], []
    coverage, outside, error = 1., 0., 0.
    for ref, result, roi, mask, others, delta in probes:
        visible = mask[roi] != 0
        if visible.sum() < 48:
            return None
        pairs.append((ref[roi],result[roi],visible))
        desired = ref.copy()
        patch = cv.resize(target,visible.shape[::-1],interpolation=cv.INTER_AREA)
        if not complete_edit(ref[roi],result[roi],visible,patch):
            return None
        desired[roi][visible] = patch[visible]
        expected.append(desired)

        # Keep protected subjects in the damage check, but don't count them
        # as proof of a visible background. A tiny isolated edit must not be
        # diluted by averaging the entire frame.
        exterior = cv.dilate(mask,np.ones((5,5),np.uint8)) == 0
        background = exterior & (others == 0)
        coverage = min(coverage,float(background.mean()))
        if coverage < .60 or ref[background].std(axis=0).mean() < 12:
            return None
        changed = delta > 32
        if np.any(changed & (cv.dilate(mask,np.ones((9,9),np.uint8)) == 0)):
            return None
        outside = max(outside,float(changed[exterior].mean()))
        error = max(error,float(delta[exterior].mean()))
        for frames,image in ((before,ref),(after,result)):
            frames.append(np.where(background[:,:,None],image,np.uint8([104,117,123])))

    # Earlier tracking samples can differ from these semantic timestamps.
    # Require an independent target match at every actual scene probe.
    verified = verify(pairs,target)
    if verified.get("stretched"):
        # The scene clock and the tracking clock probe different instants.
        # Keep their sample counts and identity votes independent.
        instance["sceneStretched"] = True
    if verified["status"] != "matched" or verified["matched"] != count:
        return None
    desired = encode(expected)
    source = encode(before)
    returned = encode(after)
    return dict(samples=count, coverage=coverage, outside=outside, error=error,
                expected=float(np.clip((desired*scenes).sum(axis=1).min(),0,1)),
                background=float(np.clip((source*returned).sum(axis=1).min(),0,1)))
