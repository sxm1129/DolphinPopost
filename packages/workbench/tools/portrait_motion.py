"""Preserve a fast foreground crossing using motion relative to the tracked head."""
import cv2 as cv
import numpy as np


class PortraitMotion:
    def __init__(self):
        # Normalise distance and speed to a 64-pixel head width. Include
        # a margin on all four sides to observe motion entering the face.
        y, x = np.ogrid[:128, :128]
        self.radius = np.maximum(abs((x-64)/32.), abs((y-58)/36.))
        self.reset()

    def reset(self):
        self.recent = []
        self.background = None
        self.remaining = 0

    def protect(self, ref, edit, source, target, veto, view, aspect, fps):
        blank = np.zeros_like(source, bool)
        if view is None or not source.any() or not target.any():
            self.reset()
            return blank
        cx, top, width = view
        sx = width/64
        sy = sx*aspect
        xf = np.array([[sx, 0, cx-64*sx], [0, sy, top-20*sy]], np.float32)

        def sample(image, method=cv.INTER_LINEAR):
            return cv.warpAffine(image, xf, (128,128), flags=cv.WARP_INVERSE_MAP | method,
                                 borderMode=cv.BORDER_REPLICATE)

        current = cv.GaussianBlur(sample(ref), (5,5), 1.2)
        self.recent.append(current)
        self.recent = self.recent[-4:]
        if len(self.recent) < 2:
            return blank
        support = sample((source & ~veto).astype(np.uint8), cv.INTER_NEAREST) != 0
        inside = support & (self.radius < .65)
        if inside.sum() < 100:
            self.reset()
            return blank
        # Backward flow is measured at current pixels, avoiding a stale
        # protection trail when a hand moves away or disappears.
        flow = cv.calcOpticalFlowFarneback(cv.cvtColor(current, cv.COLOR_BGR2GRAY),
                                           cv.cvtColor(self.recent[-2], cv.COLOR_BGR2GRAY),
                                           None, .5, 3, 15, 3, 5, 1.2, 0)
        # Once an occluder covers the face centre it can dominate the
        # median flow. Estimate head drift from the unobscured flanks.
        stable = inside
        if self.remaining:
            stable = (self.radius < .98) & support & (cv.absdiff(current, self.background).max(axis=2) < 12)
            stable &= ~cv.dilate(self.last, np.ones((11,11), np.uint8)).astype(bool)
        drift = np.median(flow[stable], axis=0) if stable.sum() >= 100 else 0.
        motion = flow-drift
        speed = np.linalg.norm(motion, axis=2)
        if np.median(speed[inside]) > 1.2 and not self.remaining:
            self.reset()
            return blank
        scale = np.clip(25/fps, .65, 1.5)
        moving = (speed > 2.4*scale) & support
        n, labels, stats, _ = cv.connectedComponentsWithStats(moving.astype(np.uint8))
        mask = np.zeros_like(moving, np.uint8)
        for k in range(1,n):
            # Require a coherent component that spans the head boundary.
            # A whole-head movement or a face expression alone cannot arm it.
            if not 180 <= stats[k,-1] <= 3300:
                continue
            part = labels == k
            if (part & (self.radius > 1.12)).sum() < 50:
                continue
            if (part & (self.radius < 1.15)).sum() < 30:
                continue
            if not self.remaining and np.linalg.norm(np.median(motion[part], axis=0)) < 4.7*scale:
                continue
            mask[part] = 1
        entering = mask.any()
        agrees = cv.absdiff(current, cv.GaussianBlur(sample(edit), (5,5), 1.2)).max(axis=2) < 36
        if self.remaining:
            changed = cv.absdiff(current, self.background).max(axis=2) > 50
            carry = cv.dilate(self.last, np.ones((7,7),np.uint8)).astype(bool)
            mask[carry & changed & agrees & support & (speed > 1.1)] = 1
        if not mask.any():
            self.remaining = max(0, self.remaining-1)
            return blank
        if not self.remaining:
            self.background = self.recent[0]
        self.remaining = max(2,round(.24*fps)) if entering else self.remaining-1
        # Only retain changing pixels within the face when the independent
        # return corroborates their appearance. Do not restore old hair or eyes.
        mask = cv.dilate(mask, np.ones((11,11), np.uint8))
        changed = cv.absdiff(current, self.background).max(axis=2) > 8
        mask &= ((changed & agrees) | (self.radius >= 1.08)).astype(np.uint8)
        mask = cv.morphologyEx(mask, cv.MORPH_CLOSE, np.ones((5,5), np.uint8))
        mask = cv.morphologyEx(mask, cv.MORPH_OPEN, np.ones((3,3), np.uint8))
        self.last = mask
        # The generated hand may lead or trail the original by several
        # pixels. Reject exposed return-only pixels in its local wake.
        # Do not use the dilated mask as evidence for the next frame.
        detached = cv.dilate(mask, np.ones((39,39), np.uint8)) != 0
        detached &= (self.radius > .78) & (self.radius < 1.6)
        def restore(region):
            return cv.warpAffine(region, xf, (ref.shape[1],ref.shape[0]), flags=cv.INTER_NEAREST) != 0
        ghost = restore(detached.astype(np.uint8)) & ~source & target
        # Conversely, a shifted return may classify the wrist as vacated
        # background. Keep the current source motion out of plate repairs.
        passing = detached & support & (speed > 1.1*scale)
        passing &= cv.absdiff(current, self.background).max(2) > 28
        wrist = restore(passing.astype(np.uint8)) & source & ~target
        moving = restore(mask) | ghost | wrist
        # A brief hole inside the occluder should not expose a patch of
        # the model's face. Only bridge gaps enclosed by current evidence.
        span = 2*max(1,round(width*.065))+1
        kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE,(span,2*max(1,round(width*.065*aspect))+1))
        return cv.morphologyEx(moving.astype(np.uint8), cv.MORPH_CLOSE, kernel) != 0



def retain_foreground(alpha, moving):
    # Motion is estimated on a small grid. Use the local fraction of
    # corroborating pixels instead of punching rectangular holes in the
    # replacement face. A solid interior still keeps the full original.
    if not moving.any():
        return
    confidence = cv.GaussianBlur(moving.astype(np.float32), (0,0), 1.8)
    alpha[:] = np.rint(alpha*(1-confidence)).astype(np.uint8)
