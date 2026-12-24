"""Recover disoccluded texture from measured source frames, never from a prior repair."""
from functools import cached_property

import cv2 as cv
import numpy as np


class Plate:
    def __init__(self, scene, image, excluded):
        self.scene = scene
        self.image = image
        self.clear = 1-cv.dilate(excluded.astype(np.uint8), np.ones((5,5), np.uint8))

    @cached_property
    def features(self):
        gray = cv.cvtColor(self.image, cv.COLOR_BGR2GRAY)
        keys, desc = cv.SIFT_create(nfeatures=450).detectAndCompute(gray, self.clear)
        return np.float32([k.pt for k in keys]), desc


def neighbours(bank, anchor, index, fps):
    """Use distinct timestamps on either side, including longer disocclusions."""
    scene = bank[anchor].scene
    selected = {}
    for direction in (-1,1):
        candidates = {k:p for k,p in bank.items()
                      if p.scene == scene and .09 <= direction*(k-index)/fps <= .8}
        for distance in (.125, .25, .375, .625):
            if candidates:
                k = min(candidates, key=lambda k: abs(abs(k-index)/fps-distance))
                selected[k] = candidates.pop(k)
    return [selected[k] for k in sorted(selected, key=lambda k:abs(k-index))]


def register(current, donor, *, with_motion=False):
    # Match only features visible in both backgrounds. The camera can pan
    # farther between probes than the convergence basin of local optical flow.
    dst, desc = current.features
    src, query = donor.features
    if min(len(src),len(dst)) < 10:
        return None
    matcher = cv.BFMatcher()
    pairs = matcher.knnMatch(query, desc, k=2)
    reverse = {a.queryIdx:a.trainIdx for a,b in matcher.knnMatch(desc,query,k=2)
               if a.distance < .72*b.distance}
    good = {a.trainIdx:a.queryIdx for a,b in pairs if a.distance < .72*b.distance
            and reverse.get(a.trainIdx) == a.queryIdx}
    if len(good) < 10:
        return None
    a,b = src[list(good.values())],dst[list(good)]
    matrix, fit = cv.estimateAffine2D(a,b,ransacReprojThreshold=1.8)
    if matrix is None or fit.sum() < max(9,.55*len(good)) or np.linalg.det(matrix[:,:2]) <= 0:
        return None
    scale = np.linalg.svd(matrix[:,:2], compute_uv=False)
    if scale.min() < .7 or scale.max() > 1.4 or scale.max() > 1.2*scale.min():
        return None
    if cv.contourArea(cv.convexHull(b[fit.ravel()!=0])) < .01*current.clear.size:
        return None
    size = current.clear.shape[::-1]
    # Require the entire interpolation footprint to be on-screen and clear.
    safe = cv.erode(donor.clear, np.ones((3,3),np.uint8), borderType=cv.BORDER_CONSTANT, borderValue=0)
    valid = (cv.warpAffine(safe*255, matrix, size) == 255).astype(np.uint8)
    visible = (valid & current.clear) != 0
    if visible.sum() < max(200, .1*current.clear.sum()):
        return None
    aligned = cv.warpAffine(donor.image, matrix, size, flags=cv.INTER_CUBIC)
    error = cv.absdiff(aligned, current.image)
    if np.median(error[visible]) > 12:
        return None
    # A second depth plane may move independently of the camera. Reject
    # local areas contradicted by their visible surroundings.
    context = cv.boxFilter(visible.astype(np.float32),-1,(41,41),normalize=False)
    hits = cv.boxFilter((visible & (error.mean(2)<22)).astype(np.float32),-1,(41,41),normalize=False)
    valid[(context >= 60) & (hits < context*.5)] = 0
    return (aligned, valid, matrix) if with_motion else (aligned, valid)


def recover(ref, source, veto, donors, holes=None):
    """Pick a real observation with unambiguous local support, avoiding temporal averaging."""
    clean, known = ref.copy(), np.zeros_like(source, bool)
    if len(donors) < 2 or not source.any():
        return clean, known
    current = Plate(None, ref, source | veto)
    region = (source if holes is None else holes != 0) & ~veto
    views = []
    for donor in donors:
        pair = register(current, donor)
        if pair is None:
            continue
        image, valid = pair
        if valid[region].any():
            views.append((image, valid))
    if len(views) < 2:
        return clean, known
    votes = np.zeros((len(views), int(region.sum())), np.uint8)
    kernel = np.ones((3,3),np.uint8)
    for i,(a,va) in enumerate(views):
        for j in range(i):
            b,vb = views[j]
            # A coincidental colour at one pixel is insufficient.
            same = cv.inRange(cv.absdiff(a,b), (0,0,0), (14,14,14)) & va & vb
            confirmed = (same & (cv.filter2D(same,-1,kernel)>=6))[region]
            votes[i] += confirmed
            votes[j] += confirmed
    best = votes.argmax(axis=0)
    colours = np.stack([a[region] for a,_ in views])
    selected = colours[best,np.arange(len(best))]
    rival = (np.abs(colours.astype(np.int16)-selected).max(2)>14) & (votes>0)
    accept = (votes.max(0)>0) & ~rival.any(0)
    known[region] = accept
    clean[known] = selected[accept]
    return clean, known


def _extrapolate(image, gap, veto, result, cost):
    """Fit a local repeat distance along each scanline from two visible edges."""
    edges = np.diff(gap.astype(np.int8), prepend=0, append=0)
    rows, left = np.nonzero(edges > 0)
    _, right = np.nonzero(edges < 0)
    # Never read across another unmeasured strip, an occluder or an image edge.
    context, limit = 9, 18
    wide = (right-left >= 3) & (left > context) & (right+context < gap.shape[1])
    if not wide.any():
        return
    rows, left, right = rows[wide], left[wide], right[wide]
    length = right-left
    offsets = np.arange(limit*2)
    a, b = left[:,None]-1-offsets, right[:,None]+offsets
    clear = ~(gap | veto)
    valid = (a>=0) & (b<gap.shape[1])
    a, b = a.clip(0), b.clip(max=gap.shape[1]-1)
    valid &= clear[rows[:,None],a] & clear[rows[:,None],b]
    extent = np.logical_and.accumulate(valid, axis=1).sum(1)
    start = image[rows[:,None],a].astype(np.int16)
    end = image[rows[:,None],b].astype(np.int16)
    best = np.full(len(rows), 10.)
    period = np.zeros(len(rows), int)
    for lag in range(1, limit+1):
        n = max(context, lag)
        eligible = np.flatnonzero((extent >= n+lag) & (best > 0))
        if not len(eligible):
            break
        # Both strips must repeat and agree *through* the hole at its
        # actual width. This locks texture phase to the scene during pans.
        l, r = start[eligible,:n], end[eligible,:n]
        phase = (-1-length[eligible,None]-offsets[:n]) % lag
        error = np.maximum.reduce([
            np.abs(l-start[eligible,lag:lag+n]).mean((1,2)),
            np.abs(r-end[eligible,lag:lag+n]).mean((1,2)),
            np.abs(r-start[eligible[:,None],phase]).mean((1,2)),
        ])
        take = error < best[eligible]
        period[eligible[take]] = lag
        best[eligible[take]] = error[take]
    # Extend original exemplars only. Never promote a synthetic pixel to
    # measured evidence for the other axis or for the next frame.
    widths = length*(period>0)
    run = np.repeat(np.arange(len(rows)), widths)
    if not len(run):
        return
    pos = np.arange(len(run))-np.cumsum(widths)[run]+length[run]
    y, x = rows[run], left[run]+pos
    preferred = best[run] < cost[y,x]
    run, pos, y, x = run[preferred], pos[preferred], y[preferred], x[preferred]
    distance = length[run]-1-pos
    u = start[run,(-1-pos)%period[run]]
    v = end[run,(-1-distance)%period[run]]
    result[y,x] = np.rint(u+(v-u)*((pos+1)/(length[run]+1))[:,None])
    cost[y,x] = best[run]


def synthesize(base, holes, source, veto, confirmed, neural=None, vacancy=None):
    """Complete the unseen plate without treating estimated fill as a real observation."""
    gap = ((holes != 0) | source) & ~confirmed & ~veto
    if not gap.any() or (gap | veto).all():
        return base
    result = base.copy()
    # Invalid foreground must not bleed into the fallback at mask edges,
    # even if an occluding subject entirely surrounds a vacancy.
    unknown = (holes != 0) & ~confirmed & ~veto
    if unknown.any():
        mask = unknown | veto
        result[mask] = 0
        filled = cv.inpaint(result, mask.astype(np.uint8), 3, cv.INPAINT_NS)
        result[unknown] = filled[unknown]
        result[veto] = base[veto]
    estimate = result.copy()
    cost = np.full(gap.shape, np.inf, np.float32)
    _extrapolate(base, gap, veto, estimate, cost)
    _extrapolate(base.transpose(1,0,2), gap.T, veto.T, estimate.transpose(1,0,2), cost.T)
    if neural is not None and vacancy is not None:
        needed = unknown & vacancy & (cost > 6)
        prediction = neural.paint(base, gap, veto, needed)
        if prediction is not None:
            plate, use = prediction
            result[use] = plate[use]
    # Isolated scanline matches can produce streaks. Require support on
    # adjacent lines and fade marginal matches into the low-frequency plate.
    supported = np.isfinite(cost)
    if supported.any():
        density = cv.blur(supported.astype(np.float32), (3,3))
        weight = np.clip(1.5*density-.5,0,1)*np.clip((10-cost)/4,0,1)
        delta = cv.subtract(estimate, result, dtype=cv.CV_32F)
        result = cv.add(result, delta*weight[:,:,None], dtype=cv.CV_8U)
    return result


def blend_rim(ref, filled, source, veto, known):
    """Match the low frequencies at the seam without filtering recovered detail."""
    if not known.any():
        return filled
    # The outermost band may still contain antialiased foreground. Anchor
    # the correction one pixel farther out and never use protected colours.
    band = cv.dilate(source.astype(np.uint8), np.ones((3,3), np.uint8))
    rim = known & (band == 0) & ~veto
    if not rim.any():
        return filled
    bias = np.zeros_like(filled, np.float32)
    bias[rim] = ref[rim].astype(np.float32)-filled[rim]
    def smooth(values):
        return cv.GaussianBlur(values, (13,13), 2.)
    shift = smooth(bias)/np.maximum(.08, smooth(rim.astype(np.float32)))[:,:,None]
    return cv.add(filled, shift, dtype=cv.CV_8U)
