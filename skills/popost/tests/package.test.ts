/** `package` and `unpack`: the portable editable project ZIP (ports of the bundle cases of test_popost_workflow.py). */
import * as fsp from 'node:fs/promises';
import nodePath from 'node:path';
import { unzipSync, zipSync, type Zippable } from 'fflate';
import { describe, expect, it } from 'vitest';
import { Project } from '../src/core/project';
import { sha256 } from '../src/core/util';
import { exportProject, importProject } from '../src/workflow/project-bundle';
import { assertSafeArchive, symlinkNames } from '../src/workflow/zip-inspect';
import { createDiskRuntime } from '../src/testing/disk';
import { runCli, type TestRuntime } from '../src/testing/memory';
import { newProject, newRuntime, pageHtml, PNG_1X1 } from './workflow-helpers';

const read = async (rt: TestRuntime, path: string) => unzipSync(await rt.fs.readFile(path));
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const encode = (data: string) => new TextEncoder().encode(data);

/** Mark one entry of an existing archive as a symbolic link (the Unix mode sits in the central directory). */
const asSymlink = (zip: Uint8Array, name: string): Uint8Array => {
  const copy = zip.slice();
  const view = new DataView(copy.buffer);
  for (let o = 0; o + 46 < copy.length; o++) {
    if (view.getUint32(o, true) !== 0x02014b50) continue;
    const length = view.getUint16(o + 28, true);
    if (new TextDecoder().decode(copy.subarray(o + 46, o + 46 + length)) === name) view.setUint32(o + 38, 0o120777 << 16, true);
  }
  return copy;
};

/** Compression method of each entry (0 = stored, 8 = deflate), from the central directory. */
const methods = (zip: Uint8Array): Record<string, number> => {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const out: Record<string, number> = {};
  for (let o = 0; o + 46 < zip.length; o++) {
    if (view.getUint32(o, true) !== 0x02014b50) continue;
    const length = view.getUint16(o + 28, true);
    out[new TextDecoder().decode(zip.subarray(o + 46, o + 46 + length))] = view.getUint16(o + 10, true);
  }
  return out;
};

const withAssets = async (rt: TestRuntime) => {
  const project = await newProject(rt);
  await project.addAssetBytes(PNG_1X1, 'local.png');
  await project.writePageHtml('p1', pageHtml('真的内容', true));
  await rt.fs.writeFile('/work/project/assets/private.json', '{"secret":"must-not-travel"}');
  await rt.fs.writeFile('/work/project/production/config.json', 'PRIVATE');
  await rt.fs.writeFile('/work/project/reference/ref.png', PNG_1X1);
  return project;
};

describe('package', () => {
  it('ships the pages, what they link to and the manifest; nothing private', async () => {
    const rt = await newRuntime();
    const project = await withAssets(rt);
    project.manifest.provider.model = 'secret-model';
    project.manifest.sources.push({ kind: 'bundle-url', note: 'internal' });
    project.manifest.reviews.p1 = { note: 'x' };
    project.manifest.seriesReview = { note: 'x' };
    await project.saveManifest();
    expect((await runCli(rt, ['package', '--dir', 'project'])).code).toBe(0);
    expect(rt.json()).toEqual({ ok: true, zip: '/work/project/exports/project.popost.zip' });
    const files = await read(rt, '/work/project/exports/project.popost.zip');
    expect(Object.keys(files).sort()).toEqual(['OPEN.txt', 'assets/local.png', 'pages/p1.html', 'social-studio-project.json']);
    expect(files['assets/local.png']).toEqual(PNG_1X1);
    const manifest = JSON.parse(text(files['social-studio-project.json']));
    expect(manifest).toMatchObject({
      sources: [],
      concept: { status: 'manual', prompt: null, fixture: null },
      delivery: { kind: 'editable-project', reviewStatus: 'draft-after-import' },
      assets: [{ id: 'local', path: 'assets/local.png' }],
    });
    for (const key of ['provider', 'seriesPlan', 'seriesReview', 'templateProfile', 'reviews']) expect(manifest).not.toHaveProperty(key);
    expect(text(files['OPEN.txt'])).toContain('popost unpack');
  });

  it('writes where --out says, creating the folder', async () => {
    const rt = await newRuntime();
    await newProject(rt);
    expect((await runCli(rt, ['package', '--dir', 'project', '--out', 'out/sub/p.zip'])).code).toBe(0);
    expect(rt.json().zip).toBe('/work/out/sub/p.zip');
    expect(Object.keys(await read(rt, '/work/out/sub/p.zip'))).toContain('pages/p1.html');
  });

  it('follows links through stylesheets, percent-encoding and url(), and keeps the licence beside a font', async () => {
    const rt = await newRuntime();
    const project = await newProject(rt);
    const name = '本地 图片.png';
    await rt.fs.writeFile(`/work/project/assets/${name}`, PNG_1X1);
    await rt.fs.writeFile('/work/project/css/chosen.css', '@font-face{font-family:X;src:url("../fonts/x/x.woff2?v=1#f")}');
    await rt.fs.writeFile('/work/project/fonts/x/x.woff2', 'wOF2');
    await rt.fs.writeFile('/work/project/fonts/x/LICENSE.txt', 'OFL');
    await rt.fs.writeFile('/work/project/fonts/x/OTHER.txt', 'not a licence');
    await project.writePageHtml(
      'p1',
      `<link rel="stylesheet" href="../css/chosen.css"><img src="../assets/${encodeURIComponent(name)}">` +
        '<i style="background:url(data:image/png;base64,AAAA)"></i><a href="#top">t</a>',
    );
    const zip = await exportProject(project);
    const files = unzipSync(await rt.fs.readFile(zip));
    expect(Object.keys(files).sort()).toEqual([
      'OPEN.txt',
      `assets/${name}`,
      'css/chosen.css',
      'fonts/x/LICENSE.txt',
      'fonts/x/x.woff2',
      'pages/p1.html',
      'social-studio-project.json',
    ]);
    // restoring it in a new place finds the unicode path again
    const restored = await importProject(rt, await rt.fs.readFile(zip), '/work/restored');
    expect(await rt.fs.readFile(`${restored.assetsDir}/${name}`)).toEqual(PNG_1X1);
  });

  it('refuses external, missing, outside and internal-reference links', async () => {
    const rt = await newRuntime();
    const project = await withAssets(rt);
    const attempt = async (html: string) => {
      await project.writePageHtml('p1', html);
      return [(await runCli(rt, ['package', '--dir', 'project'])).code, rt.json().error];
    };
    expect(await attempt('<img src="https://example.com/x.png">')).toEqual([2, 'external dependency in project: https://example.com/x.png']);
    expect(await attempt('<img src="//cdn/x.png">')).toEqual([2, 'external dependency in project: //cdn/x.png']);
    expect(await attempt('<img src="../assets/missing.png">')).toEqual([2, 'missing or external local dependency: ../assets/missing.png']);
    expect(await attempt('<img src="../../outside.png">')).toEqual([2, 'missing or external local dependency: ../../outside.png']);
    expect(await attempt('<img src="../reference/ref.png">')).toEqual([
      2,
      'pages/p1.html uses reference/ref.png, a working file that does not ship (reference/ and production/ stay out of the package): copy the picture into assets/, point the page at the copy, then package again',
    ]);
  });

  it('stores fonts as they are and, when this installation has them, ships the editor and the font bank', async () => {
    const rt = await newRuntime();
    const project = await newProject(rt);
    await rt.fs.writeFile('/skill/assets/canvas/index.html', '<html>editor</html>');
    await rt.fs.writeFile('/skill/assets/canvas/assets/app.js', 'js');
    await rt.fs.writeFile('/skill/assets/fonts/palette.json', JSON.stringify({ roles: [{ id: 'inter', cssPath: 'css/inter.css' }, { id: 'ghost', cssPath: 'css/ghost.css' }] }));
    await rt.fs.writeFile('/skill/assets/fonts/NOTICE.txt', 'notice');
    await rt.fs.writeFile('/skill/assets/fonts/css/inter.css', '@font-face{}');
    await rt.fs.writeFile('/skill/assets/fonts/inter/inter.woff2', 'wOF2');
    await rt.fs.writeFile('/skill/assets/fonts/inter/LICENSE', 'OFL');
    await rt.fs.writeFile('/skill/assets/fonts/ghost/LICENSE', 'no font files here');
    const zip = await rt.fs.readFile(await exportProject(project));
    expect(methods(zip)).toMatchObject({ 'runtime/assets/fonts/inter/inter.woff2': 0, 'runtime/assets/canvas/index.html': 8, 'pages/p1.html': 8 });
    const files = unzipSync(zip);
    const runtime = Object.keys(files).filter((n) => n.startsWith('runtime/')).sort();
    expect(runtime).toEqual([
      'runtime/assets/canvas/assets/app.js',
      'runtime/assets/canvas/index.html',
      'runtime/assets/fonts/NOTICE.txt',
      'runtime/assets/fonts/css/inter.css',
      'runtime/assets/fonts/inter/LICENSE',
      'runtime/assets/fonts/inter/inter.woff2',
      'runtime/assets/fonts/palette.json',
    ]);
  });
});

describe('unpack', () => {
  it('restores the project without the original, assets verified by checksum', async () => {
    const rt = await newRuntime();
    const project = await withAssets(rt);
    await runCli(rt, ['package', '--dir', 'project', '--out', 'p.zip']);
    await rt.fs.rm(project.root);
    expect((await runCli(rt, ['unpack', '--file', 'p.zip', '--dir', 'new'])).code).toBe(0);
    expect(rt.json()).toEqual({ ok: true, project: '/work/new' });
    const restored = await Project.load(rt, 'new');
    expect(await rt.fs.readFile(`${restored.assetsDir}/local.png`)).toEqual(PNG_1X1);
    expect(await restored.readPageHtml('p1')).toContain('../assets/local.png');
    expect(await restored.readPageHtml('p1')).not.toContain('/work/project');
    expect(restored.manifest.concept).toEqual({ status: 'manual', prompt: null, fixture: null });
    expect(await rt.fs.stat('/work/new/assets/private.json')).toBeNull();
    expect(await rt.fs.stat('/work/new/production/config.json')).toBeNull();
    expect(await rt.fs.stat('/work/new/reference')).toBeNull();
  });

  const refuses = async (zip: Zippable | Uint8Array, message: string) => {
    const rt = await newRuntime();
    await rt.fs.writeFile('/work/x.zip', zip instanceof Uint8Array ? zip : zipSync(zip));
    const { code } = await runCli(rt, ['unpack', '--file', 'x.zip', '--dir', 'out']);
    expect([code, rt.json().error]).toEqual([2, message]);
    expect(await rt.fs.stat('/work/out')).toBeNull();
    expect(await rt.fs.stat('/oops')).toBeNull();
    expect(await rt.fs.stat('/work/oops')).toBeNull();
  };

  it('rejects traversal, absolute and backslash paths before writing anything', async () => {
    await refuses({ 'social-studio-project.json': encode('{}'), '../oops': encode('x') }, 'unsafe archive path');
    await refuses({ 'social-studio-project.json': encode('{}'), '/etc/x': encode('x') }, 'unsafe archive path');
    await refuses({ 'social-studio-project.json': encode('{}'), 'a\\b': encode('x') }, 'unsafe archive path');
    await refuses({ 'social-studio-project.json': encode('{}'), 'a/../../oops': encode('x') }, 'unsafe archive path');
  });

  it('rejects symbolic links and archives without a manifest', async () => {
    const zip = zipSync({ 'social-studio-project.json': encode('{}'), link: encode('target') });
    await refuses(asSymlink(zip, 'link'), 'unsafe archive path');
    await refuses({ 'a.txt': encode('x') }, 'invalid project archive');
  });

  it('rejects non-UTF-8 symbolic link names matching fflate ISO-8859-1 byte decoding', async () => {
    const rawName = new Uint8Array([0x80, 0x61]);
    const zip = zipSync({ 'social-studio-project.json': encode('{}'), ab: encode('target') }).slice();
    const view = new DataView(zip.buffer);
    let localPatched = 0;
    let cdPatched = 0;
    for (let o = 0; o + 30 < zip.length; o++) {
      if (view.getUint32(o, true) === 0x04034b50) {
        const len = view.getUint16(o + 26, true);
        if (len === 2 && zip[o + 30] === 0x61 && zip[o + 31] === 0x62) {
          view.setUint16(o + 6, view.getUint16(o + 6, true) & ~0x800, true);
          zip.set(rawName, o + 30);
          localPatched += 1;
        }
      } else if (o + 46 < zip.length && view.getUint32(o, true) === 0x02014b50) {
        const len = view.getUint16(o + 28, true);
        if (len === 2 && zip[o + 46] === 0x61 && zip[o + 47] === 0x62) {
          view.setUint16(o + 8, view.getUint16(o + 8, true) & ~0x800, true);
          zip.set(rawName, o + 46);
          view.setUint32(o + 38, 0o120777 << 16, true);
          cdPatched += 1;
        }
      }
    }
    expect([localPatched, cdPatched]).toEqual([1, 1]);
    expect(symlinkNames(zip)).toEqual(new Set(['\u0080a']));
    expect(() => assertSafeArchive(zip, 'social-studio-project.json')).toThrow('unsafe archive path');
    await refuses(zip, 'unsafe archive path');
  });

  it('removes what it unpacked when the project inside is not valid', async () => {
    const rt = await newRuntime();
    const project = await newProject(rt);
    const manifest = { ...project.manifest, assets: [{ id: 'a', path: 'assets/a.png', kind: 'image', sha256: sha256('other') }] };
    const base = { 'social-studio-project.json': encode(JSON.stringify(manifest)), 'pages/p1.html': encode(pageHtml()), 'assets/a.png': encode('data') };
    await rt.fs.writeFile('/work/bad.zip', zipSync(base));
    expect((await runCli(rt, ['unpack', '--file', 'bad.zip', '--dir', 'out'])).code).toBe(2);
    expect(rt.json().error).toBe('asset checksum mismatch');
    expect(await rt.fs.stat('/work/out')).toBeNull();
    await rt.fs.writeFile('/work/nopage.zip', zipSync({ 'social-studio-project.json': base['social-studio-project.json'] }));
    expect((await runCli(rt, ['unpack', '--file', 'nopage.zip', '--dir', 'out2'])).code).toBe(2);
    expect(rt.json().error).toBe('missing page p1');
    await rt.fs.writeFile('/work/empty.zip', zipSync({ 'social-studio-project.json': encode('{}') }));
    expect((await runCli(rt, ['unpack', '--file', 'empty.zip', '--dir', 'out3'])).code).toBe(1); // not a v2 project: a broken archive
    expect(await rt.fs.stat('/work/out3')).toBeNull();
  });

  it('refuses an existing destination, a missing archive and a file that is not an archive', async () => {
    const rt = await newRuntime();
    await newProject(rt);
    await runCli(rt, ['package', '--dir', 'project', '--out', 'p.zip']);
    expect((await runCli(rt, ['unpack', '--file', 'p.zip', '--dir', 'project'])).code).toBe(2);
    expect(rt.json().error).toBe('destination already exists; choose a new project directory');
    expect((await runCli(rt, ['unpack', '--file', 'nope.zip', '--dir', 'new'])).code).toBe(2);
    expect(rt.json().error).toBe('file not found: nope.zip');
    await rt.fs.writeFile('/work/text.zip', 'hello');
    expect((await runCli(rt, ['unpack', '--file', 'text.zip', '--dir', 'new'])).code).toBe(2);
    expect(rt.json().error).toBe('invalid project archive');
    expect(await rt.fs.stat('/work/new')).toBeNull();
  });

  const findEocd = (zip: Uint8Array): number => {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    for (let o = zip.length - 22; o >= 0; o--) {
      if (view.getUint32(o, true) === 0x06054b50) return o;
    }
    throw new Error('EOCD not found');
  };

  /** Attach a forged ZIP64 EOCD + locator right before EOCD so fflate reads the hidden symlink CD while EOCD looks benign. */
  const withZip64SymlinkCd = (base: Uint8Array, linkName: string): Uint8Array => {
    const eocd = findEocd(base);
    const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
    const cdOffset = view.getUint32(eocd + 16, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const baseCd = asSymlink(base, linkName).subarray(cdOffset, cdOffset + cdSize);
    const baseEntries = view.getUint16(eocd + 10, true);
    const zip64EocdOffset = eocd;
    const zip64Eocd = new Uint8Array(56);
    const ze = new DataView(zip64Eocd.buffer);
    ze.setUint32(0, 0x06064b50, true);
    ze.setBigUint64(4, 44n, true);
    ze.setBigUint64(24, BigInt(baseEntries), true);
    ze.setBigUint64(32, BigInt(baseEntries), true);
    ze.setBigUint64(40, BigInt(baseCd.length), true);
    ze.setBigUint64(48, BigInt(cdOffset), true);
    const locator = new Uint8Array(20);
    const loc = new DataView(locator.buffer);
    loc.setUint32(0, 0x07064b50, true);
    loc.setBigUint64(8, BigInt(zip64EocdOffset), true);
    loc.setUint32(16, 1, true);
    const fakeEocd = base.slice(eocd);
    const fe = new DataView(fakeEocd.buffer);
    fe.setUint16(8, 1, true);
    fe.setUint16(10, 1, true);
    const out = new Uint8Array(base.length + zip64Eocd.length + locator.length);
    out.set(base.subarray(0, cdOffset), 0);
    out.set(baseCd, cdOffset);
    out.set(zip64Eocd, zip64EocdOffset);
    out.set(locator, zip64EocdOffset + zip64Eocd.length);
    out.set(fakeEocd, zip64EocdOffset + zip64Eocd.length + locator.length);
    return out;
  };

  it('rejects ZIP64, multi-disk, entry-count mismatch and malformed central directories', async () => {
    const base = zipSync({ 'social-studio-project.json': encode('{}'), link: encode('target') });
    const eocd = findEocd(base);

    // Forged ZIP64 EOCD + locator hiding a symlink entry (fflate parses ZIP64; zip-inspect must refuse)
    await refuses(withZip64SymlinkCd(base, 'link'), 'unsupported ZIP64 project archive');

    // Compact 98-byte forged ZIP64 header with totalEntries=0xffffffff must fail before fflate.unzipSync loops
    const makeCraftedZip64 = (useClassicSentinels: boolean): Uint8Array => {
      const buf = new Uint8Array(98);
      const v = new DataView(buf.buffer);
      v.setUint32(0, 0x06064b50, true);
      v.setBigUint64(4, 44n, true);
      v.setBigUint64(24, 0xffffffffn, true);
      v.setBigUint64(32, 0xffffffffn, true);
      v.setUint32(56, 0x07064b50, true);
      v.setBigUint64(64, 0n, true);
      v.setUint32(72, 1, true);
      v.setUint32(76, 0x06054b50, true);
      if (useClassicSentinels) {
        v.setUint16(84, 0xffff, true);
        v.setUint16(86, 0xffff, true);
        v.setUint32(88, 0xffffffff, true);
        v.setUint32(92, 0xffffffff, true);
      }
      return buf;
    };
    for (const useClassicSentinels of [true, false]) {
      const crafted = makeCraftedZip64(useClassicSentinels);
      expect(() => assertSafeArchive(crafted, 'social-studio-project.json')).toThrow('unsupported ZIP64 project archive');
      await refuses(crafted, 'unsupported ZIP64 project archive');
    }

    // ZIP64 sentinels in EOCD
    for (const [offset, size, value] of [
      [8, 2, 0xffff],
      [10, 2, 0xffff],
      [12, 4, 0xffffffff],
      [16, 4, 0xffffffff],
    ] as const) {
      const forged = base.slice();
      const v = new DataView(forged.buffer);
      if (size === 2) v.setUint16(eocd + offset, value, true);
      else v.setUint32(eocd + offset, value, true);
      expect(() => symlinkNames(forged)).toThrow('unsupported ZIP64 project archive');
    }

    // Multi-disk EOCD flags and per-entry disk start
    for (const offset of [4, 6]) {
      const multi = base.slice();
      new DataView(multi.buffer).setUint16(eocd + offset, 1, true);
      await refuses(multi, 'multi-disk project archive is not supported');
    }
    const cdStart = new DataView(base.buffer, base.byteOffset, base.byteLength).getUint32(eocd + 16, true);
    const entryMulti = base.slice();
    new DataView(entryMulti.buffer).setUint16(cdStart + 34, 1, true);
    await refuses(entryMulti, 'multi-disk project archive is not supported');

    // eocd+8 (disk entries) !== eocd+10 (total entries) while hiding a symlink entry
    const mismatch = asSymlink(base, 'link');
    new DataView(mismatch.buffer).setUint16(eocd + 10, 1, true);
    await refuses(mismatch, 'invalid project archive');

    // fflate-benign manifest-only count vs inflated total entries
    const mismatchHigh = base.slice();
    new DataView(mismatchHigh.buffer).setUint16(eocd + 8, 1, true);
    await refuses(mismatchHigh, 'invalid project archive');

    // Trailing garbage, bad cdSize, and corrupted central-directory signature
    const trailing = new Uint8Array(base.length + 1);
    trailing.set(base, 0);
    expect(() => symlinkNames(trailing)).toThrow('invalid project archive');
    const badSize = base.slice();
    new DataView(badSize.buffer).setUint32(eocd + 12, 1, true);
    expect(() => symlinkNames(badSize)).toThrow('invalid project archive');
    const badSig = base.slice();
    new DataView(badSig.buffer).setUint32(cdStart, 0, true);
    expect(() => symlinkNames(badSig)).toThrow('invalid project archive');
  });
});

describe('package symlink containment (real disk)', () => {
  it('refuses symlinked files, directories, licenses, pages and default export dir escaping project root', async () => {
    const rt = await createDiskRuntime();
    try {
      const outside = nodePath.join(rt.dir, 'outside');
      const secret = nodePath.join(outside, 'credentials.json');
      await fsp.mkdir(outside, { recursive: true });
      await fsp.writeFile(secret, '{"secret":"top-secret"}');

      const project = await newProject(rt);
      await fsp.mkdir(nodePath.join(project.root, 'assets'), { recursive: true });
      await fsp.mkdir(nodePath.join(project.root, 'reference'), { recursive: true });
      await fsp.writeFile(nodePath.join(project.root, 'reference', 'ref.png'), PNG_1X1);

      // 1. Symlinked asset file pointing outside project
      await fsp.symlink(secret, nodePath.join(project.root, 'assets', 'leak.png'));
      await project.writePageHtml('p1', '<img src="../assets/leak.png">');
      await expect(exportProject(project)).rejects.toThrow('missing or external local dependency: ../assets/leak.png');

      // 2. Symlinked directory inside assets pointing outside project
      await fsp.symlink(outside, nodePath.join(project.root, 'assets', 'linked'));
      await project.writePageHtml('p1', '<img src="../assets/linked/credentials.json">');
      await expect(exportProject(project)).rejects.toThrow('missing or external local dependency: ../assets/linked/credentials.json');

      // 3. Symlinked asset pointing to internal working dir reference/
      await fsp.symlink(nodePath.join(project.root, 'reference', 'ref.png'), nodePath.join(project.root, 'assets', 'sneaky.png'));
      await project.writePageHtml('p1', '<img src="../assets/sneaky.png">');
      await expect(exportProject(project)).rejects.toThrow('reference/');

      // 4. Symlinked font LICENSE file pointing outside project
      await fsp.mkdir(nodePath.join(project.root, 'fonts', 'x'), { recursive: true });
      await fsp.writeFile(nodePath.join(project.root, 'fonts', 'x', 'x.woff2'), 'wOF2');
      await fsp.writeFile(nodePath.join(project.root, 'fonts', 'x', 'f.css'), '@font-face{src:url("./x.woff2")}');
      await fsp.symlink(secret, nodePath.join(project.root, 'fonts', 'x', 'LICENSE.txt'));
      await project.writePageHtml('p1', '<link rel="stylesheet" href="../fonts/x/f.css">');
      await expect(exportProject(project)).rejects.toThrow('missing or external local dependency: fonts/x/LICENSE.txt');

      // 5. Symlinked page HTML pointing outside project
      await project.writePageHtml('p1', '<div class="post"></div>');
      const p1Path = project.pageHtmlPath('p1');
      await fsp.rm(p1Path);
      await fsp.symlink(secret, p1Path);
      await expect(exportProject(project)).rejects.toThrow('page outside project');

      // 6. Symlinked default exports/ directory pointing outside project
      await fsp.rm(p1Path);
      await fsp.writeFile(p1Path, pageHtml('ok', false));
      await fsp.rm(project.exportsDir, { recursive: true, force: true });
      await fsp.symlink(outside, project.exportsDir);
      await expect(exportProject(project)).rejects.toThrow('export path outside project');
      await expect(fsp.stat(nodePath.join(outside, 'project.popost.zip'))).rejects.toMatchObject({ code: 'ENOENT' });

      // 7. Dangling project.popost.zip.tmp symlink pointing outside project must be rejected without writing outside
      await fsp.rm(project.exportsDir, { recursive: true, force: true });
      await fsp.mkdir(project.exportsDir, { recursive: true });
      const outsideTmpTarget = nodePath.join(outside, 'pwned.zip');
      const danglingTmp = nodePath.join(project.exportsDir, 'project.popost.zip.tmp');
      await fsp.symlink(outsideTmpTarget, danglingTmp);
      await expect(exportProject(project)).rejects.toThrow('export path outside project');
      await expect(fsp.stat(outsideTmpTarget)).rejects.toMatchObject({ code: 'ENOENT' });

      // 8. Dangling target symlink project.popost.zip pointing outside project must also be rejected
      await fsp.rm(danglingTmp);
      const outsideZipTarget = nodePath.join(outside, 'pwned-target.zip');
      await fsp.symlink(outsideZipTarget, nodePath.join(project.exportsDir, 'project.popost.zip'));
      await expect(exportProject(project)).rejects.toThrow('export path outside project');
      await expect(fsp.stat(outsideZipTarget)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rt.cleanup();
    }
  });

  it('rejects dangling symlinks inside importProject destination via isRealTargetInside', async () => {
    const rt = await createDiskRuntime();
    try {
      const outside = nodePath.join(rt.dir, 'outside');
      const outsideFile = nodePath.join(outside, 'pwned.html');
      await fsp.mkdir(outside, { recursive: true });
      const dest = nodePath.join(rt.dir, 'dest');
      const archive = zipSync({
        'social-studio-project.json': encode(JSON.stringify({ version: 2, pages: [] })),
        'pages/p1.html': encode('<p>x</p>'),
      });
      // Inject a dangling symlink at dest/pages/p1.html right after mkdir(dest) runs inside importProject.
      const origMkdir = rt.fs.mkdir.bind(rt.fs);
      const wrappedFs = {
        ...rt.fs,
        mkdir: async (p: string) => {
          await origMkdir(p);
          if (nodePath.resolve(p) === nodePath.resolve(dest)) {
            await fsp.mkdir(nodePath.join(dest, 'pages'), { recursive: true });
            await fsp.symlink(outsideFile, nodePath.join(dest, 'pages', 'p1.html'));
          }
        },
      };
      const wrappedRt = { ...rt, fs: wrappedFs };
      await expect(importProject(wrappedRt, archive, dest)).rejects.toThrow('unsafe archive path');
      await expect(fsp.stat(outsideFile)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsp.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rt.cleanup();
    }
  });

  it('rejects a dangling symlink destination in importProject via lstat without dereferencing', async () => {
    const rt = await createDiskRuntime();
    try {
      const outsideMissing = nodePath.join(rt.dir, 'outside-new-dir');
      const danglingDest = nodePath.join(rt.dir, 'dangling-dest');
      await fsp.symlink(outsideMissing, danglingDest);
      const archive = zipSync({
        'social-studio-project.json': encode(JSON.stringify({ version: 2, pages: [] })),
      });
      await expect(importProject(rt, archive, danglingDest)).rejects.toThrow('destination already exists');
      await expect(fsp.stat(outsideMissing)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rt.cleanup();
    }
  });
});
