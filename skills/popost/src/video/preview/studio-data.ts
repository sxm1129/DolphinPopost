import { parseDocument, DomUtils } from 'htmlparser2';
import type { Runtime } from '../../runtime';
import { sha256 } from '../../core/util';
import { resolveInside } from './files';
import type { PreviewState } from './protocol';

export interface SceneSlot { segment: string; name: string; kind: 'text' | 'image'; value: string }
export interface StudioVersion { id: string; name: string; created: number; hash: string }
export interface StudioComment { id: string; frame: number; text: string; resolved: boolean; created: number }
const object = (v: unknown): Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
export const sourceHash = (v: unknown): string => sha256(JSON.stringify(v));
const writeQueues = new WeakMap<Runtime['fs'], Map<string, Promise<unknown>>>();
const withProjectLock = async <T>(rt: Runtime, dir: string, run: () => Promise<T>): Promise<T> => {
  const key = rt.path.resolve(rt.cwd, dir);
  let byDir = writeQueues.get(rt.fs);
  if (!byDir) {
    byDir = new Map();
    writeQueues.set(rt.fs, byDir);
  }
  const previous = byDir.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(() => undefined, () => undefined);
  byDir.set(key, tail);
  try {
    return await result;
  } finally {
    if (byDir.get(key) === tail) byDir.delete(key);
  }
};
const writeAtomic = async (rt: Runtime, file: string, value: unknown): Promise<void> => {
  const temp = file + '.' + rt.randomUUID() + '.tmp';
  const text = JSON.stringify(value, null, 2) + '\n';
  try {
    await rt.fs.writeFile(temp, text);
    await rt.fs.rename(temp, file);
  } catch (error) {
    await rt.fs.rm(temp).catch(() => undefined);
    throw error;
  }
};
const read = async <T>(rt: Runtime, file: string, fallback: T): Promise<T> => {
  try { return JSON.parse(await rt.fs.readText(file)) as T; } catch { return fallback; }
};
export const sceneSlots = async (rt: Runtime, dir: string, source: unknown): Promise<SceneSlot[]> => {
  const segments = object(source).segments;
  if (!Array.isArray(segments)) return [];
  const result: SceneSlot[] = [];
  for (const raw of segments) {
    const seg = object(raw); const base = object(seg.base);
    if (typeof base.scene !== 'string') continue;
    const file = await resolveInside(rt, dir, base.scene);
    if (!file) continue;
    const content = await rt.fs.readText(file).catch(() => '');
    const slots = DomUtils.findAll((e) => e.attribs['data-slot'] !== undefined, parseDocument(content).children);
    const used = new Set<string>();
    for (const element of slots) {
      const name = element.attribs['data-slot'] ?? '';
      if (!name || used.has(name)) continue;
      used.add(name);
      const value = object(base.slots)[name];
      result.push({ segment: String(seg.id), name, kind: element.name === 'img' ? 'image' : 'text', value: typeof value === 'string' ? value : element.name === 'img' ? element.attribs.src ?? '' : DomUtils.textContent(element) });
    }
  }
  return result;
};
export const studioMetadata = async (rt: Runtime, dir: string, state: PreviewState) => {
  const folder = rt.path.join(dir, '.studio');
  const versions = await read<StudioVersion[]>(rt, rt.path.join(folder, 'versions.json'), []);
  const comments = await read<StudioComment[]>(rt, rt.path.join(folder, 'comments.json'), []);
  return { hash: sourceHash(state.source), slots: await sceneSlots(rt, dir, state.source), versions, comments };
};
export const saveVersion = (rt: Runtime, dir: string, source: unknown, name: string): Promise<StudioVersion> =>
  withProjectLock(rt, dir, async () => {
    const folder = rt.path.join(dir, '.studio');
    const id = rt.randomUUID(); const created = rt.now().getTime();
    const value = { id, created, name: name.trim().slice(0, 100) || 'Version', hash: sourceHash(source) };
    await rt.fs.mkdir(rt.path.join(folder, 'versions'));
    await writeAtomic(rt, rt.path.join(folder, 'versions', id + '.json'), source);
    const versions = await read<StudioVersion[]>(rt, rt.path.join(folder, 'versions.json'), []);
    await writeAtomic(rt, rt.path.join(folder, 'versions.json'), [value, ...versions]);
    return value;
  });
const VERSION_ID = /^[\w-]{8,80}$/;
export const readVersion = async (rt: Runtime, dir: string, id: string): Promise<unknown> => {
  if (!VERSION_ID.test(id)) throw new Error('Invalid version ID.');
  return JSON.parse(await rt.fs.readText(rt.path.join(dir, '.studio', 'versions', id + '.json')));
};
/**
 * Removes a saved version: its entry in the list and its snapshot. The draft is not touched, nor any other version. A
 * project synced to an account holds a limited number of files and every version is one of them, so this is also how a
 * full project makes room.
 */
export const deleteVersion = (rt: Runtime, dir: string, id: string): Promise<void> =>
  withProjectLock(rt, dir, async () => {
    if (!VERSION_ID.test(id)) throw new Error('Invalid version ID.');
    const folder = rt.path.join(dir, '.studio');
    const versions = await read<StudioVersion[]>(rt, rt.path.join(folder, 'versions.json'), []);
    if (!versions.some((v) => v.id === id)) throw new Error('This version was already deleted.');
    await writeAtomic(rt, rt.path.join(folder, 'versions.json'), versions.filter((v) => v.id !== id));
    const snapshot = rt.path.join(folder, 'versions', id + '.json');
    if (await rt.fs.stat(snapshot)) await rt.fs.rm(snapshot);
  });
export const saveComment = (rt: Runtime, dir: string, input: Record<string, unknown>, frames: number): Promise<void> =>
  withProjectLock(rt, dir, async () => {
    const folder = rt.path.join(dir, '.studio'); await rt.fs.mkdir(folder);
    const comments = await read<StudioComment[]>(rt, rt.path.join(folder, 'comments.json'), []);
    if (typeof input.id === 'string') {
      const found = comments.some((x) => x.id === input.id);
      if (!found || typeof input.resolved !== 'boolean') throw new Error('Choose an existing comment and its resolved state.');
      await writeAtomic(rt, rt.path.join(folder, 'comments.json'), comments.map((x) => x.id === input.id ? { ...x, resolved: input.resolved } : x));
      return;
    }
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 4000 || !Number.isInteger(input.frame) || Number(input.frame) < 0 || Number(input.frame) >= frames) throw new Error('A comment needs text and a frame inside the current video.');
    const entry: StudioComment = { id: rt.randomUUID(), frame: Number(input.frame), text: input.text.trim(), resolved: false, created: rt.now().getTime() };
    await writeAtomic(rt, rt.path.join(folder, 'comments.json'), [...comments, entry]);
  });
