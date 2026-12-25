"""Conservative re-identification of a selected subject across independent shots."""
import numpy as np


def clip_load_errors():
    errors = [ImportError, OSError, ValueError, RuntimeError, KeyError, TypeError]
    try:
        from safetensors import SafetensorError
        errors.append(SafetensorError)
    except Exception:
        pass
    return tuple(errors)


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


def recover(frames, cuts, chosen, times, encoder=None, *, max_rivals=64, support=None):
    """Search past the short motion horizon, within each shot and in either direction."""
    recovered = set()
    edges = sorted({0, *cuts, len(frames)})
    # Keep negatives from the original selection and all other trusted views.
    # A bystander may re-enter alone, in a shot where it was never seen before.
    rivals = [d for row, subject in zip(frames,chosen) if subject is not None
              for d in row if d is not subject and d.label == subject.label]
    if len(rivals) > max_rivals:
        return recovered
    budget = 192 + max_rivals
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
        except clip_load_errors():
            continue
        affinity = vectors[-len(pool):] @ vectors[:-len(pool)].T
        scores, eligible = {}, set()
        for d, row in zip(pool, affinity):
            positive = float(np.median(row[:len(gallery)]))
            negative = max(row[len(gallery):], default=-1.)
            similar = np.median([d.difference(other) for other in gallery]) <= 32
            # A rival remains a competitor even if it cannot itself win.
            scores[d] = min(1.,positive) if np.isfinite(row).all() else 0.
            if d.confidence >= .38 and similar and np.isfinite(row).all():
                if positive-negative >= .035:
                    eligible.add(d)
                # A weaker but still positive margin may only corroborate
                # bidirectional motion between two confirmed runs.
                if support is not None and positive >= .83 and positive-negative >= .02:
                    support.add(d)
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


def reference_scores(seed, anchor, chosen, times, rivals, candidates, encoder, evidence):
    # Only use the uninterrupted seed track. A prediction across a cut or
    # through a disappearance must never become the key to another shot.
    views = []
    for step in (-1,1):
        for i in range(seed+step, len(chosen) if step>0 else -1, step):
            d = chosen[i]
            if d is None:
                break
            if d.confidence >= .38 and d.difference(anchor) <= 32:
                views.append(i)
    if len(views) > 24:
        views = [views[k] for k in np.linspace(0,len(views)-1,24,dtype=int)]
    keys = [anchor, *rivals, *(chosen[i] for i in views)]
    vectors = encoder([*keys, *candidates])
    if not np.isfinite(vectors).all():
        return {}
    ref = vectors[:len(keys)]
    negatives = slice(1,1+len(rivals))
    trusted = []
    for k,i in enumerate(views,1+len(rivals)):
        agreement = ref @ ref[k]
        if agreement[0] >= .83 and agreement[0]-max(agreement[negatives],default=-1.) >= .035:
            trusted.append((k,i))

    scores = {}
    for d,v,row in zip(candidates, vectors[len(keys):], vectors[len(keys):] @ ref.T):
        rival = max(row[negatives],default=-1.)
        best = row[0]
        # A distinct perspective needs two separated, independently verified
        # observations. One lucky frame or a similar bystander is insufficient.
        witnesses = [(row[k],times[i]) for k,i in trusted if row[k] >= .83 and d.difference(chosen[i]) <= 32]
        for score,t in witnesses:
            if any(other >= score and abs(t-when) >= .2 for other,when in witnesses):
                best = max(best,score)
        scores[d] = min(1.,best) if best-rival >= .035 else 0.
        evidence[d] = (v,rival)
    return scores


def marked_scores(frames, marks, candidates, encoder, evidence):
    # A new shot may match a later manual view better than the first one.
    # Never add automatic links to this bank, even for subsequent shots.
    positives = list(marks.values())
    rivals = [d for i, subject in marks.items() for d in frames[i]
              if d is not subject and d.label == subject.label and d.confidence >= .38]
    refs = [*positives, *rivals]
    vectors = encoder([*refs, *candidates])
    if not np.isfinite(vectors).all():
        return {}
    scores = {}
    views = vectors[len(refs):]
    for d, vector, row in zip(candidates, views, views @ vectors[:len(refs)].T):
        similar = row[:len(positives)]
        rival = max(row[len(positives):], default=-1.)
        evidence[d] = (vector, rival)
        margin = max(similar) - rival
        scores[d] = min(1., max(similar)) if min(similar) >= .65 and margin >= .035 else 0.
    return scores


def reconnect(frames, cuts, seed, anchor, chosen, times, match, encoder=features, *, marks=None):
    if not cuts:
        return {}
    ranges = sorted({0, *cuts, len(frames)})
    shots = []
    # Reserve all trusted negatives before allocating candidate slots. Never
    # discard a bystander to fit the encoder budget (384 + up to 25 views).
    rivals = [d for row,subject in zip(frames,chosen) if subject is not None
              for d in row if d is not subject and d.label == anchor.label and d.confidence >= .38]
    if not marks and sum(d is not anchor and d.label == anchor.label and d.confidence >= .38 for d in frames[seed]) > 12:
        return {}
    budget = 256 if marks else min(256,384-len(rivals))
    if budget < 3:
        return {}
    pending = []
    for left, right in zip(ranges, ranges[1:]):
        if right-left < 3 or left <= seed < right or (marks and any(left <= i < right for i in marks)):
            continue
        # Reserve a complete consecutive run per shot before any extras.
        # Keep empty frames at their real offsets, including long lead-ins.
        pool = [[d for d in row if d.label == anchor.label and d.confidence >= .38]
                for row in frames[left:right]]
        available = {i:row for i,row in enumerate(pool) if 0 < len(row) <= 12}
        for i in range(len(pool)-2):
            if not all(j in available for j in range(i,i+3)):
                continue
            cost = sum(len(row) for row in pool[i:i+3])
            if cost > budget:
                continue
            rows = [[] for _ in pool]
            for j in range(i,i+3):
                rows[j] = available.pop(j)
            budget -= cost
            shots.append((left, right, rows))
            pending.append((rows, iter(available.items())))
            break
    # Rotate non-empty probes without ever hiding a competitor in a row.
    while budget and pending:
        remaining = []
        for rows, probes in pending:
            for offset, row in probes:
                if len(row) <= budget:
                    rows[offset] = row
                    budget -= len(row)
                    remaining.append((rows, probes))
                    break
        pending = remaining
    candidates = [d for _, _, rows in shots for frame in rows for d in frame]
    if len(candidates) < 3:
        return {}
    evidence = {}
    try:
        if marks:
            scores = marked_scores(frames, marks, candidates, encoder, evidence)
        else:
            scores = reference_scores(seed, anchor, chosen, times, rivals, candidates, encoder, evidence)
    except clip_load_errors():
        return {}
    if not scores:
        return {}
    linked = {}
    for left, right, rows in shots:
        run = candidate_run(rows, scores)
        if not run:
            continue
        for offset, subject, _ in run:
            chosen[left+offset] = subject
        linked[left] = round(float(min(s for _, _, s in run)), 4)
        # Validate local motion against the same negatives, using the three
        # frozen views of this shot to accommodate a change of perspective.
        local = {}
        if evidence:
            views = np.asarray([evidence[d][0] for _,d,_ in run])
            for row in rows:
                for d in row:
                    vector,rival = evidence[d]
                    score = float(np.median(views @ vector))
                    local[d] = max(scores[d],score if score-rival >= .035 else 0.)
        # Reset the motion prior and use the confirmed local appearance in both directions.
        for step in (-1, 1):
            last = left + run[0 if step == -1 else -1][0]
            velocity = np.zeros(2)
            for i in range(last+step, left-1 if step < 0 else right, step):
                elapsed = abs(times[i]-times[last])
                if elapsed > .8:
                    break
                d = match(run[1][1], chosen[last], frames[last], frames[i], velocity, elapsed, i-step != last)
                if local:
                    row = rows[i-left]
                    if d is None:
                        if row and max(local[v] for v in row) < .83:
                            break
                    elif d not in row:
                        break
                    else:
                        evidence_score = local[d]
                        if evidence_score < .83:
                            # A change of perspective can produce a near tie.
                            # Require alignment to the frozen run, an unbroken
                            # three-probe consensus and a reverse motion match.
                            vector,rival = evidence[d]
                            recent = [chosen[i-k*step] for k in (1,2,3)]
                            if (any(v is None for v in recent) or np.median(views @ vector) < max(.83,rival) or
                                    match(d,d,frames[i],frames[last],-velocity,elapsed,False) is not chosen[last]):
                                break
                            support = np.asarray([evidence[v][0] for v in recent])
                            evidence_score = np.median(support @ vector)
                            if evidence_score < .83 or evidence_score-rival < .035:
                                break
                            if any(evidence_score-np.median(support @ evidence[v][0]) < .035 for v in row if v is not d):
                                break
                        if any(evidence_score-local[v] < .035 for v in row if v is not d):
                            break
                if d is not None:
                    velocity = .5*velocity + .5*(d.center-chosen[last].center)/elapsed
                    chosen[i], last = d, i
    return linked
