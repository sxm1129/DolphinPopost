"""Recover exposed hairline background from the original shot, never a prior repair."""
import cv2 as cv
import numpy as np

from subject_masks import decode, region
from track_edit import overlap


def head_band(shape, view, aspect):
    cx, top, width = view
    y, x = np.ogrid[:shape[0], :shape[1]]
    return (abs(x-cx) < .8*width) & (y >= top-.12*width*aspect) & (y < top+.75*width*aspect)


class PortraitBackdrop:
    """Separate a disputed edge of a measured neighbour from its protected interior."""

    def __init__(self, plates, points, heads, fps, aspect):
        self.plates = plates
        self.fps, self.aspect = fps, aspect
        self.bank = {}
        for i, head in heads.items():
            point = points[i]
            body = decode(point["mask"]) != 0
            protected = decode(point["protected"]) != 0 if point.get("protected") else np.zeros_like(body)
            clear = ~(body | protected)
            measured = np.zeros_like(body)
            locked = np.zeros_like(body)
            for rect in point["others"]:
                roi = region(rect)
                clear[roi] = False
                # Only intersecting detections receive a segmentation prompt.
                # Another neighbour can contribute part of the pooled mask
                # even in a completely unmeasured rectangle.
                if overlap(rect, point["box"]) and 0 < protected[roi].mean() < .97:
                    measured[roi] |= protected[roi]
                else:
                    locked[roi] = True
            locked |= protected & ~measured
            owned = body & ~protected & head_band(body.shape, head, aspect)
            self.bank[i] = (owned, clear, measured, locked)

    def recover(self, i, lo, hi, pair, edit, source, target, veto, blocked, moving, view, pixels, patch):
        if (not pixels.any() or not veto.any() or not target.any()
                or self.plates[lo].scene != self.plates[hi].scene):
            return 0
        width = view[2]
        reach = min(7, max(2, round(.1*width)))
        # Never relax model alpha. A local background patch may cover the
        # seam on both sides, but cannot cross a hand or a replacement.
        rim = head_band(source.shape, view, self.aspect) & ~target & ~moving & (patch[:,:,3] == 0)
        rim &= ~(self.bank[lo][3] | self.bank[hi][3])
        measured = self.bank[lo][2] | self.bank[hi][2]
        disputed = cv.dilate(measured.astype(np.uint8), np.ones((5,5),np.uint8)) != 0
        contact = disputed & rim & veto & ~source
        if not contact.any():
            return 0
        vacated = source & ~target & ~moving & ((pixels > 190) | (patch[:,:,3] > 190))
        rim &= cv.dilate(vacated.astype(np.uint8), np.ones((2*reach+1,)*2,np.uint8)) != 0
        if not rim.any():
            return 0

        # Score fine strands before downsampling. Only a source edge
        # disappearing against a substantially smoother return is eligible.
        a, b = np.hsplit(pair, 2)
        kernel = np.ones((3,3), np.uint8)
        u,v = [cv.cvtColor(m,cv.COLOR_BGR2GRAY) for m in (a,b)]
        detail = cv.morphologyEx(v,cv.MORPH_GRADIENT,kernel)
        strength = cv.subtract(cv.morphologyEx(u,cv.MORPH_GRADIENT,kernel), detail)
        delta = cv.absdiff(u,v)
        # Distinguish shared fine texture from a smooth lighting gradient.
        unchanged = (delta < 13) & (cv.absdiff(v, cv.medianBlur(v,5)) > 10)
        shared = cv.resize(unchanged.astype(np.float32),source.shape[::-1],interpolation=cv.INTER_AREA)
        change = cv.resize(delta, source.shape[::-1], interpolation=cv.INTER_AREA)
        rim &= (change > 0) & ((shared == 0) | ((shared < .25) & (change > 15)))
        ridge = (strength > 16) & (delta > 13)
        seeds = cv.resize(ridge.astype(np.uint8)*255, source.shape[::-1], interpolation=cv.INTER_AREA) > 0
        seeds &= contact & rim
        # A foreground object crossing this band is not a hairline just
        # because it was absent in earlier frames. Its footprint continues
        # away from the head. Check for unchanged background on the far side.
        quiet = (delta < 16).astype(np.float32)
        quiet = cv.resize(quiet, source.shape[::-1], interpolation=cv.INTER_AREA)
        outside = ~(source | target | moving)
        window = (2*reach+1,)*2
        mass = cv.blur(outside.astype(np.float32),window)
        seeds &= (mass > .2) & (cv.blur(quiet*outside,window) > .55*mass)
        if not seeds.any():
            return 0
        feather = np.ones((2*max(1,reach//2)+1,)*2,np.uint8)
        rim &= cv.dilate(seeds.astype(np.uint8),feather) != 0
        rim &= (~veto | disputed) & (~blocked | contact)
        y,x = np.nonzero(rim)
        if not len(x):
            return 0

        # Require independent observations of both the old head and the
        # revealed background at this position. A pan with no corresponding
        # exposed texture, a tracking loss, or a cut must not supply colour.
        seen = np.zeros(len(x),np.int32)
        candidates = []
        expected = edit[y,x].astype(np.int16)
        for j,(owned,clear,_,_) in self.bank.items():
            if self.plates[j].scene != self.plates[lo].scene or not .08 <= abs(j-i)/self.fps <= 1.6:
                continue
            seen += owned[y,x]
            donor = self.plates[j].image[y,x].astype(np.int16)
            donor[~clear[y,x]] = -256
            candidates.append(donor)
        if len(candidates) < 2:
            return 0
        # A moving highlight can coexist with a stable surface. Use the
        # return only to choose the exposed colour cluster, never as paint.
        samples = np.stack(candidates)
        error = np.abs(samples-expected).max(2)
        agree = np.zeros_like(error, dtype=bool)
        # An isolated exposure can be the closest match. Require a second
        # observation before accepting a cluster; bound the search per pixel.
        for order in error.argsort(axis=0)[:3]:
            pending = (agree.sum(0) < 2) & (seen >= 2)
            if not pending.any():
                break
            centre = samples[order[pending],pending]
            agree[:,pending] = (error[:,pending] < 24) & (np.abs(samples[:,pending]-centre).max(2) < 18)
        # A small exposure step can leave holes inside a verified patch.
        # Bridge only with three tightly clustered observations and an
        # adjacent, independently supported strand, never as a new seed.
        take = (seen >= 2) & (agree.sum(0) >= 2)
        valid_seeds = np.zeros_like(source,np.uint8)
        valid_seeds[y,x] = take & seeds[y,x]
        edge = ~take & (seen >= 2) & (cv.dilate(valid_seeds,kernel)[y,x] != 0)
        if edge.any():
            close = samples[error[:,edge].argmin(0),edge]
            agree[:,edge] = (error[:,edge] < 32) & (np.abs(samples[:,edge]-close).max(2) < 10)
            take |= edge & (agree.sum(0) >= 3)
        weights = agree/(6.+error)
        mean = (samples*weights[:,:,None]).sum(0)/np.maximum(weights.sum(0)[:,None],1e-6)
        # Do not propagate the fringe of an unsubstantiated seed.
        take &= cv.dilate(valid_seeds,feather)[y,x] != 0
        y,x = y[take],x[take]
        patch[y,x,:3] = np.rint(mean[take]).astype(np.uint8)
        # Taper weak margins against the current frame while retaining full
        # opacity over individual bright strands lost at the mask resolution.
        strong = cv.dilate(valid_seeds,kernel)[y,x] != 0
        peak = cv.resize(cv.dilate(delta,kernel),source.shape[::-1],interpolation=cv.INTER_AREA)
        patch[y,x,3] = np.where(strong,255,np.minimum(255,24*peak[y,x].astype(np.int16)))
        return len(x)
