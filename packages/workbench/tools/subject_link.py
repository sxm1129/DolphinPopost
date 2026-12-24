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


def recover(frames, cuts, chosen, times, encoder=None):
    """Search past the short motion horizon, within each shot and in either direction."""
    recovered = set()
    edges = sorted({0, *cuts, len(frames)})
    # Keep negatives from the original selection and all other trusted views.
    # A bystander may re-enter alone, in a shot where it was never seen before.
    rivals = [d for row, subject in zip(frames,chosen) if subject is not None
              for d in row if d is not subject and d.label == subject.label]
    if len(rivals) > 64:
        return recovered
    budget = 256
    for start, end in zip(edges, edges[1:]):
        # Freeze the reference gallery. Never learn from our own predictions.
        known = [i for i in range(start, end) if chosen[i] is not None]
        if len(known) < 3:
            continue
        label = chosen[known[0]].label
        indices = [known[i] for i in np.linspace(0, len(known)-1, min(6,len(known)), dtype=int)]
        gallery = [chosen[i] for i in indices]
        searches = []
        for last, stop, step in [(known[0],start-1,-1),(known[-1],end,1)]:
            window = list(range(last+step,stop,step))
            if len(window) < 3 or abs(times[window[-1]]-times[last]) <= .8:
                continue
            # Leave at least one unobserved point. Do not interpolate through
            # a rejected local association, even if a later return is certain.
            window = [i for i in window if abs(times[i]-times[last]) > .8]
            rows = [[d for d in frames[i] if d.label == label] for i in window]
            searches.append((window, rows))
        pool = [d for _, rows in searches for row in rows for d in row]
        if len(pool) < 3 or len(pool)+len(gallery)+len(rivals) > budget:
            continue
        batch = [*gallery, *rivals, *pool]
        budget -= len(batch)
        try:
            vectors = (encoder or features)(batch)
        except (ImportError, OSError):
            continue
        affinity = vectors[-len(pool):] @ vectors[:-len(pool)].T
        scores, eligible = {}, set()
        for d, row in zip(pool, affinity):
            positive = float(np.median(row[:len(gallery)]))
            negative = max(row[len(gallery):], default=-1.)
            similar = np.median([d.difference(other) for other in gallery]) <= 32
            # A rival remains a competitor even if it cannot itself win.
            scores[d] = min(1.,positive) if np.isfinite(row).all() else 0.
            if d.confidence >= .38 and similar and positive-negative >= .035:
                eligible.add(d)
        for window, rows in searches:
            for j in range(len(rows)-2):
                if j and window[j-1] in recovered and window[j] not in recovered:
                    continue  # Never splice two unrelated runs at an unverified transition.
                run = candidate_run(rows[j:j+3], scores)
                if not run or any(d not in eligible for _,d,_ in run):
                    continue
                for offset, d, _ in run:
                    i = window[j+offset]
                    chosen[i] = d
                    recovered.add(i)
    return recovered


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
