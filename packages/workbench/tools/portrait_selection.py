"""Derive conservative source anchors. Never infer identity from the replacement photo."""
import json
from pathlib import Path

import numpy as np

from subject_link import features
from subject_marks import associate, compatible, propagate


def prominence(d):
    _, y, w, h = d.box
    return w * h * (y+h)**2 * d.confidence


def consensus(frames, cuts, times, match, votes, left, right):
    # Require independent wins throughout the shot. A brief close-up, a tie
    # or two people trading prominence cannot decide which person to edit.
    if len(votes) < max(3, (right-left)*.55):
        return
    best = None
    for i, d, score in sorted(votes, key=lambda v: -v[2])[:8]:
        trace = propagate(frames, cuts, i, d, times, match)
        visible = sum(q is not None for q in trace)
        if visible < .85*(right-left) or any(trace[j] is not candidate for j, candidate, _ in votes):
            continue
        if best is None or visible > best[0]:
            best = visible, i, d
    return best and best[1:]


def primary(frames, cuts, times, match, encoder=features, max_cuts=12, max_pool=384):
    edges = sorted({0, *cuts, len(times)})
    if len(edges) > max_cuts + 1:
        return
    people = [[d for d in row if d.label == 0 and d.confidence >= .38] for row in frames]
    votes = []
    for i in range(edges[1]):
        ranked = sorted(people[i], key=prominence, reverse=True)
        if not ranked:
            continue
        best = ranked[0]
        if best.confidence < .65 or prominence(best) < .035 or min(best.size) < .03:
            continue
        if len(ranked) > 1 and prominence(ranked[1]) >= .72*prominence(best):
            continue
        votes.append((i, best, prominence(best)))
    first = consensus(frames, cuts, times, match, votes, 0, edges[1])
    if first is None:
        return
    seeds = dict([first])
    if len(edges) == 2:
        return seeds, (propagate(frames, cuts, *first, times, match), {}, set())

    # Freeze multiple reference views from the opening shot. Never let a
    # prediction in a subsequent scene become a key for the next cut.
    views = [votes[k] for k in np.linspace(0, len(votes)-1, min(6, len(votes)), dtype=int)]
    gallery = [d for _, d, _ in views]
    # A prominent rival may reappear alone. Require a positive margin over
    # all such rivals even if they are absent from the selected first frame.
    rivals = [q for i, d, _ in views for q in people[i] if q is not d and prominence(q) >= .035]
    pool = list(dict.fromkeys([*gallery, *rivals, *people[first[0]],
                               *(d for row in people[edges[1]:] for d in row)]))
    if len(pool) > max_pool:
        return
    embeddings = encoder(pool)
    if not np.isfinite(embeddings).all():
        return
    cache = dict(zip(pool, embeddings))

    def encode(rows):
        return np.asarray([cache[d] for d in rows])

    scores = dict(zip(pool, np.median(embeddings @ encode(gallery).T, axis=1)))
    for left, right in zip(edges[1:], edges[2:]):
        votes = []
        for i in range(left, right):
            ranked = sorted(people[i], key=scores.get, reverse=True)
            if not ranked:
                continue
            best = ranked[0]
            if best.confidence < .6 or scores[best] < .72 or min(best.size) < .03:
                continue
            if len(ranked) > 1 and scores[best] - scores[ranked[1]] < .05:
                continue
            if rivals and scores[best] - max(encode(rivals) @ cache[best]) < .035:
                continue
            if compatible(frames, {**seeds, i: best}, encode):
                votes.append((i, best, scores[best]))
        next_view = consensus(frames, cuts, times, match, votes, left, right)
        if next_view is None:
            return
        seeds[next_view[0]] = next_view[1]
    def cached(rows):
        missing = list(dict.fromkeys(d for d in rows if d not in cache))
        if missing:
            cache.update(zip(missing, encoder(missing)))
        return encode(rows)

    merged = associate(frames, cuts, seeds, times, match, cached)
    return (seeds, merged) if merged else None


def continuous(frames, cuts, order, count, fps, match, encoder=features, max_cuts=12, max_pool=384):
    # A pan or a turn can resemble a dissolve. Keep the measured shot breaks
    # for segmentation. Never bridge a pixel cut, gap or uncertain identity.
    if not cuts or len(cuts) >= max_cuts:
        return
    try:
        data = json.loads(Path('ref/measure.json').read_text(encoding='utf-8'))
        if data['source']['frames'] != count or abs(data['source']['fps'] - fps) > .001:
            return
        soft = {b['frame'] for b in data['boundaries']
                if b['kind'] == 'dissolve' and 0 <= b['confidence'] < .5}
    except (OSError, ValueError, TypeError, KeyError):
        return
    if any(order[i] not in soft or order[i-1]+1 != order[i] for i in cuts):
        return

    times = [i/fps for i in order]
    single = primary(frames, set(), times, match, max_cuts=max_cuts, max_pool=max_pool)
    if not single:
        return
    trace = single[1][0]
    if not all(trace):
        return
    for start in (0, len(trace)-1):
        other = propagate(frames, set(), start, trace[start], times, match)
        if any(a is not b for a, b in zip(trace, other)):
            return
    pairs = [trace[j] for i in sorted(cuts) for j in (i-1, i)]
    if any(a.difference(b) > 10 for a,b in zip(pairs[::2], pairs[1::2])):
        return
    vectors = encoder(pairs)
    if not np.isfinite(vectors).all() or any(a @ b < .93 for a,b in zip(vectors[::2], vectors[1::2])):
        return
    seeds = {}
    for left,right in zip([0,*sorted(cuts)], [*sorted(cuts),len(trace)]):
        candidates = [i for i in range(left,right) if trace[i].confidence >= .65 and
                      all(d is trace[i] or d.label != 0 or prominence(d) < .72*prominence(trace[i])
                          for d in frames[i])]
        if len(candidates) < max(3, (right-left)*.55):
            return
        index = max(candidates, key=lambda i: prominence(trace[i]))
        seeds[index] = trace[index]
    return seeds, (trace, {}, set())
