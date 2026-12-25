import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFsync, type ResolvedWorkbenchConfig as Config } from './config.ts';
import type { EditSuccess } from '../shared/types.ts';

// No input media, prompts, upstream job identifiers or credentials in history.
// A different endpoint or credential starts with an empty set of observations.
function filename(config: Config) {
  const scope = createHash('sha256').update(JSON.stringify([config.baseUrl, config.apiKey])).digest('hex');
  return join(config.workbenchHome, 'edit-success-' + scope + '.json');
}

export function editHistory(config: Config): EditSuccess[] {
  try {
    const entries: EditSuccess[] = JSON.parse(readFileSync(filename(config), 'utf8'));
    return entries.filter(e => e && typeof e.model === 'string' && typeof e.aspect === 'string' &&
      typeof e.resolution === 'string' && Number.isFinite(e.seconds) && Number.isFinite(Date.parse(e.completedAt)))
      .slice(0,100).map(({ model,resolution,aspect,seconds,completedAt }) => ({ model,resolution,aspect,seconds,completedAt }));
  } catch { return []; }
}

export function rememberEdit(config: Config, receipt: string, entry: Omit<EditSuccess,'completedAt'>) {
  try {
    const result = JSON.parse(receipt);
    if (result.quoted !== true || typeof result.task !== 'string' || !result.task.trim()) return;
    const previous = editHistory(config).filter(row => row.model !== entry.model ||
      row.aspect !== entry.aspect || row.seconds !== entry.seconds || row.resolution !== entry.resolution);
    const { model, resolution, seconds, aspect } = entry;
    atomicWriteFsync(filename(config), JSON.stringify([{ model,resolution,seconds,aspect,
      completedAt:new Date().toISOString() }, ...previous.slice(0,99)]));
  } catch { /* A failed local history write must never retry a successful paid task. */ }
}
