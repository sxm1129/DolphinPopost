"""Associate several user-selected views of one subject on the source clock."""
import json
import math
from pathlib import Path

import numpy as np

from subject_link import features, reconnect, recover


def boundaries(count, fps):
    """Use the measured template only when it describes this exact CFR timeline."""
    path = Path("template/template.json")
    if not path.is_file():
        return set()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return set()
        canvas = data.get("canvas")
        if not isinstance(canvas, dict):
            return set()
        rate = canvas.get("fps")
        shots = data.get("shots", [])
        if not isinstance(shots, list) or any(not isinstance(s, dict) for s in shots):
            return set()
        lengths = [s.get("frames") for s in shots]
        if (type(data.get("frames")) is not int or data.get("frames") != count or
                type(rate) not in (int, float) or not math.isfinite(rate) or abs(rate - fps) > .001 or
                any(type(n) is not int or n < 1 for n in lengths) or sum(lengths) != count):
            return set()
        return set(map(int, np.cumsum(lengths[:-1])))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return set()


def compatible(rows, seeds, encode):
    # User marks can bridge a bigger change of view than an automatic match.
    # Still reject an unrelated appearance or a better match to a bystander.
    anchors = list(seeds.values())
    if any(d.label != anchors[0].label for d in anchors):
        return False
    rivals = [[d for d in rows[i] if d is not seed and d.label == seed.label and d.confidence >= .38]
              for i, seed in seeds.items()]
    if any(len(row) > 12 for row in rivals):
        return False
    pool = anchors + [d for row in rivals for d in row]
    embeddings = encode(pool)
    if not np.isfinite(embeddings).all():
        return False
    vectors = dict(zip(pool, embeddings))
    for k, d in enumerate(anchors[1:], 1):
        # Validate every pair so an intermediate view cannot bridge unrelated identities.
        for j in range(k):
            ref = anchors[j]
            similarity = vectors[ref] @ vectors[d]
            if similarity < .65:
                return False
            for a, other in [(d, rivals[j]), (ref, rivals[k])]:
                if any(vectors[a] @ vectors[r] > similarity + .035 for r in other):
                    return False
    return True


def propagate(frames, cuts, start, anchor, times, match):
    chosen = [None]*len(times)
    chosen[start] = anchor
    for step in (1, -1):
        last, velocity = start, np.zeros(2)
        for i in range(start+step, len(times) if step == 1 else -1, step):
            elapsed = abs(times[i]-times[last])
            if max(i, i-step) in cuts or elapsed > .8:
                break
            d = match(anchor, chosen[last], frames[last], frames[i], velocity, elapsed, i-step != last)
            if d is not None:
                weight = min(.65, 5*elapsed)
                velocity = (1-weight)*velocity + weight*(d.center-chosen[last].center)/elapsed
                chosen[i], last = d, i
    return chosen


def verify_returns(frames, cuts, chosen, times, recovered, match, support):
    # Two independently confirmed runs may be separated by a momentary
    # appearance change. Require the same detection from both directions
    # at every probe. Never fabricate a box or use a repaired run as a seed.
    ordered = sorted(recovered)
    for left, right in zip(ordered, ordered[1:]):
        if right == left+1 or times[right]-times[left] > 2*.8:
            continue
        if any(i in cuts for i in range(left+1, right+1)) or any(chosen[left+1:right]):
            continue
        window = slice(left, right+1)
        forward = propagate(frames[window], set(), 0, chosen[left], times[window], match)
        backward = propagate(frames[window], set(), right-left, chosen[right], times[window], match)
        if all(a in support and a is b for a, b in zip(forward, backward)):
            chosen[window] = forward
            recovered.update(range(left+1, right))


def associate(frames, cuts, seeds, times, match, encoder=features):
    cache = {}

    def encode(batch):
        missing = list(dict.fromkeys(d for d in batch if d not in cache))
        if missing:
            cache.update(zip(missing, encoder(missing)))
        return np.asarray([cache[d] for d in batch])

    if not compatible(frames, seeds, encode):
        return None
    chosen = [None]*len(times)
    for i, anchor in seeds.items():
        local = propagate(frames, cuts, i, anchor, times, match)
        for j, d in enumerate(local):
            if d is not None:
                if chosen[j] is not None and chosen[j] is not d:
                    # Contradictory traces must not become a gap eligible for recovery.
                    return None
                chosen[j] = d

    edges = sorted({0, *cuts, len(times)})
    start = next(iter(seeds))
    linked = reconnect(frames, cuts, start, seeds[start], chosen, times, match, encode, marks=seeds)
    # Several marked shots can contribute more than 64 bystanders, even on
    # a short clip. Include all negatives or abstain, never silently drop one.
    support = set()
    recovered = recover(frames, cuts, chosen, times, encode, max_rivals=max(64, 3*len(times)), support=support)
    verify_returns(frames, cuts, chosen, times, recovered, match, support)
    for left, right in zip(edges, edges[1:]):
        visible = False
        for i in range(left, right):
            if chosen[i] is not None:
                if visible and i >= left+2 and chosen[i-1] is None and chosen[i-2] is None and i not in seeds:
                    recovered.add(i)
                visible = True
    return chosen, linked, recovered
