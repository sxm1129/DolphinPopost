import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalPath, isInside, readRangeOrSlice } from '../src/core/util';
import { nodeFileSystem } from '../src/node-runtime';
import { validateRequest } from '../src/providers/popost-validate';
import { createTestRuntime } from '../src/testing/memory';

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

const scratchDirs: string[] = [];
const makeTemp = async (): Promise<string> => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), 'popost-fs-ext-')));
  scratchDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe('nodeFileSystem.lstat and readRange', () => {
  it('distinguishes files, directories, symlinks, dangling symlinks, and missing entries', async () => {
    const dir = await makeTemp();
    const file = path.join(dir, 'hello.txt');
    const sub = path.join(dir, 'sub');
    const link = path.join(dir, 'link.txt');
    const dangling = path.join(dir, 'dangling.txt');
    const missing = path.join(dir, 'missing.txt');

    await fsp.writeFile(file, 'hello world');
    await fsp.mkdir(sub);
    await fsp.symlink(file, link);
    await fsp.symlink(path.join(dir, 'nope.txt'), dangling);

    const fileStat = await nodeFileSystem.lstat!(file);
    expect(fileStat).toMatchObject({ isFile: true, isDirectory: false, isSymbolicLink: false, size: 11 });

    const dirStat = await nodeFileSystem.lstat!(sub);
    expect(dirStat).toMatchObject({ isFile: false, isDirectory: true, isSymbolicLink: false });

    const linkStat = await nodeFileSystem.lstat!(link);
    expect(linkStat).toMatchObject({ isFile: false, isDirectory: false, isSymbolicLink: true });

    const danglingStat = await nodeFileSystem.lstat!(dangling);
    expect(danglingStat).toMatchObject({ isFile: false, isDirectory: false, isSymbolicLink: true });

    expect(await nodeFileSystem.stat(dangling)).toBeNull();
    expect(await nodeFileSystem.lstat!(missing)).toBeNull();
  });

  it('reads exact byte ranges without reading whole files and guards invalid args', async () => {
    const dir = await makeTemp();
    const file = path.join(dir, 'bytes.bin');
    await fsp.writeFile(file, '0123456789abcdef');

    const dec = new TextDecoder();
    expect(dec.decode(await nodeFileSystem.readRange!(file, 0, 4))).toBe('0123');
    expect(dec.decode(await nodeFileSystem.readRange!(file, 4, 5))).toBe('45678');
    expect(dec.decode(await nodeFileSystem.readRange!(file, 12, 20))).toBe('cdef');
    expect(await nodeFileSystem.readRange!(file, 16, 10)).toEqual(new Uint8Array(0));
    expect(await nodeFileSystem.readRange!(file, 50, 10)).toEqual(new Uint8Array(0));
    expect(await nodeFileSystem.readRange!(file, 0, 0)).toEqual(new Uint8Array(0));

    // Huge length request on a small regular file must clamp cleanly to remaining bytes.
    expect(dec.decode(await nodeFileSystem.readRange!(file, 10, 10_000_000))).toBe('abcdef');

    // Returned buffer must not leak unrelated pooled slab bytes.
    const head = await nodeFileSystem.readRange!(file, 0, 4);
    expect(head.byteLength).toBe(4);
    expect(head.buffer.byteLength).toBe(4);

    await expect(nodeFileSystem.readRange!(file, -1, 4)).rejects.toThrow(RangeError);
    await expect(nodeFileSystem.readRange!(file, 0, -1)).rejects.toThrow(RangeError);
    await expect(nodeFileSystem.readRange!(file, 1.5, 4)).rejects.toThrow(RangeError);
    await expect(nodeFileSystem.readRange!(file, 0, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await expect(nodeFileSystem.readRange!(path.join(dir, 'nope'), 0, 4)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(nodeFileSystem.readRange!(dir, 0, 4)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('readRangeOrSlice prefers readRange and falls back to readFile when absent', async () => {
    const readFile = vi.fn(async () => new Uint8Array([10, 11, 12, 13, 14]));
    const readRange = vi.fn(async (_p: string, off: number, len: number) => new Uint8Array([10 + off, 10 + off + len - 1]));

    const rtWithRange = createTestRuntime({
      fs: { ...createTestRuntime().fs, readFile, readRange },
    });
    expect(await readRangeOrSlice(rtWithRange, '/a.bin', 1, 2)).toEqual(new Uint8Array([11, 12]));
    expect(readRange).toHaveBeenCalledWith('/a.bin', 1, 2);
    expect(readFile).not.toHaveBeenCalled();

    const rtFallback = createTestRuntime({
      fs: { ...createTestRuntime().fs, readFile },
    });
    expect(await readRangeOrSlice(rtFallback, '/a.bin', 1, 3)).toEqual(new Uint8Array([11, 12, 13]));
    expect(readFile).toHaveBeenCalledTimes(1);

    await expect(readRangeOrSlice(rtFallback, '/a.bin', -1, 2)).rejects.toThrow(RangeError);
    await expect(readRangeOrSlice(rtFallback, '/a.bin', 0, -1)).rejects.toThrow(RangeError);
    await expect(readRangeOrSlice(rtFallback, '/a.bin', 0.5, 2)).rejects.toThrow(RangeError);
    await expect(readRangeOrSlice(rtFallback, '/a.bin', 0, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await expect(readRangeOrSlice(rtFallback, '/a.bin', Number.MAX_SAFE_INTEGER + 1, 1)).rejects.toThrow(RangeError);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('validateRequest sniffs image magic header via readRange instead of loading full file', async () => {
    const dir = await makeTemp();
    const img = path.join(dir, 'ref.png');
    const txt = path.join(dir, 'bad.txt');
    const payload = new Uint8Array(64 * 1024);
    payload.set(PNG_HEADER, 0);
    await fsp.writeFile(img, payload);
    await fsp.writeFile(txt, 'not an image file');

    const readFileSpy = vi.spyOn(nodeFileSystem, 'readFile');
    const readRangeSpy = vi.spyOn(nodeFileSystem, 'readRange');
    const rt = createTestRuntime({ fs: nodeFileSystem, path, cwd: dir });
    try {
      await validateRequest(rt, null, '1:1', 1, [{ kind: 'local', value: img, sha256: null }]);
      expect(readRangeSpy).toHaveBeenCalledWith(img, 0, 16);
      expect(readFileSpy).not.toHaveBeenCalled();

      await expect(validateRequest(rt, null, '1:1', 1, [{ kind: 'local', value: txt, sha256: null }])).rejects.toThrow(/PNG\/JPEG\/WebP\/GIF/);
      expect(readRangeSpy).toHaveBeenCalledWith(txt, 0, 16);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
      readRangeSpy.mockRestore();
    }
  });
});

describe('canonicalPath with lstat and readdir fallback', () => {
  it('uses lstat to reject dangling symlinks without calling readdir and resolves missing descendants', async () => {
    const dir = await makeTemp();
    const realSub = path.join(dir, 'real');
    const linkSub = path.join(dir, 'linked');
    const dangling = path.join(dir, 'dangling');
    const loopA = path.join(dir, 'loop-a');
    const loopB = path.join(dir, 'loop-b');

    await fsp.mkdir(realSub);
    await fsp.symlink(realSub, linkSub);
    await fsp.symlink(path.join(dir, 'absent-target'), dangling);
    await fsp.symlink(loopB, loopA);
    await fsp.symlink(loopA, loopB);

    const readdirSpy = vi.spyOn(nodeFileSystem, 'readdir');
    const lstatSpy = vi.spyOn(nodeFileSystem, 'lstat');
    const rt = createTestRuntime({ fs: nodeFileSystem, path, cwd: dir });
    try {
      expect(await canonicalPath(rt, path.join(linkSub, 'a', 'b.txt'))).toBe(path.join(realSub, 'a', 'b.txt'));
      expect(await canonicalPath(rt, dangling)).toBeUndefined();
      expect(await canonicalPath(rt, `${dangling}${path.sep}`)).toBeUndefined();
      expect(await canonicalPath(rt, path.join(dangling, 'child.txt'))).toBeUndefined();
      expect(await canonicalPath(rt, loopA)).toBeUndefined();
      expect(lstatSpy).toHaveBeenCalled();
      expect(readdirSpy).not.toHaveBeenCalled();
    } finally {
      readdirSpy.mockRestore();
      lstatSpy.mockRestore();
    }

    // Boundary guard skips out-of-root lstat/readdir probes when an existing parent escapes boundary,
    // including escaping to an ancestor of boundary, while still allowing nonexistent boundary roots.
    const outside = await makeTemp();
    const escapeLink = path.join(realSub, 'escape');
    const ancestorLink = path.join(realSub, 'ancestor');
    await fsp.symlink(outside, escapeLink);
    await fsp.symlink(dir, ancestorLink);
    const missingRoot = path.join(dir, 'not-yet-created');
    const lstatBoundary = vi.spyOn(nodeFileSystem, 'lstat');
    const readdirBoundary = vi.spyOn(nodeFileSystem, 'readdir');
    try {
      expect(await canonicalPath(rt, path.join(escapeLink, 'missing.md'), realSub)).toBeUndefined();
      expect(await canonicalPath(rt, path.join(ancestorLink, 'secret.txt'), realSub)).toBeUndefined();
      expect(lstatBoundary).not.toHaveBeenCalled();
      expect(readdirBoundary).not.toHaveBeenCalled();

      expect(await canonicalPath(rt, path.join(missingRoot, 'assets', 'sfx', 'a.wav'), missingRoot))
        .toBe(path.join(missingRoot, 'assets', 'sfx', 'a.wav'));
      expect(await canonicalPath(rt, path.join(dir, 'other', 'a.wav'), missingRoot)).toBeUndefined();
    } finally {
      lstatBoundary.mockRestore();
      readdirBoundary.mockRestore();
    }

    // lstat error fails closed.
    const rtLstatErr = createTestRuntime({
      fs: {
        ...nodeFileSystem,
        lstat: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
      },
      path,
      cwd: dir,
    });
    expect(await canonicalPath(rtLstatErr, path.join(realSub, 'nope.txt'))).toBeUndefined();

    // Fallback path when host FileSystem omits lstat still detects dangling symlinks via readdir and honors boundary.
    const fsNoLstat = { ...nodeFileSystem };
    delete fsNoLstat.lstat;
    const rtNoLstat = createTestRuntime({ fs: fsNoLstat, path, cwd: dir });
    expect(await canonicalPath(rtNoLstat, dangling)).toBeUndefined();
    expect(await canonicalPath(rtNoLstat, `${dangling}${path.sep}`)).toBeUndefined();
    expect(await canonicalPath(rtNoLstat, path.join(dangling, 'child.txt'))).toBeUndefined();
    expect(await canonicalPath(rtNoLstat, loopA)).toBeUndefined();
    expect(await canonicalPath(rtNoLstat, path.join(linkSub, 'new.txt'))).toBe(path.join(realSub, 'new.txt'));
    const readdirFallbackBoundary = vi.spyOn(fsNoLstat, 'readdir');
    try {
      expect(await canonicalPath(rtNoLstat, path.join(escapeLink, 'missing.md'), realSub)).toBeUndefined();
      expect(readdirFallbackBoundary).not.toHaveBeenCalled();
    } finally {
      readdirFallbackBoundary.mockRestore();
    }

    // Readdir fallback matches dangling symlinks case-insensitively on darwin/win32 and case-sensitively on linux.
    const makeCaseRt = (platform: 'darwin' | 'win32' | 'linux') => {
      const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return createTestRuntime({
        platform,
        path: path.posix,
        fs: {
          ...createTestRuntime().fs,
          realpath: async (p: string) => {
            if (p === '/root') return '/root';
            throw enoent();
          },
          readdir: async (p: string) => (p === '/root' ? ['DanglingLink.wav'] : []),
        },
      });
    };
    expect(await canonicalPath(makeCaseRt('darwin'), '/root/danglinglink.wav')).toBeUndefined();
    expect(await canonicalPath(makeCaseRt('win32'), '/root/DANGLINGLINK.WAV')).toBeUndefined();
    expect(await canonicalPath(makeCaseRt('linux'), '/root/danglinglink.wav')).toBe('/root/danglinglink.wav');
  });
});

describe('isInside', () => {
  it('accepts ..-prefixed names inside root while rejecting parent traversal', () => {
    const rt = createTestRuntime({ platform: 'linux', path: path.posix, cwd: '/proj' });
    expect(isInside(rt, '/proj', '/proj')).toBe(true);
    expect(isInside(rt, '/proj', '/proj/..draft.png')).toBe(true);
    expect(isInside(rt, '/proj', '..draft.png')).toBe(true);
    expect(isInside(rt, '/proj', '..')).toBe(false);
    expect(isInside(rt, '/proj', '../secret.png')).toBe(false);
    expect(isInside(rt, '/proj', '/proj-other/file.png')).toBe(false);
  });
});
