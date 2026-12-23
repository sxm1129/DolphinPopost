export function stripApiSecrets(
  env: NodeJS.ProcessEnv,
  opts?: { includePopostHome?: boolean },
): NodeJS.ProcessEnv {
  const secretNames = new Set(['MAAS_API_KEY', 'POPOST_LLM_KEY', 'POPOST_API_KEY', 'POPOST_BASE_URL']);
  if (opts?.includePopostHome) {
    secretNames.add('POPOST_HOME');
  }
  const next: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (secretNames.has(k.toUpperCase())) continue;
    next[k] = v;
  }
  return next;
}

export function parseLastJsonObject<T = Record<string, unknown>>(stdout: string): T | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as T;
    }
  } catch {
    // scan for last balanced top-level JSON object after log prefixes
  }

  // Single O(N) stack scan collects ONLY top-level balanced spans (depth 0 after pop) so inner
  // sub-objects are never mistaken for a truncated or broken outer JSON payload.
  const topLevelSpans: Array<[number, number]> = [];
  const openStack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (openStack.length > 0) inString = true;
    } else if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop()!;
      if (openStack.length === 0) {
        topLevelSpans.push([start, i]);
      }
    }
  }

  const MAX_PARSE_ATTEMPTS = 200;
  const MAX_SLICE_BYTES = 8 * 1024 * 1024;
  const MAX_FALLBACK_TRIES = 20;
  const MAX_FALLBACK_SLICE_BYTES = 8 * 1024 * 1024;

  let best: { parsed: T; start: number; end: number } | null = null;
  const hasUnclosedOuter = openStack.length > 0;
  if (!hasUnclosedOuter) {
    // Rightmost top-level spans first.
    topLevelSpans.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    let attempts = 0;
    let sliceBytes = 0;
    for (const [start, end] of topLevelSpans) {
      const len = end - start + 1;
      if (attempts >= MAX_PARSE_ATTEMPTS || sliceBytes + len > MAX_SLICE_BYTES) break;
      attempts += 1;
      sliceBytes += len;
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          best = { parsed: parsed as T, start, end };
          break;
        }
      } catch {
        // keep scanning earlier top-level spans
      }
    }
    if (best && best.end === trimmed.length - 1) {
      return best.parsed;
    }
  }

  // Fallback scan from the end for line-anchored complete top-level objects using its own budget.
  // This recovers when an unbalanced '{' + '"' prefix desynced inString, while still returning null
  // if the trailing JSON object itself is truncated.
  let fallbackSliceBytes = 0;
  let searchFrom = trimmed.length;
  for (let tries = 0; tries < MAX_FALLBACK_TRIES && searchFrom >= 0; tries++) {
    const nlIdx = trimmed.lastIndexOf('\n{', searchFrom);
    const start = nlIdx >= 0 ? nlIdx + 1 : trimmed[0] === '{' ? 0 : -1;
    if (start < 0) break;
    let depth = 0;
    let localInString = false;
    let localEscaped = false;
    let reachedEnd = false;
    let closedAt = -1;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (localInString) {
        if (localEscaped) localEscaped = false;
        else if (ch === '\\') localEscaped = true;
        else if (ch === '"') localInString = false;
        continue;
      }
      if (ch === '"') localInString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt < 0) {
      // Unclosed trailing line-anchored JSON object: never fall back to an earlier object or inner span.
      if (!best && /^\{\s*(?:"|\})/.test(trimmed.slice(start, Math.min(trimmed.length, start + 32)))) {
        return null;
      }
      if (nlIdx < 0) break;
      searchFrom = nlIdx - 1;
      continue;
    }
    const len = closedAt - start + 1;
    if (fallbackSliceBytes + len <= MAX_FALLBACK_SLICE_BYTES) {
      fallbackSliceBytes += len;
      try {
        const parsed = JSON.parse(trimmed.slice(start, closedAt + 1)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (!best || closedAt > best.end || (closedAt === best.end && start < best.start)) {
            best = { parsed: parsed as T, start, end: closedAt };
          }
          reachedEnd = closedAt === trimmed.length - 1;
        }
      } catch {
        // keep trying earlier line-anchored objects
      }
    }
    if (reachedEnd) break;
    if (nlIdx < 0) break;
    searchFrom = nlIdx - 1;
  }
  return best?.parsed ?? null;
}
