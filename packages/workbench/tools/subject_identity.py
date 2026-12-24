"""Local reference verification on changed pixels or the full visible subject."""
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


def perspective(target, edited, support):
    if min(*target.shape[:2], *edited.shape[:2]) < 32:
        return None
    shape = (192, 192)
    ref, out = (cv.resize(image, shape) for image in (target, edited))
    roi = cv.resize(support.astype(np.uint8), shape, interpolation=cv.INTER_NEAREST)
    # Avoid descriptor centres on the boundary of the replacement.
    interior = cv.erode(roi, np.ones((7, 7), np.uint8))
    sift = cv.SIFT_create(nfeatures=384, contrastThreshold=.025)
    a, desc = sift.detectAndCompute(cv.cvtColor(ref, cv.COLOR_BGR2GRAY), None)
    b, query = sift.detectAndCompute(cv.cvtColor(out, cv.COLOR_BGR2GRAY), interior)
    if min(len(a), len(b)) < 10:
        return None
    matcher = cv.BFMatcher()
    def matches(left, right):
        return {m.queryIdx: m.trainIdx for m, n in matcher.knnMatch(left, right, k=2)
                if m.distance < .72*n.distance}
    reverse = matches(query, desc)
    # SIFT can assign multiple orientations to one location. They must not
    # count as independent votes or let a single logo define a whole plane.
    pairs = [(a[i].pt, b[j].pt) for i,j in matches(desc, query).items() if reverse.get(j) == i]
    if len(pairs) < 10:
        return None
    src, dst = np.float32(pairs).transpose(1,0,2)
    matrix, keep = cv.findHomography(src, dst, cv.RANSAC, 3.)
    if matrix is None or not np.isfinite(matrix).all():
        return None
    valid, inverse = cv.invert(matrix)
    if not valid:
        return None
    def project(points, transform):
        return cv.perspectiveTransform(points[:,None,:], transform)[:,0,:]
    ok = (keep[:,0] != 0) & (np.linalg.norm(project(dst, inverse)-src, axis=1) <= 3)
    if ok.sum() < max(10, .7*len(src)):
        return None
    for landmarks in (src[ok], dst[ok]):
        if len(np.unique(np.round(landmarks/4), axis=0)) < 10:
            return None
        if cv.contourArea(cv.convexHull(landmarks)) < .12*roi.sum():
            return None
    quad = project(np.float32([[0,0],[191,0],[191,191],[0,191]]), matrix)
    # Reject folds, reflections and extreme local scaling.
    sides = np.linalg.norm(quad-np.roll(quad, 1, axis=0), axis=1)
    if (not cv.isContourConvex(quad) or cv.contourArea(quad, oriented=True) <= 0
            or sides.min() < 96 or sides.max() > 336):
        return None
    valid = cv.warpPerspective(np.ones(shape, np.uint8), matrix, shape)
    if valid[roi!=0].mean() < .9:
        return None
    return cv.warpPerspective(ref, matrix, shape, borderMode=cv.BORDER_REPLICATE)


def observe(original, edited, visible, target, *, whole=False):
    if min(visible.shape) < 6 or visible.sum() < 48:
        return None
    def resize(image):
        return cv.resize(image, (48,48), interpolation=cv.INTER_AREA)
    src, out, ref = map(resize,(original,edited,target))
    support = resize(visible.astype(np.float32)) > .95
    changed = support & (cv.absdiff(out,src).mean(axis=2) > 32)
    if changed.sum() < max(100, .25*support.sum()):
        return None
    # A second pass may require unchanged parts of the subject to agree too.
    if whole:
        changed = support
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
    if not alias and (score < .75 or error > 28):
        # Geometry supplies a pose, never a vote. Compare the full changed
        # support at the same resolution and require the same photometric gates.
        projected = perspective(target, edited, changed)
        if projected is not None:
            other, residual = register(out, resize(projected), changed)
            if other >= .75 and residual <= 28 and other > score and residual < error:
                # A textured fragment can determine a perfectly plausible
                # pose. Check that same pose on the whole visible subject.
                full, loss = register(out, resize(projected), support)
                prior, _ = register(out, src, support)
                if full >= .75 and loss <= 28 and full > prior+.1:
                    score, error = other, residual
    # Apply the same geometric countercheck to every candidate, including
    # affine matches. A perspective change of the old subject is not a swap.
    if score >= .75 and error <= 28 and score > before+.1:
        prior = perspective(original, edited, changed)
        if prior is not None:
            before = max(before, register(out, resize(prior), changed)[0])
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


def matches_target(row):
    _,_,score,error,source,alias = row
    return bool(not alias and score >= .75 and error <= 28 and score > source+.1)


def stretched_texture(pairs, rows, target, quorum):
    # Check direct full-support texture before any affine/perspective recovery.
    # A genuine zoom or translation preserves aspect and normalised contours.
    def resize(im):
        return cv.resize(im,(48,48),interpolation=cv.INTER_AREA)
    ref = resize(target)
    locked = []
    for (src, _, mask), row in zip(pairs, rows):
        if row is None or not matches_target(row):
            continue
        support = resize(mask.astype(np.float32)) > .95
        score, error = register(row[0], ref, support)
        if score >= .84 and error <= 19:
            locked.append((mask.shape[1]/mask.shape[0], support, row[0], resize(src)))
    if len(locked) < max(4,quorum):
        return False
    # Require two disjoint comparisons. A single bad detection or occlusion
    # cannot establish that the texture deformed with the tracking box.
    edges = []
    for i,(ratio, mask, out, src) in enumerate(locked):
        for j,(other, region, image, original) in enumerate(locked[:i]):
            common = mask & region
            if common.sum() < max(240, .5*(mask | region).sum()):
                continue
            stretch = max(ratio/other,other/ratio)
            if stretch < 1.2:
                if stretch < 1.06 or common.sum() > .85*(mask | region).sum():
                    continue
                prior, loss = register(src,original,common)
                if prior > .5 or loss < 36:
                    continue
            score, error = register(out,image,common)
            if score >= .83 and error <= 18:
                if any(edge.isdisjoint((i,j)) for edge in edges):
                    return True
                edges.append({i,j})
    return False


def verify(pairs, target):
    # A changed viewpoint can defeat image registration. Only call a mismatch
    # for a repeated, internally consistent alternative appearance.
    observations = [observe(*pair,target) for pair in pairs]
    evidence = [row for row in observations if row is not None]
    matched = sum(map(matches_target, evidence))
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
    risk = status == "matched" and stretched_texture(pairs, observations, target, quorum)
    return dict(status=status, usable=len(evidence), matched=matched, conflicts=len(conflicts),
                **({"stretched": True} if risk else {}),
                repeated=repeated, aliased=sum(row[5] for row in evidence))
