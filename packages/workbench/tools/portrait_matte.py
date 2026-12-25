"""Face and hair support from an upright, tracked person's measured silhouette."""
import cv2 as cv
import numpy as np

from subject_masks import decode


def head(mask, aspect):
    # The plane is always 384x216. A unit of width in the mask is not
    # necessarily a unit of height on the original display.
    rows = np.flatnonzero(mask.any(1))
    if len(rows) < 16:
        return
    top = rows[0]
    # Use the widest contiguous run on each upper scanline: a raised hand
    # beside the head must not widen the matte to encompass both.
    spans = []
    for y in rows[round(len(rows)*.06):round(len(rows)*.20)]:
        edges = np.flatnonzero(np.diff(np.r_[0, mask[y], 0]))
        l, r = max(edges.reshape(-1,2), key=lambda pair: pair[1]-pair[0])
        spans.append([(l+r)/2, r-l])
    center, width = np.median(spans, axis=0)
    # Discard a narrow raised arm offset from the torso.
    if width*aspect < .11*len(rows):
        torso = np.where(mask[rows[len(rows)//2:]])[1]
        if abs(np.median(torso) - center) > 1.5*width:
            return
    if width >= 4 and width*aspect < len(rows)*.85:
        return np.array([center, top, width])


def anchors(points, aspect, fps):
    """Suppress short-lived contour spikes, never borrowing across a loss or cut."""
    views, scene = {}, 0
    for i,p in points.items():
        if p.get("cut") or not p["box"]:
            scene += 1
        if p["box"]:
            view = head(decode(p["mask"]), aspect)
            if view is not None:
                views[i] = (scene, view)
    result = {}
    for i,(key,value) in views.items():
        median = np.median([v for j,(k,v) in views.items() if k == key and abs(i-j) <= .26*fps],axis=0)
        result[i] = median + np.clip(value-median, -.1*median[2], .1*median[2])*.6
    return result


def usable_heads(points, width, height, fps):
    # Reject a doomed edit before sending a paid request. The compositor
    # uses this same frame clock, mask geometry and head estimator.
    from subject_masks import WIDTH, HEIGHT
    if not width or not height:
        return False
    probes = {round(p["t"]*fps): p for p in points}
    aspect = width*HEIGHT/(height*WIDTH)
    heads = anchors(probes, aspect, fps)
    for i, view in heads.items():
        source = decode(probes[i]["mask"]) != 0
        veto = probes[i].get("protected")
        blocked = decode(veto) != 0 if veto else np.zeros_like(source)
        if matte(source, source, blocked, view, aspect).any():
            return True
    return False


def detached_limbs(source, target, view, aspect):
    """Stop the head blend at the inner edge of a raised hand on either plate."""
    center, top, width = view
    result = np.zeros_like(source)
    reach = round(.94*width)
    gap = max(2, round(.06*width))
    for side in (-1,1):
        cols = round(center)+side*np.arange(reach)
        cols = cols[(cols >= 0) & (cols < source.shape[1])]
        if len(cols) < gap:
            continue
        clip = np.full(source.shape[0], reach)
        for y in range(max(0,round(top)),min(len(source),round(top+width*aspect*1.5))):
            for layer in (source, target):
                row = layer[y,cols]
                if not row[:gap].any():
                    continue
                runs = np.flatnonzero(np.diff(np.r_[0,row,0])).reshape(-1,2)
                for (_,end),(start,stop) in zip(runs,runs[1:]):
                    if end >= .2*width and start-end >= gap and stop-start >= .09*width:
                        # A narrower replacement can leave original hair
                        # inside this gap. Feather only next to the hand.
                        clip[y] = min(clip[y], start)
                        break
        # Bridge a missed scanline, but ignore isolated mask speckles.
        clip = cv.medianBlur(clip.astype(np.float32).reshape(-1,1),5).ravel()
        # Keep the cut-off continuous through a short interruption in the gap.
        spread = max(1, round(.07*width*aspect))
        reach_back = cv.erode(clip[:,None], np.ones((2*spread+1,1), np.uint8)).ravel()
        clip = np.minimum(clip, np.maximum(.4*width, reach_back+.02*width))
        result[:,cols] = np.arange(len(cols)) >= clip[:,None]
    return result


def matte(source, target, blocked, view, aspect):
    """Blend through the old hairline with a short soft rim on the shared plate."""
    blank = np.zeros(source.shape, np.uint8)
    if view is None:
        return blank
    center, top, width = view
    height = width * aspect * 1.26
    y,x = np.ogrid[:source.shape[0], :source.shape[1]]
    radius = (((x-center)/(.61*width))**4 + ((y-top-.49*height)/(.55*height))**4)**.25
    core = (radius < .8) & source & ~blocked
    if core.sum() < 12 or (target & core).sum() < .35*core.sum():
        return blank
    weight = np.clip((1.26-radius)/.31, 0, 1)
    weight *= np.clip((1.18*height + top-y)/(.23*height),0,1)
    # Retain the source wardrobe and the outlines of both people below
    # the chin. No feathering may bleed through either protection plane.
    support = (source | target) & ~blocked
    distance = cv.distanceTransform((~support).astype(np.uint8), cv.DIST_L2, 3)
    rim = max(2., .18*width*min(1,aspect))
    weight *= np.clip((rim-distance)/(.66*rim), 0, 1)
    arms = detached_limbs(source, target, view, aspect)
    if arms.any():
        distance = cv.distanceTransform((~arms).astype(np.uint8), cv.DIST_L2, 3)
        weight *= np.clip(distance / max(2., .06*width*min(1,aspect)),0,1)
    weight[blocked] = 0
    return np.rint(255*weight**2*(3-2*weight)).astype(np.uint8)


def remove_spill(ref, edit, source, target, view, aspect, pixels, patch, protected):
    """Reject a blurred fingertip or cuff extending past a detached return arm."""
    if view is None or not pixels.any():
        return 0
    cx, top, width = view
    gap = max(2, round(.06*width))
    reach = max(gap, round(.17*width))
    zone = np.zeros_like(source)
    y = np.arange(len(source))[:,None]
    for side in (-1,1):
        cols = round(cx)+side*np.arange(round(width))
        cols = cols[(cols >= 0) & (cols < source.shape[1])]
        if len(cols) <= gap:
            continue
        # Follow the inner edge even when the wrist approaches the jaw.
        # Closing joins tiny mask gaps. Opening rejects thin fragments.
        runs = cv.morphologyEx(target[:,cols].astype(np.uint8),cv.MORPH_CLOSE,np.ones((1,3),np.uint8))
        runs = cv.morphologyEx(runs,cv.MORPH_OPEN,np.ones((1,2*(gap//2)+1),np.uint8))
        x = np.arange(len(cols))
        end = np.argmax(runs == 0,axis=1)[:,None]
        arm = np.argmax((runs != 0) & (x >= end+gap),axis=1)[:,None]
        zone[:,cols] = ((end >= gap) & (arm > 0) & (x >= end+gap) & (x >= arm-reach) &
                        (x < arm+gap) & (y >= top) & (y < top+1.5*width*aspect))
    zone &= cv.medianBlur(zone.astype(np.uint8),3) != 0
    zone &= (pixels > 0) & (patch[:,:,3] == 0)
    if not zone.any():
        return 0
    kernel = np.ones((3,3),np.uint8)
    a,b = [cv.morphologyEx(m,cv.MORPH_GRADIENT,kernel).max(2) for m in (ref,edit)]
    # Expose the clean original gap. A narrower replacement can still
    # leave old hair in this area, so do not uncover source edges.
    delta = cv.absdiff(ref,edit).max(2)
    evidence = cv.dilate((zone & (delta > 23) & (b > 20)).astype(np.uint8),kernel) != 0
    clean = zone & ~source & (a < 32)
    fade = cv.GaussianBlur((clean & evidence).astype(np.float32),(5,5),.85)
    pixels[clean] = np.rint(pixels[clean]*(1-np.minimum(1,fade[clean]*3)))
    # Where two edges cross, neither frame alone is clean. Require both
    # plates to agree on nearby visible backdrop from the original.
    band = (y > top+.16*width*aspect) & (y < top+.63*width*aspect)
    eligible = zone & band & ~protected & ~target & ~clean
    crossed = eligible & evidence & (b > 24) & (a > 34)
    if not crossed.any():
        return 0
    crossed &= cv.absdiff(edit,cv.medianBlur(edit,5)).max(2) > 12
    if not crossed.any():
        return 0
    clear = ~(protected | target | source) & (a < 24) & (delta < 20)
    size = (2*reach+1,)*2
    weight = clear.astype(np.float32)
    mass = cv.GaussianBlur(weight,size,reach*.42)
    color = cv.GaussianBlur(ref*weight[:,:,None],size,reach*.42)/np.maximum(mass[:,:,None],.001)
    overlap = cv.dilate(crossed.astype(np.uint8),kernel) != 0
    count = cv.boxFilter(weight,-1,size,normalize=False,borderType=cv.BORDER_CONSTANT)
    take = overlap & eligible & (count >= 3) & (mass > .003) & (np.abs(color-ref).max(2) < 65)
    pixels[take] = 0
    patch[take,:3] = np.rint(color[take]).clip(0,255)
    patch[take,3] = 255
    return int(take.sum())


def clean_rim(ref, edit, pixels, patch, source, target, blocked, veto):
    # A generated exclusion can leave a strip of old hair against the new
    # profile. Fill only a narrow, vacated strip with neighbouring background
    # samples. Never borrow from, or paint over, another source subject.
    gap = source & blocked & ~veto & ~target
    if not gap.any() or not pixels.any():
        return 0
    rim = cv.dilate(pixels, np.ones((21,21),np.uint8))
    gap &= rim > 127
    if not gap.any():
        return 0
    if gap.sum() > 1200:
        return 0
    donors = ~(source | target | veto) & (cv.absdiff(ref,edit).max(2) < 32)
    # Inside the generated exclusion, use the returned colour only to
    # select a nearby observed background sample from the original plate.
    count = 0
    for y, x in zip(*np.where(gap)):
        roi = np.s_[max(0,y-18):y+19,max(0,x-18):x+19]
        bank = ref[roi][donors[roi]]
        if not len(bank):
            continue
        delta = np.abs(bank.astype(np.int16)-edit[y,x]).max(axis=1)
        near = delta < min(32,delta.min()+7)
        if not near.any():
            continue
        patch[y,x,:3] = bank[near].mean(axis=0)
        patch[y,x,3] = rim[y,x]
        count += 1
    return count
