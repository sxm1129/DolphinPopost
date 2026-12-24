"""Resolve sampling artifacts on small protected islands without averaging damage over time."""
import cv2 as cv
import numpy as np

from scene_context import source_support
from subject_masks import HEIGHT, WIDTH, decode


# A single changed pixel exceeds the existing 8% review boundary at these sizes.
MAX_PIXELS = 12


def native_changes(paths, t, reference, result, span, *, single=False):
    """Decode only the suspect instant and its two immediate neighbours.

    A seek can land on the wrong frame. Check timestamps and reproduce both
    downsampled inputs before trusting any higher resolution measurement.
    """
    captures = []
    try:
        for path in paths:
            captures.append(cv.VideoCapture(path))
        fps = captures[0].get(cv.CAP_PROP_FPS)
        if not 0 < fps <= 1000 or abs(captures[1].get(cv.CAP_PROP_FPS)-fps) > 1e-5:
            return None
        step = 1/fps
        if not single and (t-step < span["from"]-1e-6 or t+step >= span["to"]-1e-6):
            return None
        rows, cols = reference.shape[:2]
        for cap in captures:
            if not cap.set(cv.CAP_PROP_POS_MSEC, 1000*max(0, t-2*step)):
                return None
        changes = []
        for at in ((t,) if single else (t-step, t, t+step)):
            pair = []
            for cap, probe in zip(captures, (reference, result)):
                for _ in range(4):
                    if not cap.grab():
                        return None
                    stamp = cap.get(cv.CAP_PROP_POS_MSEC)/1000
                    if stamp >= at-1e-5:
                        break
                if abs(stamp-at) > 1e-5:
                    return None
                ok, frame = cap.retrieve()
                if not ok or frame is None:
                    return None
                h,w = frame.shape[:2]
                if (w < max(WIDTH,2*cols) or h < max(HEIGHT,2*rows) or w*h > 4096*2160
                        or (pair and frame.shape != pair[0].shape)
                        or (changes and (h,w) != changes[0].shape)):
                    return None
                if at == t and not np.array_equal(cv.resize(frame,(cols,rows),interpolation=cv.INTER_AREA),probe):
                    return None
                pair.append(frame)
            changes.append(cv.absdiff(*pair).sum(axis=2,dtype=np.uint16) > 96)
        return step, changes
    except cv.error:
        return None
    finally:
        for cap in captures:
            cap.release()


class ProtectionDetail:
    """One bounded decoder cache per window, shared by tracking and scene probes."""

    def __init__(self, paths, track, window, aligned):
        self.paths = paths
        self.span = span = window["reference"]
        self.points = [p for p in track["points"] if span["from"]-1e-6 <= p["t"] < span["to"]-1e-6]
        self.enabled = (aligned and track.get("segmentation") == "sam2" and window["edit"].get("protect")
                        and window["edit"].get("target") in ("person","object")
                        and all(abs(window["other"][k]-span[k]) <= 1e-6 for k in ("from","to")))
        self.key = self.native = None
        self.rows = []
        self.samples = {}
        self.proofs = []
        self.seeks = 0

    def _stable(self, t, step, island):
        # Interpolation unions two planes. An island supplied by only one
        # endpoint does not establish visibility on the other side.
        left = next((i for i in reversed(range(len(self.points))) if self.points[i]["t"] <= t-step+1e-6), None)
        right = next((i for i,p in enumerate(self.points) if p["t"] >= t+step-1e-6), None)
        if left is None or right is None:
            return False
        for i in range(left,right+1):
            p = self.points[i]
            if (not p.get("box") or not p.get("protected") or p.get("cut") or p.get("recovered")
                    or "reidentified" in p or (i > left and p["t"]-self.points[i-1]["t"] > .26)
                    or not decode(p["protected"])[island].all()):
                return False
        return True

    def check(self, t, reference, result, pixels, changed, *, tracking=False):
        size = int(pixels.sum())
        raw = changed/size
        if not self.enabled or not changed or size > MAX_PIXELS or len(self.rows) >= 63:
            return raw
        # Work from the original segmentation plane, not an upscaled copy
        # of the 320px probe. Never pool different islands or a large
        # neighbour clipped down to a sliver by a tracking rectangle.
        support = source_support(self.points,t,(HEIGHT,WIDTH))
        if support is None:
            return raw
        labels = cv.connectedComponents(support[-1],ltype=cv.CV_16U)[1]
        interpolation = cv.INTER_NEAREST if tracking else cv.INTER_NEAREST_EXACT
        projected = cv.resize(labels,pixels.shape[::-1],interpolation=interpolation)
        ids = np.unique(projected[pixels])
        if len(ids) != 1 or not ids[0] or not np.array_equal(projected == ids[0],pixels):
            return raw
        island = labels == ids[0]
        if island.sum() > 4*MAX_PIXELS:
            return raw
        key = (t, id(reference), id(result))
        if key != self.key:
            # Reserve the final six reads for the independent semantic probes.
            if self.seeks >= (6 if tracking else 12):
                return raw
            self.seeks += 1
            self.key = key
            self.native = native_changes(self.paths,t,reference,result,self.span)
        if self.native is None:
            return raw
        step, (before,current,after) = self.native
        region = cv.resize(island.astype(np.uint8),current.shape[::-1],interpolation=cv.INTER_NEAREST_EXACT) != 0
        total = int(region.sum())
        if total <= size:
            return raw
        damage = int(current[region].sum())
        neighbors = 0
        if self._stable(t,step,island):
            # Several source islands can contribute to one downsampled pixel
            # even if only one contains its centre. Check every protected
            # contributor before attributing the change to outside blending.
            plane = cv.resize(support[-1],current.shape[::-1],interpolation=cv.INTER_NEAREST_EXACT)
            hits = cv.resize((plane & current).astype(np.float32),pixels.shape[::-1],interpolation=cv.INTER_AREA)
            if damage or not hits[pixels].any():
                neighbors = sum(not frame[region].any() for frame in (before,after))
        # Only a fully intact native island across three visible frames can
        # explain away a hit. A single damaged native pixel still forces review.
        cleared = damage == 0 and neighbors == 2
        if cleared:
            self.proofs.append(dict(at=t,cells=np.flatnonzero(island).tolist()))
        score = damage/total if damage or cleared else raw
        row = dict(at=t, pixels=size, changed=int(changed), nativePixels=total,
                   nativeChanged=damage, neighbors=neighbors)
        self.rows.append((score,cleared,row))
        return score

    def confirm(self):
        """A different frame may hide damage below the downsampling threshold."""
        if not self.proofs:
            return 0.
        worst = None
        for t,(ref,out) in self.samples.items():
            support = source_support(self.points,t,(HEIGHT,WIDTH))
            if support is None:
                continue
            labels = cv.connectedComponents(support[-1],ltype=cv.CV_16U)[1]
            tiny = np.flatnonzero(np.bincount(labels.ravel())[1:] <= 4*MAX_PIXELS)+1
            if not tiny.size:
                continue
            native = native_changes(self.paths,t,ref,out,self.span,single=True) if self.seeks < 24 else None
            self.seeks += 1
            if native is None:
                # Reading failed or too many seeks. Reinstate the original
                # alerts; a partially checked window cannot justify a pass.
                self.proofs.clear()
                self.rows = [(r["changed"]/r["pixels"] if ok else score, False,
                              {**r,"neighbors":0} if ok else r) for score,ok,r in self.rows]
                return max(row[0] for row in self.rows)
            delta = native[1][0]
            ids = cv.resize(labels,delta.shape[::-1],interpolation=cv.INTER_NEAREST_EXACT)
            sizes = np.bincount(ids.ravel(),minlength=int(labels.max())+1)
            changes = np.bincount(ids[delta],minlength=len(sizes))
            for i in tiny[changes[tiny] > 0]:
                score = float(changes[i]/sizes[i])
                if worst is None or score > worst[0]:
                    worst = (score,False,dict(at=t,pixels=0,changed=0,nativePixels=int(sizes[i]),
                                              nativeChanged=int(changes[i]),neighbors=0))
        if worst is not None:
            self.rows.append(worst)
            return worst[0]
        return 0.

    def summary(self):
        if not self.rows:
            return {}
        worst = max(self.rows,key=lambda r:r[0])[2]
        return dict(localProtection=dict(checked=len(self.rows),cleared=len(self.proofs),**worst,
                    **(dict(proofs=self.proofs) if len(self.proofs)==len(self.rows) else {})))
