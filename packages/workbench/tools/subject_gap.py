"""Verify actual visible fragments at isolated detector misses, without extrapolating."""
import cv2 as cv
import numpy as np

from subject_masks import HEIGHT, WIDTH, Segmenter, decode, region


def small(image):
    return cv.resize(image,(WIDTH,HEIGHT),interpolation=cv.INTER_AREA)


def correspondences(previous, mask, image):
    """Match local texture inside a measured, unprotected foreground both ways."""
    hits = np.zeros_like(mask)
    coords = np.argwhere(mask)
    for y,x in coords[::max(1,len(coords)//1500)]:
        if min(x,y,WIDTH-x-1,HEIGHT-y-1) < 5:
            continue
        key = previous[y-4:y+5,x-4:x+5]
        # Background texture along a solid silhouette is not subject evidence.
        inside = mask[y-4:y+5,x-4:x+5] != 0
        if inside.sum()*3 < 2*inside.size or np.max(key[inside].std(0)) < 7:
            continue
        stencil = None if inside.all() else inside.astype(np.uint8)
        top,left = max(0,y-18),max(0,x-18)
        scores = cv.matchTemplate(image[top:y+19,left:x+19],key,cv.TM_SQDIFF,mask=stencil)
        cost,_,at,_ = cv.minMaxLoc(scores)
        u,v = left+at[0]+4,top+at[1]+4
        if cost > 16**2*3*inside.sum() or np.max(cv.absdiff(image[v,u],previous[y,x])) > 15:
            continue
        top,left = max(0,v-18),max(0,u-18)
        reverse = cv.matchTemplate(previous[top:v+19,left:u+19],image[v-4:v+5,u-4:u+5],cv.TM_SQDIFF,mask=stencil)
        i,j = cv.minMaxLoc(reverse)[2]
        if abs(i+left+4-x) <= 2 and abs(j+top+4-y) <= 2:
            hits[v,u] = 1
    return cv.dilate(hits,np.ones((5,5),np.uint8)) != 0


def similarity(d,other):
    x,y,w,h = other
    u,v,a,b = d.box
    common = max(0,min(x+w,u+a)-max(x,u))*max(0,min(y+h,v+b)-max(y,v))
    return common/np.sqrt(w*h*a*b)


def verify(frame, neighbours, rows, label, segmenter, protected, anchors=()):
    image = small(frame)
    masks = [decode(p["mask"]) for _,p in neighbours]
    a,b = [correspondences(side,m,image) for (side,_),m in zip(neighbours,masks)]
    support = a & b
    minimum = max(48,.05*min(m.sum() for m in masks))
    if support.sum() < minimum:
        return
    candidates = [d for d in rows if d.label == label and support[region(d.box)].any()]
    d = None
    if candidates:
        # Box overlap alone can flag a neighbouring bystander. Require a
        # unique geometric match on both sides, then keep *all* other masks.
        matches = [d for d in candidates if all(similarity(d,p["box"]) >= .55 for _,p in neighbours)]
        if len(matches) != 1:
            return
        d = matches[0]
        if (d.confidence < .38 or support[region(d.box)].sum() < .75*support.sum()
                or len(anchors) != 2 or any(d.difference(side) > 32 for side in anchors)):
            return
        box = d.box
    else:
        x,y,w,h = cv.boundingRect(support.astype(np.uint8))
        box = [x/WIDTH,y/HEIGHT,w/WIDTH,h/HEIGHT]
    others = protected(rows,d)
    target,layers = segmenter.measure(frame,box,others)
    if d is None or (target & support).sum() < .5*target.sum():
        # A partial appearance behind an occluder cannot authorize any
        # additional surface, even if the segmenter expands the prompt.
        target = target & support
    planes = Segmenter.planes(box,target,[m for _,m,_ in layers])
    if planes is None:
        return
    common = (decode(planes["mask"]) & support).sum()
    if common >= max(minimum,.6*support.sum()):
        return dict(box=box,others=others,recovered=True,**planes)


def zoom(frame, rows, left, right, segmenter, protected, detect, fraction):
    """Resolve overlapping proposals only when two local re-detections agree."""
    h,w = frame.shape[:2]
    # Motion only defines the search neighbourhood. No predicted rectangle
    # is allowed in the output, even when the two colours agree.
    search = (1-fraction)*np.array(left.box)+fraction*np.array(right.box)
    pair = []
    for side,factor in ((left,1.),(right,1.5)):
        x,y = np.rint(side.center*[w,h]).astype(int)
        size = round(np.max(side.size*[w,h])*factor)
        u,v = max(0,x-size),max(0,y-size)
        local = []
        for label,q,(a,b,r,t) in detect(frame[v:y+size,u:x+size]):
            if label != side.label or q < .38:
                continue
            found = type(side)(frame,label,q,(u+a,v+b,u+r,v+t))
            if similarity(found,search) >= .55:
                local.append(found)
        if len(local) != 1 or local[0].confidence < .65 or local[0].difference(side) > 32:
            return
        pair.append(local[0])
    if similarity(pair[0],pair[1].box) < .8:
        return
    ranked = sorted(((min(similarity(d,f.box) for f in pair), d) for d in rows
                     if d.label == left.label), key=lambda r:-r[0])
    if len(ranked) < 2 or ranked[0][0] < .8 or ranked[0][0]-ranked[1][0] < .1:
        return
    d = ranked[0][1]
    if (similarity(d,ranked[1][1].box) < .5 or d.confidence < .38 or
            max(d.difference(side) for side in (left,right)) > 32):
        return
    others = protected(rows,d)
    target,layers = segmenter.measure(frame,d.box,others)
    planes = Segmenter.planes(d.box,target,[m for _,m,_ in layers])
    if planes is not None:
        return dict(box=d.box,others=others,recovered=True,**planes)


def confirm(capture, points, order, frames, chosen, recovered, segmenter, protected):
    # Do not bridge a cut, a multi-probe loss, a segmentation rejection, or
    # an already recovered subject. Never use one repair to justify another.
    detect = None
    for j in range(1,len(points)-1):
        left,p,right = points[j-1:j+2]
        if (chosen[j] is not None or not left["box"] or not right["box"] or
                p.get("cut") or right.get("cut") or right["t"]-left["t"] > .26 or
                j-1 in recovered or j+1 in recovered or chosen[j-1].label != chosen[j+1].label):
            continue
        if not capture.set(cv.CAP_PROP_POS_FRAMES,order[j-1]):
            continue
        images = []
        for i in range(order[j-1],order[j+1]+1):
            if not capture.grab():
                break
            if i in order[j-1:j+2]:
                ok,image = capture.retrieve()
                if not ok:
                    break
                images.append(image if i == order[j] else small(image))
        if len(images) == 3:
            result = verify(images[1],[(images[0],left),(images[2],right)],frames[j],
                            chosen[j-1].label,segmenter,protected,(chosen[j-1],chosen[j+1]))
            if not result and sum(d.label == chosen[j-1].label for d in frames[j]) >= 2:
                if detect is None:
                    from edit_regions import Detector
                    detect = Detector()
                fraction = (p["t"]-left["t"])/(right["t"]-left["t"])
                result = zoom(images[1],frames[j],chosen[j-1],chosen[j+1],segmenter,protected,detect,fraction)
            if result:
                p.update(result)
