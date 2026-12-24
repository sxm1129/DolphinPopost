"""Conservative re-identification of a selected subject across independent shots."""
import numpy as np


def candidate_run(frames, similarities):
    # Confirm a unique, visually similar candidate over several consecutive
    # observations. There is deliberately no position prior across the cut.
    streak = []
    for i, rows in enumerate(frames):
        ranked = sorted(((similarities[d], d) for d in rows), key=lambda pair: -pair[0])
        if not ranked or ranked[0][0] < .83 or (len(ranked) > 1 and ranked[0][0]-ranked[1][0] < .035):
            streak.clear()
            continue
        score, best = ranked[0]
        if streak:
            prev = streak[-1][1]
            if (np.linalg.norm((prev.center-best.center)/np.maximum(prev.size, .05)) > 1.1
                    or np.max(abs(np.log(best.size/prev.size))) > .65 or best.difference(prev) > 35):
                streak.clear()
        streak.append((i, best, score))
        if len(streak) == 3:
            return streak
    return []


def features(pool):
    import torch
    from vision import local_model, embed
    torch.set_num_threads(2)
    model, processor = local_model()
    with torch.inference_mode():
        vectors = []
        for i in range(0, len(pool), 12):
            inputs = processor(images=[d.patch for d in pool[i:i+12]], return_tensors="pt")
            vectors.extend(embed(model.get_image_features(**inputs)))
    return np.asarray(vectors)


def reconnect(frames, cuts, seed, anchor, chosen, times, match, encoder=features):
    if not cuts:
        return {}
    rivals = [d for d in frames[seed] if d is not anchor and d.label == anchor.label and d.confidence >= .38]
    if len(rivals) > 12:
        return {}
    ranges = sorted({0, *cuts, len(frames)})
    shots = []
    budget = 256
    for left, right in zip(ranges, ranges[1:]):
        if left <= seed < right or right-left < 3:
            continue
        rows = []
        for frame in frames[left:min(right, left+12)]:
            candidates = [d for d in frame if d.label == anchor.label and d.confidence >= .38]
            if len(candidates) > 12 or len(candidates) > budget:
                candidates = []
            rows.append(candidates)
            budget -= len(candidates)
        shots.append((left, right, rows))
    candidates = [d for _, _, rows in shots for frame in rows for d in frame]
    if len(candidates) < 3:
        return {}
    try:
        vectors = encoder([anchor, *rivals, *candidates])
    except (ImportError, OSError):
        return {}
    # A lone detection after a cut may be the *other* person from the seed.
    affinities = vectors[1+len(rivals):] @ vectors[:1+len(rivals)].T
    scores = {d: min(1., row[0]) if np.isfinite(row).all() and
              all(row[0]-s >= .035 for s in row[1:]) else 0. for d, row in zip(candidates, affinities)}
    linked = {}
    for left, right, rows in shots:
        run = candidate_run(rows, scores)
        if not run:
            continue
        for offset, subject, _ in run:
            chosen[left+offset] = subject
        linked[left] = round(float(min(s for _, _, s in run)), 4)
        # Reset the motion prior and use the confirmed local appearance in both directions.
        for step in (-1, 1):
            last = left + run[0 if step == -1 else -1][0]
            velocity = np.zeros(2)
            for i in range(last+step, left-1 if step < 0 else right, step):
                elapsed = abs(times[i]-times[last])
                if elapsed > .8:
                    break
                d = match(run[1][1], chosen[last], frames[last], frames[i], velocity, elapsed, i-step != last)
                if d is not None:
                    velocity = .5*velocity + .5*(d.center-chosen[last].center)/elapsed
                    chosen[i], last = d, i
    return linked
