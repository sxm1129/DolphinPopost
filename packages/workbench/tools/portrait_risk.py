"""Sparse inspection points from aligned source, return and actual composite support."""
import cv2 as cv
import numpy as np


class PortraitRisks:
    def __init__(self, fps):
        self.fps = fps
        self.events = []
        self.reset()

    def reset(self):
        self.active = {}

    def record(self, kind, frame, score):
        if score < .16:
            return
        last = self.active.get(kind)
        if not last or frame-last[-1][0] > max(1, self.fps*.16):
            last = []
            self.events.append((kind,last))
            self.active[kind] = last
        last.append((frame,score))

    def peaks(self):
        chosen = []
        for kind in ("rim", "occlusion"):
            # Centre the window on the strongest evidence. Suppress nearby
            # peaks only within a continuous track, never across a cut.
            radius = int(self.fps*.30)
            peaks = []
            for label, samples in self.events:
                if label != kind:
                    continue
                used = []
                for frame, score in sorted(samples, key=lambda item: -item[1]):
                    if any(abs(frame-p) <= 2*radius for p in used):
                        continue
                    used.append(frame)
                    peaks.append(dict(kind=kind, frame=frame, score=score,
                                      start=max(samples[0][0],frame-radius),
                                      end=min(samples[-1][0],frame+radius)))
                    if len(used) == 4:
                        break
            chosen.extend(sorted(peaks, key=lambda r: -r["score"])[:4])
        return [dict(kind=r["kind"], atSec=round(r["frame"]/self.fps, 6),
                     startSec=round(r["start"]/self.fps, 6), endSec=round(r["end"]/self.fps, 6),
                     score=round(float(r["score"])/(1.+float(r["score"])), 4))
                for r in sorted(chosen, key=lambda r: r["frame"])]

    def observe(self, frame, ref, edit, source, target, protected, moving, view, aspect, alpha, patch, pair=None):
        cx, top, width = view
        height = width*aspect
        if min(height, width) < 8 or not alpha.any():
            return
        y,x = np.ogrid[:source.shape[0], :source.shape[1]]
        dx, dy = abs(x-cx)/width, (y-top)/height
        # A moving layer projected over face pixels needs inspection even
        # when protection succeeded. Prefer frames with disagreement inside.
        crossing = (moving & ~protected & target & (dx < .56) & (dy > .08) & (dy < 1.25))
        if crossing.any():
            delta = cv.absdiff(ref,edit).max(2)
            weight = 1-dx
            strength = np.sum(((1+delta/64.) * weight)[crossing])/(width*height)
            self.record("occlusion", frame, strength*4)

        # Detect thin bright/dark ridges retained at the *old* hairline,
        # excluding protected subjects, replacement detail and repaired pixels.
        band = (dx < .82) & (dy > -.12) & (dy < .66)
        outer = cv.dilate(source.astype(np.uint8), np.ones((5,5), np.uint8)) > 0
        inner = cv.erode(source.astype(np.uint8), np.ones((5,5), np.uint8)) > 0
        rim = band & outer & ~inner & ~target & ~protected & ~moving
        if pair is not None:
            # Inspect uncertain source-only strands even when neighbouring
            # protection forbids painting them out. Never change these pixels.
            self.inspect_strands(frame, pair, band, source, target, moving, alpha, patch, width)
        if not rim.any():
            return
        def ridge(image):
            gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY)
            kernel = np.ones((3,3), np.uint8)
            return cv.max(cv.morphologyEx(gray, cv.MORPH_TOPHAT, kernel),
                          cv.morphologyEx(gray, cv.MORPH_BLACKHAT, kernel))
        retained = (1.-alpha/255.) * (1.-patch[:,:,3]/255.)
        residual = cv.subtract(ridge(ref),ridge(edit)) * retained
        peaks = residual[rim & (residual > 15)]
        if len(peaks) >= 2:
            self.record("rim",frame,peaks.sum()/(max(width,16)*6))


    def inspect_strands(self, frame, pair, band, source, target, moving, alpha, patch, width):
        # Review at the decoded pair resolution. Bright slivers vanish when
        # the underlying outlines are projected onto a low-res mask.
        h, w = pair.shape[0], pair.shape[1]//2
        scale = w/source.shape[1]
        ys, xs = np.nonzero(band)
        if not len(xs):
            return
        x, y = max(0, int(xs.min()*scale)-3), max(0, int(ys.min()*h/source.shape[0])-3)
        x2 = min(w, int((xs.max()+1)*scale)+3)
        y2 = min(h, int((ys.max()+1)*h/source.shape[0])+3)
        outer = cv.dilate(source.astype(np.uint8), np.ones((7,7),np.uint8)) != 0
        exposed = outer & band & ~(source | target | moving) & (alpha < 100) & (patch[:,:,3] < 100)
        mask = cv.resize(exposed.astype(np.uint8), (w,h), interpolation=cv.INTER_NEAREST)[y:y2,x:x2]
        if not mask.any():
            return
        a, b = [cv.cvtColor(pair[y:y2,j+x:j+x2], cv.COLOR_BGR2GRAY) for j in (0,w)]
        kernel = np.ones((5,5), np.uint8)
        response = cv.subtract(cv.morphologyEx(a, cv.MORPH_TOPHAT, kernel),
                               cv.morphologyEx(b, cv.MORPH_TOPHAT, kernel))
        flat = cv.morphologyEx(b, cv.MORPH_GRADIENT, np.ones((3,3), np.uint8)) < 22
        thin = flat & (mask > 0) & (response > 16) & (cv.absdiff(a,b) > 16)
        n, labels, stats, _ = cv.connectedComponentsWithStats(thin.astype(np.uint8))
        peak = 0.
        for idx in range(1,n):
            left, top, sw, sh, area = stats[idx]
            if 2 <= area <= width*scale*.5:
                region = np.s_[top:top+sh, left:left+sw]
                values = response[region][labels[region] == idx]
                if values.max() >= 23:
                    peak = max(peak,float(values.sum()))
        self.record('rim', frame, peak/max(300, width*scale*5))
