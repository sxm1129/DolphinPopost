"""Bidirectional source segmentation and attribution of intersecting prompts."""
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from subject_masks import HEIGHT, WIDTH, Segmenter, region


@dataclass
class Layer:
    index: int
    mask: np.ndarray
    label: int
    confidence: float
    resolved: bool
    confirmed: bool


@dataclass
class Observation:
    gray: np.ndarray
    target: np.ndarray
    layers: list


def confirmed_in_crop(frame, box, label, detect):
    """Re-detect with a local field of view before considering a nested part."""
    rows, cols = frame.shape[:2]
    x, y, w, h = np.array(box) * [cols, rows, cols, rows]
    radius = int(max(w, h)*1.5)
    u, v = int(x+w/2), int(y+h/2)
    left, top = max(0, u-radius), max(0, v-radius)
    for kind, _, (a,b,c,d) in detect(frame[top:v+radius, left:u+radius]):
        if kind != label:
            continue
        common = max(0, min(x+w,left+c)-max(x,left+a))*max(0, min(y+h,top+d)-max(y,top+b))
        if common >= .5*np.sqrt(w*h*(c-a)*(d-b)):
            return True
    return False


def observe(segmenter, frame, point, detections, detect):
    target, objects = segmenter.measure(frame, point["box"], point["others"])
    layers = []
    for index, mask, resolved in objects:
        box = point["others"][index]
        rows = [d for d in detections if d.box == box]
        row = max(rows, key=lambda d: d.confidence)
        # A zoomed detection, even a weak one, contradicts part ownership.
        independent = len(rows) != 1 or (resolved and index in point.get("embedded", [])
                       and confirmed_in_crop(frame, box, row.label, detect))
        layers.append(Layer(index, mask, row.label, row.confidence, resolved, independent))
    gray = cv.cvtColor(cv.resize(frame, (WIDTH, HEIGHT), interpolation=cv.INTER_AREA), cv.COLOR_BGR2GRAY)
    return Observation(gray, target, layers)


def project(current, neighbour, flow):
    """Backward sample a neighbour, rejecting motion and brightness disagreements."""
    grid = np.indices(current.gray.shape, np.float32)[::-1].transpose(1, 2, 0)
    mapping = grid + flow.calc(current.gray, neighbour.gray, None)
    back = flow.calc(neighbour.gray, current.gray, None)
    inverse = cv.remap(back, mapping, None, cv.INTER_LINEAR)
    residual = np.linalg.norm(mapping + inverse - grid, axis=2)
    delta = cv.absdiff(current.gray, cv.remap(neighbour.gray, mapping, None, cv.INTER_LINEAR))
    valid = (residual <= 1.5) & (delta <= 24)
    valid &= (mapping[:,:,0] >= 0) & (mapping[:,:,0] < WIDTH-1)
    valid &= (mapping[:,:,1] >= 0) & (mapping[:,:,1] < HEIGHT-1)
    def warp(mask):
        return cv.remap(mask, mapping, None, cv.INTER_NEAREST) != 0
    return valid, warp(neighbour.target), [(layer.label, warp(layer.mask)) for layer in neighbour.layers], mapping-grid


def moves_with_target(layer, target, sides):
    support = layer.mask != 0
    if len(sides) != 2:
        return False
    common = support & sides[0][0] & sides[1][0]
    # The same patch must survive registration in both directions. Require
    # majority support for a suspected person, even when motion looks rigid.
    if common.sum() < max(10, support.sum() * (.5 if layer.label == 0 else .1)):
        return False
    ring = (cv.dilate(layer.mask, np.ones((13,13),np.uint8)) != 0) & ~support & (target != 0)
    carried = []
    for valid, warped, peers, motion in sides:
        # Require actual correspondences on BOTH the suspected part and
        # adjacent target, including for a part touching the silhouette.
        matched, around = valid & support, valid & ring
        if matched.sum() < 10 or around.sum() < 24:
            return False
        if any(kind == layer.label and peer[support].mean() >= .25 for kind, peer in peers):
            return False
        # Occlusion can hide independently moving pixels on just one side.
        adjacent = np.median(motion[around], axis=0)
        if any(np.linalg.norm(np.median(motion[area], axis=0) - adjacent) > 2
               for area in (matched, common)):
            return False
        carried.append(min(warped[matched].mean(), warped[common].mean()))
    # A possible person requires full support on both sides of the observation.
    return min(carried) >= .95 if layer.label == 0 else max(carried) >= .9


def refine(points, observations):
    # Always use the unmodified measurements in both directions. Recurrent
    # propagation of an erroneous mask can otherwise contaminate an entire shot.
    flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_FAST)
    # A detection may have no editable pixels after occlusion. Validate the
    # original measurements before letting them vote on either neighbour.
    raw = [Segmenter.planes(p["box"], obs.target, [layer.mask for layer in obs.layers])
           if obs is not None else None for p, obs in zip(points, observations)]
    for i, (point, obs) in enumerate(zip(points, observations)):
        if raw[i] is None:
            point["box"] = None
            point.pop("embedded", None)
            continue
        sides = []
        for j in (i-1, i+1):
            if not 0 <= j < len(points) or raw[j] is None:
                continue
            if points[max(i,j)].get("cut") or abs(points[j]["t"]-point["t"]) > .26:
                continue
            sides.append(project(obs, observations[j], flow))
        target = obs.target.copy()
        if len(sides) == 2:
            (valid_a,a,_,_), (valid_b,b,_,_) = sides
            inside = np.zeros_like(target, bool)
            inside[region(point["box"])] = True
            # Only amend local contours. Do not invent missing subjects.
            near = cv.dilate(target, np.ones((11,11),np.uint8)) != 0
            target[inside & valid_a & valid_b & a & b & near] = 1
            edge = cv.erode(obs.target, np.ones((3,3),np.uint8)) == 0
            target[edge & valid_a & valid_b & ~a & ~b] = 0
        planes = (Segmenter.planes(point["box"], target, [layer.mask for layer in obs.layers])
                  if len(sides) == 2 else raw[i])
        if planes is None:
            point["box"] = None
            point.pop("embedded", None)
            continue
        point.update(planes)
        if len(sides) == 2:
            point["temporal"] = True
        for layer in obs.layers:
            if not layer.resolved:
                continue
            support = layer.mask != 0
            coverage = obs.target[support].mean()
            # A prompt that segments the target itself is not independent
            # evidence of damage. Keep the entire protection in the render.
            if coverage >= .5 or (coverage > .08 and layer.confidence < .6):
                point.setdefault("contested", []).append(layer.index)
            if (len(sides) != 2 or layer.confirmed or layer.index not in point.get("embedded", [])
                    or coverage < (.95 if layer.label == 0 else .5)):
                continue
            if moves_with_target(layer, obs.target, sides):
                point.setdefault("parts", []).append(layer.index)
    for i, point in enumerate(points):
        if point.get("temporal") and (not points[i-1]["box"] or not points[i+1]["box"]):
            point.update(raw[i])
            point.pop("temporal")
            point.pop("parts", None)
