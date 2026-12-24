"""Reference verification on changed, editable pixels only. All scores are local."""
import cv2 as cv
import numpy as np


def register(out, reference, support):
    # Compare texture under small crop and detector-scale errors. Masking both
    # inputs with the same silhouette would itself create a strong correlation.
    best = (-1., 255.)
    for size in (44, 48, 52):
        pad = (60-size)//2
        image = cv.copyMakeBorder(cv.resize(reference, (size,size)), pad,pad,pad,pad,cv.BORDER_REPLICATE)
        scores = cv.matchTemplate(image, out, cv.TM_CCOEFF_NORMED, mask=support.astype(np.uint8))
        scores[~np.isfinite(scores)] = -1
        _, score, _, (x,y) = cv.minMaxLoc(scores)
        if score > best[0]:
            patch = image[y:y+48,x:x+48]
            best = (min(1.,score), float(cv.absdiff(out,patch)[support].mean()))
    return best


def align(target, edited, support):
    """Estimate a similarity transform from distributed, independent landmarks."""
    if min(*edited.shape[:2], *target.shape[:2]) < 32:
        return None
    sift = cv.SIFT_create(nfeatures=256)
    ref, out = [cv.resize(im,(144,144)) for im in (target,edited)]
    region = cv.resize(support.astype(np.uint8),(144,144),interpolation=cv.INTER_NEAREST)
    a, desc = sift.detectAndCompute(cv.cvtColor(ref,cv.COLOR_BGR2GRAY), None)
    b, query = sift.detectAndCompute(cv.cvtColor(out,cv.COLOR_BGR2GRAY), region)
    if min(len(a), len(b)) < 8:
        return None
    pairs = cv.BFMatcher().knnMatch(query, desc, k=2)
    unique = {m.trainIdx:m.queryIdx for m,n in pairs if m.distance < .72*n.distance}
    if len(unique) < 8:
        return None
    src = np.float32([a[i].pt for i in unique])
    dst = np.float32([b[i].pt for i in unique.values()])
    transform, keep = cv.estimateAffinePartial2D(src, dst, ransacReprojThreshold=3)
    if transform is None or keep.sum() < max(8,.7*len(src)):
        return None
    if not .6 <= np.linalg.norm(transform[0,:2]) <= 1.6:
        return None
    if cv.contourArea(cv.convexHull(dst[keep.ravel()!=0])) < .1*region.sum():
        return None
    valid = cv.warpAffine(np.ones_like(region),transform,(144,144))
    if valid[region!=0].mean() < .9:
        return None
    return cv.warpAffine(ref,transform,(144,144))


def observe(original, edited, visible, target):
    if min(visible.shape) < 6 or visible.sum() < 48:
        return None
    def resize(image):
        return cv.resize(image, (48,48), interpolation=cv.INTER_AREA)
    src, out, ref = map(resize,(original,edited,target))
    support = resize(visible.astype(np.float32)) > .95
    changed = support & (cv.absdiff(out,src).mean(axis=2) > 32)
    if changed.sum() < max(100, .25*support.sum()):
        return None
    # Equal luminance does not mean flat colour: test spatial variance per channel.
    if any(im[changed].std(axis=0).mean() < 12 for im in (out,ref)):
        return None
    score, error = register(out, ref, changed)
    before, _ = register(out, src, changed)
    if score < .75 or error > 28:
        aligned = align(target, edited, changed)
        if aligned is not None:
            other, residual = register(out, resize(aligned), changed)
            if other > score and residual < error:
                score, error = other, residual
    # Resampling a high-frequency reference can alias on either side of 48px.
    # A native-resolution explanation vetoes a negative, never proves a match.
    alias = False
    if score < .65 and error > 36:
        native = cv.resize(target,visible.shape[::-1],interpolation=cv.INTER_AREA)
        native_score, native_error = register(out,resize(native),changed)
        alias = native_score >= .65 or native_error <= 36
    return out, changed, score, error, before, alias


def consistent(a, b):
    common = a[1] & b[1]
    if common.sum() < 100:
        return False
    score, error = register(a[0], b[0], common)
    return score >= .6 and error < 32


def sustained_contrast(rows, target):
    # A moving subject can change scale enough to lose long-range registration.
    # Require an unbroken chain of matching neighbours, stable colour and a
    # large, persistent disagreement with the reference in every channel.
    ref = cv.resize(target, (48,48), interpolation=cv.INTER_AREA)
    length = longest = 0
    for row in rows:
        if row is None or row[2] >= .65 or row[3] <= 36:
            length = 0
            continue
        colour = row[0][row[1]].mean(axis=0)
        difference = colour - ref[row[1]].mean(axis=0)
        if min(abs(difference)) < 48:
            length = 0
            continue
        if (not length or max(abs(colour-anchor)) > 16 or min(direction*difference) < 48
                or not consistent(prev,row) or not consistent(row,prev)):
            anchor, direction = colour, np.sign(difference)
            length = 0
        prev = row
        length += 1
        longest = max(length,longest)
    return longest


def verify(pairs, target):
    # A changed viewpoint can defeat image registration. Only call a mismatch
    # for a repeated, internally consistent alternative appearance.
    observations = [observe(*pair,target) for pair in pairs]
    evidence = [row for row in observations if row is not None]
    matched = sum(bool(score >= .75 and error <= 28 and score > source+.1)
                  for _,_,score,error,source,_ in evidence)
    reliable = [row if row is not None and not row[5] else None for row in observations]
    conflicts = [row for row in reliable if row is not None and row[2] < .65 and row[3] > 36]
    quorum = max(3, int(np.ceil(len(pairs)*.7)))
    # Require one common appearance across the quorum, not unrelated clusters
    # of three pictures that happen to recur at different times.
    # At most ten samples. A hub matching several mutually incompatible
    # views is not a stable contradiction. Count the largest agreeing group.
    def group(rows):
        if not rows:
            return 0
        first, *rest = rows
        peers = [b for b in rest if consistent(first,b) and consistent(b,first)]
        size = 1 + group(peers)
        return max(size,group(rest)) if len(rest) > size else size
    repeated = max(group(conflicts), sustained_contrast(reliable,target))
    if repeated < 3:
        repeated = 0
    status = "uncertain"
    if matched >= quorum and not conflicts and not any(row[5] for row in evidence):
        status = "matched"
    elif repeated >= quorum and not matched:
        status = "mismatch"
    return dict(status=status, usable=len(evidence), matched=matched, conflicts=len(conflicts),
                repeated=repeated, aliased=sum(row[5] for row in evidence))
