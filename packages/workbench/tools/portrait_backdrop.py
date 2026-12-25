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
        locked = self.bank[lo][3] | self.bank[hi][3]
        rim &= ~locked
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
        def footprint(mask):
            return cv.resize(mask.astype(np.uint8)*255, source.shape[::-1], interpolation=cv.INTER_AREA) > 0

        seeds = footprint(ridge)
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
        # A single bright sample without adjacent strand evidence is
        # ambiguous (e.g. a reflection on another subject).
        seeds &= cv.boxFilter(seeds.astype(np.uint8),-1,(3,3),normalize=False) >= 2
        if not seeds.any():
            return 0
        feather = np.ones((2*max(1,reach//2)+1,)*2,np.uint8)
        # A strand tip can fall between two cells, or in a one-cell notch
        # between the source and return exclusions. Keep the full-resolution
        # contrast test. A tip cannot seed an independent repair.
        strand = ridge | ((strength > 16) & (cv.absdiff(u,cv.medianBlur(u,3)) > 14))
        tip = footprint(cv.dilate(strand.astype(np.uint8),kernel))
        tip &= outside & disputed & (shared == 0) & (mass > .2)
        tip_radius = np.ones((2*reach+5,)*2, np.uint8)
        near = cv.dilate(seeds.astype(np.uint8),tip_radius) != 0
        rim &= near
        rim &= (~veto | disputed) & (~blocked | contact | tip)
        # The spatial fill inside the vacated head can be a flat swatch
        # spanning a changing background. Re-estimate colour, never alpha.
        interior = near & vacated & blocked & ~veto & ~locked & (patch[:,:,3] > 190)
        y,x = np.nonzero(rim | interior)
        if not len(x):
            return 0

        # Require independent observations of both the old head and the
        # revealed background at this position. A pan with no corresponding
        # exposed texture, a tracking loss, or a cut must not supply colour.
        seen = np.zeros(len(x),np.int32)
        candidates, distant, clocks = [], [], []
        expected = edit[y,x].astype(np.int16)
        for j,(owned,clear,_,_) in self.bank.items():
            distance = abs(j-i)/self.fps
            if self.plates[j].scene != self.plates[lo].scene or not .08 <= distance <= 3.2:
                continue
            donor = self.plates[j].image[y,x].astype(np.int16)
            donor[~clear[y,x]] = -256
            if distance <= 1.6:
                seen += owned[y,x]
                candidates.append(donor)
                clocks.append(j)
            else:
                distant.append(donor)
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
        # A long hold at the start of a shot may leave no nearby clear
        # view. Never override conflicting evidence. Only fill from a
        # stable, independently observed cluster in that same shot.
        # Only occluded observations carry the negative sentinel. A single
        # glint is inconclusive, but two visible disagreements veto reuse.
        conflict = ((samples[:,:,0] >= 0) & (error >= 24)).sum(0) >= 2
        held = (seen >= 2) & ~take & ~conflict & ((error < 24).sum(0) < 2)
        if held.any() and len(distant) >= 3:
            views = np.stack(distant)[:,held]
            valid = np.abs(views-expected[held]).max(2) < 24
            ordered = np.sort(np.where(valid[:,:,None],views,256),axis=0)
            centre = ordered[valid.sum(0)//2,np.arange(ordered.shape[1])]
            valid &= np.abs(views-centre).max(2) < 11
            take[held] = valid.sum(0) >= 3
            mean[held] = (views*valid[:,:,None]).sum(0) / np.maximum(1,valid.sum(0)[:,None])
            valid_seeds[y,x] = take & seeds[y,x]
        # A past or future frame next to the current frame may corroborate
        # one clear observation inside a supported rim. Require distinct
        # clocks and never use this pair to seed or extend the repair.
        supported = cv.dilate(valid_seeds,tip_radius) != 0
        gaps = ~take & seeds[y,x] & (seen >= 2) & supported[y,x]
        if gaps.any():
            clocks = np.asarray(clocks)
            for j,(_,clear,_,_) in self.bank.items():
                if self.plates[j].scene != self.plates[lo].scene or not 0 < abs(j-i)/self.fps < .08:
                    continue
                local = gaps & clear[y,x] & ~take
                if not local.any():
                    continue
                adjacent = self.plates[j].image[y[local],x[local]].astype(np.int16)
                compatible = (np.abs(adjacent-expected[local]).max(1) < 14)
                aligned = np.abs(samples[:,local]-adjacent).max(2)
                aligned[np.abs(clocks-j)/self.fps < .08] = 256
                nearest = aligned.argmin(0)
                support = samples[nearest,local]
                inside = compatible & (aligned.min(0) < 16) & (error[nearest,local] < 18)
                fill = np.flatnonzero(local)[inside]
                take[fill] = True
                mean[fill] = (support[inside]+adjacent[inside])*.5

        # Do not propagate the fringe of an unsubstantiated seed.
        supported_tip = tip & supported
        repaint = take & interior[y,x] & supported[y,x]
        better = np.abs(mean-expected).max(1) < np.abs(patch[y,x,:3]-expected).max(1)
        repaint &= better
        patch[y[repaint],x[repaint],:3] = np.rint(mean[repaint]).astype(np.uint8)
        neighbours = cv.dilate(supported_tip.astype(np.uint8),kernel) != 0
        core = cv.dilate(valid_seeds,feather)[y,x] != 0
        take &= rim[y,x] & (core | neighbours[y,x])
        y,x = y[take],x[take]
        patch[y,x,:3] = np.rint(mean[take]).astype(np.uint8)
        # Taper weak margins against the current frame while retaining full
        # opacity over individual bright strands lost at the mask resolution.
        strong = (cv.dilate(valid_seeds,kernel)[y,x] != 0) | supported_tip[y,x]
        peak = cv.resize(cv.dilate(delta,kernel),source.shape[::-1],interpolation=cv.INTER_AREA)
        coverage = np.minimum(255,24*peak[y,x].astype(np.int16))
        opacity = np.where(strong,255,coverage)
        # Where a smooth exposure ramp already agrees in both frames,
        # don't turn the resampling margin into a hard rectangular step.
        slope = cv.resize(detail,source.shape[::-1],interpolation=cv.INTER_AREA)
        quiet_ramp = ~core[take] & (slope[y,x] > 12) & (peak[y,x] < 16) & (change[y,x] < 10)
        opacity[quiet_ramp] //= 4
        patch[y,x,3] = opacity
        return int(np.count_nonzero(opacity))
