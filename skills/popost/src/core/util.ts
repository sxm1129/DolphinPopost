/** Small helpers shared by every command: JSON output, hashing, timestamps, atomic writes, directory walks. */
import { createHash } from 'node:crypto';
import type { Runtime } from '../runtime';
import { compareCodePoints } from './pyjson';

export { errorText } from './error-text';

/** One JSON document on stdout, like the Python Skill's `print(json.dumps(..., ensure_ascii=False))`. */
export const printJson = (rt: Runtime, value: unknown, pretty = false): void =>
  rt.stdout(JSON.stringify(withExtras(rt, value), null, pretty ? 2 : undefined) + '\n');

/**
 * A JSON object gains the fields the CLI has for this command (`update`: a newer version exists, or one was installed);
 * a field the command set itself is kept. Anything that is not a plain object is printed as it is.
 */
const withExtras = (rt: Runtime, value: unknown): unknown => {
  if (!rt.jsonExtras || typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const extras = rt.jsonExtras();
  return extras ? { ...value, ...Object.fromEntries(Object.entries(extras).filter(([key]) => !(key in value))) } : value;
};

/** `{"ok": false, "error": …}` on stdout and the exit code (2 unless given). */
export const fail = (rt: Runtime, error: string, code = 2, extra: Record<string, unknown> = {}): number => {
  printJson(rt, { ok: false, error, ...extra });
  return code;
};

export const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

export const sha256File = async (rt: Runtime, path: string): Promise<string> => sha256(await rt.fs.readFile(path));

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/**
 * Resolves a path through symlinks, walking up to the deepest existing ancestor when trailing segments do not exist
 * yet. Returns undefined when an existing directory entry cannot be resolved (dangling symlink, loop, or error).
 * Prefers `rt.fs.lstat` when available to detect dangling symlinks without listing the parent directory.
 * When `boundary` (already canonicalized) is supplied, refuses to probe (`lstat`/`readdir`) inside an existing parent
 * directory that resolves outside `boundary`.
 */
export const canonicalPath = async (rt: Runtime, target: string, boundary?: string): Promise<string | undefined> => {
  const realpath = rt.fs.realpath?.bind(rt.fs);
  if (!realpath) return target;
  const lstat = rt.fs.lstat?.bind(rt.fs);
  const entryExists = async (dir: string, name: string): Promise<boolean | 'error'> => {
    if (lstat) {
      // Strip trailing separators via join(dir, name) so POSIX lstat never dereferences a dangling symlink.
      const entry = await lstat(rt.path.join(dir, name)).catch(() => 'error' as const);
      return entry === 'error' ? 'error' : entry !== null;
    }
    // A dangling symlink fails realpath with ENOENT while still appearing in its parent directory.
    const entries = await rt.fs.readdir(dir).catch((re: unknown) => (isEnoent(re) ? undefined : null));
    if (entries === null) return 'error';
    if (entries === undefined) return false;
    if (rt.platform === 'darwin' || rt.platform === 'win32') {
      const lower = name.toLowerCase();
      return entries.some((entry) => entry.toLowerCase() === lower);
    }
    return entries.includes(name);
  };
  const missing: string[] = [];
  let cur = target;
  for (;;) {
    try {
      const real = await realpath(cur);
      return missing.length ? rt.path.join(real, ...missing) : real;
    } catch (e) {
      if (!isEnoent(e)) return undefined;
      const parent = rt.path.dirname(cur);
      if (parent === cur) return undefined;
      const name = rt.path.basename(cur);
      if (boundary !== undefined) {
        const realParent = await realpath(parent).catch((pe: unknown) => (isEnoent(pe) ? undefined : null));
        if (realParent === null) return undefined;
        if (realParent !== undefined) {
          const candidate = rt.path.join(realParent, name);
          const resolved = missing.length ? rt.path.join(candidate, ...missing) : candidate;
          if (
            !isInside(rt, boundary, realParent)
            && !(isInside(rt, candidate, boundary) && isInside(rt, boundary, resolved))
          ) {
            return undefined;
          }
          const exists = await entryExists(realParent, name);
          if (exists !== false) return undefined;
          return resolved;
        }
        missing.unshift(name);
        cur = parent;
        continue;
      }
      const exists = await entryExists(parent, name);
      if (exists !== false) return undefined;
      missing.unshift(name);
      cur = parent;
    }
  }
};

/** Reads up to `length` bytes from `offset`, using `rt.fs.readRange` when provided. */
export const readRangeOrSlice = async (rt: Runtime, path: string, offset: number, length: number): Promise<Uint8Array> => {
  if (rt.fs.readRange) return rt.fs.readRange(path, offset, length);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError(`readRange offset must be a non-negative integer, got ${offset}`);
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError(`readRange length must be a non-negative integer, got ${length}`);
  return (await rt.fs.readFile(path)).subarray(offset, offset + length);
};

const pad = (n: number) => String(n).padStart(2, '0');

/** Local time with its UTC offset, to the second: `2026-11-05T12:00:00+08:00` (Python `isoformat(timespec="seconds")`). */
export const isoNow = (rt: Runtime): string => {
  const now = rt.now();
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
};

let atomicWriteSeq = 0;

/** Write through a temporary file and rename, so a reader never sees half a file. */
export const writeAtomic = async (rt: Runtime, path: string, data: Uint8Array | string): Promise<void> => {
  const suffix = typeof rt.randomUUID === 'function'
    ? rt.randomUUID()
    : `${Date.now().toString(36)}-${(++atomicWriteSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const tmp = `${path}.${suffix}.tmp`;
  try {
    await rt.fs.writeFile(tmp, data);
    await rt.fs.rename(tmp, path);
  } catch (err) {
    await rt.fs.rm(tmp).catch(() => undefined);
    throw err;
  }
};

export const readJson = async <T = unknown>(rt: Runtime, path: string): Promise<T> =>
  JSON.parse(await rt.fs.readText(path)) as T;

export const writeJson = (rt: Runtime, path: string, value: unknown): Promise<void> =>
  writeAtomic(rt, path, JSON.stringify(value, null, 2));

export const isFile = async (rt: Runtime, path: string): Promise<boolean> => (await rt.fs.stat(path))?.isFile ?? false;
export const isDir = async (rt: Runtime, path: string): Promise<boolean> =>
  (await rt.fs.stat(path))?.isDirectory ?? false;

/**
 * Every file under `dir` (absolute paths); empty when `dir` does not exist. The order is Python's
 * `sorted(Path.rglob('*'))`: path component by component, so `a/b` comes before `a-b` (a plain string sort would not
 * do that). The render fingerprint hashes files in this order.
 */
export const walkFiles = async (rt: Runtime, dir: string): Promise<string[]> => {
  if (!(await isDir(rt, dir))) return [];
  const out: string[] = [];
  for (const name of (await rt.fs.readdir(dir)).sort(compareCodePoints)) {
    const full = rt.path.join(dir, name);
    const stat = await rt.fs.stat(full);
    if (stat?.isDirectory) out.push(...(await walkFiles(rt, full)));
    else if (stat?.isFile) out.push(full);
  }
  return out;
};

/** POSIX relative path from `root` to `path` (manifests always store forward slashes). */
export const relPosix = (rt: Runtime, root: string, path: string): string =>
  rt.path.relative(root, path).split(rt.path.sep).join('/');

/** True when `path` is `root` or inside it, after resolving `..`. */
export const isInside = (rt: Runtime, root: string, path: string): boolean => {
  const rel = rt.path.relative(rt.path.resolve(root), rt.path.resolve(root, path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${rt.path.sep}`) && !rt.path.isAbsolute(rel));
};

/** Python `html.escape(text, quote=True)`. */
export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
