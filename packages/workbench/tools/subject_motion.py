"""Shot-local registration for selective replacements. Never rescale a subject."""
import cv2 as cv
import numpy as np

from subject_masks import WIDTH, HEIGHT
from subject_time import Observation, project


def recover_visible(gray, anchors, flow):
    """Re-observe visible texture, including the last frames before a cut."""
    here = Observation(gray, None, [])
    visible = np.ones_like(gray, bool)
    veto = np.zeros_like(visible)
    for i, (point, anchor) in enumerate(anchors):
        if i and point.get("cut"):
            return None
        valid, mask, layers, _ = project(here, anchor, flow)
        visible &= valid & mask
        veto |= (anchor.layers[0].mask != 0) | layers[0][1]
        visible &= ~veto
        if visible.sum() < max(24, .25 * anchor.target.sum()):
            return None
    # Uniform regions can have perfect forward/backward flow even when a
    # subject has disappeared. Require actual internal features to survive.
    features = cv.goodFeaturesToTrack(gray, 32, .05, 3, mask=visible.astype(np.uint8))
    if features is None or len(features) < 4:
        return None
    for _, anchor in anchors:
        to,ok,_ = cv.calcOpticalFlowPyrLK(gray,anchor.gray,features,None)
        back,found,_ = cv.calcOpticalFlowPyrLK(anchor.gray,gray,to,None)
        core = cv.erode(anchor.target,np.ones((7,7),np.uint8))
        inside = cv.remap(core,to,None,cv.INTER_NEAREST)
        if ((ok & found & inside).astype(bool) & (np.linalg.norm(back-features,axis=2) < 1.5)).sum() < 4:
            return None
    return visible, veto


def trajectory(points, offsets, fps):
    """Robust translation only with consistent measurements on the same shot."""
    result = {}
    keys = list(points)
    for j, i in enumerate(keys):
        if i not in offsets:
            continue
        group = [offsets[i]]
        for step in [-1, 1]:
            for k in [j+step, j+2*step]:
                if not 0 <= k < len(keys):
                    break
                t = keys[k]
                if t not in offsets or points[keys[max(k,k-step)]].get("cut") or abs(t-i) > fps*.3:
                    break
                group.append(offsets[t])
        if len(group) >= 3:
            median = np.median(group, axis=0)
            if np.linalg.norm(median-offsets[i]) < 12 and np.linalg.norm(median) >= 3:
                result[i] = median
    return result


def translate(shift, image, target, blocked, certain, width, height):
    x,y = shift
    matrix = np.float32([[1,0,x],[0,1,y]])
    def move(plane, border=0):
        return cv.warpAffine(plane.astype(np.uint8), matrix, (WIDTH,HEIGHT),
                             flags=cv.INTER_NEAREST, borderValue=border).astype(bool)
    # A fractional displacement at output resolution is rounded by crop.
    # Carry the exclusion across its resampling footprint on that axis.
    def span(d, n, extent):
        size = n+n%2
        return 1 if d*size % extent == 0 else 1+2*int(np.ceil(extent*.5/size))
    margin = np.ones((span(y,height,HEIGHT),span(x,width,WIDTH)),np.uint8)
    excluded = cv.dilate(move(blocked,1).astype(np.uint8),margin) != 0
    return (cv.warpAffine(image, matrix, (WIDTH,HEIGHT)), move(target), excluded,
            None if certain is None else move(certain))


def contact(ref, edited, source, protected):
    """Locate the same contact surface independently of the replacement shape."""
    radius = int(np.clip(np.sqrt(source.sum())*.5, 8, 32))
    adjacent = cv.dilate(source.astype(np.uint8), np.ones((2*radius+1,)*2,np.uint8))
    support = protected & ~source & (adjacent != 0)
    # Motion of a nearby independent subject is not a registration cue.
    # Only use components whose boundary touches the original foreground.
    edge = cv.dilate(source.astype(np.uint8), np.ones((3,3),np.uint8)) != 0
    _, components = cv.connectedComponents(support.astype(np.uint8))
    touching = components[edge & support]
    if touching.size < 4:
        return None
    support &= np.isin(components, np.unique(touching))
    if support.sum() < max(160,.2*source.sum()):
        return None
    a,b = [cv.cvtColor(view,cv.COLOR_BGR2GRAY) for view in (ref,edited)]
    if a[support].std() < 16:
        return None
    x,y,w,h = cv.boundingRect(support.astype(np.uint8))
    u,v = max(0,x-radius),max(0,y-radius)
    window = b[v:y+h+radius,u:x+w+radius]
    scores = cv.matchTemplate(window,a[y:y+h,x:x+w],cv.TM_CCOEFF_NORMED,
                              mask=support[y:y+h,x:x+w].astype(np.uint8))
    scores[~np.isfinite(scores)] = -1
    _,score,_,(i,j) = cv.minMaxLoc(scores)
    scores[max(0,j-2):j+3,max(0,i-2):i+3] = -1
    if score < .65 or score - scores.max() < .05:
        return None
    return np.array([x-u-i,y-v-j])
