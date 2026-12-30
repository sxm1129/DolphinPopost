/**
 * Portable editable project ZIP (port of `project_bundle.py`). No credentials, generator history or absolute paths.
 * `exportProject` ships an explicit allowlist: the manifest, the pages and what they link to, the licenses of those
 * fonts, plus the editor build and the licensed font bank when this installation has them. `importProject` validates
 * the archive first, then unpacks it into a directory that did not exist.
 */
import { unzipSync, zipSync, type ZipOptions, type Zippable } from 'fflate';
import { Project, MANIFEST_NAME } from '../core/project';
import { pyUnquote } from '../core/pyjson';
import { isFile, isInside, relPosix, sha256, walkFiles } from '../core/util';
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import { ValueError } from './errors';
import { fromCwd } from './io';
import { assertSafeArchive, MAX_EXPANDED } from './zip-inspect';

const FONT_EXTENSIONS = new Set(['.woff2', '.woff', '.ttf', '.otf']);
const INTERNAL = ['reference/', 'production/'];
/** `OPEN.txt` in the ZIP: how to keep editing the project. */
const openTxt = (): string =>
  msg(
    [
      'This is an editable Popost project.',
      '',
      'To keep editing it, install Node.js 20.19 or newer, then run in a terminal:',
      '  npx popost unpack --file <this-zip-file> --dir <new-project-directory>',
      '  npx popost present --dir <new-project-directory>',
      '',
      'Agents: add --host codex (or the name of your host) to `present` and open the returned URL in a side panel.',
      'The project is plain files: pages/*.html are the layout, assets/ holds the images.',
      'PNG export needs a local Chrome or Chromium (see `npx popost doctor --dir <new-project-directory>`).',
      '',
    ].join('\n'),
    [
      '这是一个可编辑的 Popost 工程。',
      '',
      '要继续编辑，请安装 Node.js 20.19 或更新版本，然后在终端里运行：',
      '  npx popost unpack --file <这个 ZIP 文件> --dir <新工程目录>',
      '  npx popost present --dir <新工程目录>',
      '',
      'Agent：在 `present` 后加上 --host codex（或你的宿主名称），并在侧边栏打开返回的地址。',
      '工程就是普通文件：pages/*.html 是版式，assets/ 里是图片。',
      '导出 PNG 需要本机的 Chrome 或 Chromium（见 `npx popost doctor --dir <新工程目录>`）。',
      '',
    ].join('\n'),
  );

const links = (text: string): string[] => [
  ...[...text.matchAll(/(?:src|href)=['"]([^'"]+)/gi)].map((m) => m[1]!),
  ...[...text.matchAll(/url\(\s*['"]?([^)'"]+)/gi)].map((m) => m[1]!),
];

/** Canonical path of an existing file inside `root`, or `null` when missing or escaping via symlink. */
const resolveRealInside = async (
  rt: Runtime,
  root: string,
  target: string,
): Promise<{ path: string; realRoot: string; realPath: string } | null> => {
  const absRoot = rt.path.resolve(root);
  const absTarget = rt.path.resolve(absRoot, target);
  if (!isInside(rt, absRoot, absTarget) || !(await isFile(rt, absTarget))) return null;
  if (!rt.fs.realpath) return { path: absTarget, realRoot: absRoot, realPath: absTarget };
  try {
    const [realRoot, realPath] = await Promise.all([rt.fs.realpath(absRoot), rt.fs.realpath(absTarget)]);
    if (!isInside(rt, realRoot, realPath)) return null;
    return { path: absTarget, realRoot, realPath };
  } catch {
    return null;
  }
};

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** True when `target` (and every component below `root`) resolves inside `root` without dangling symlinks or loops. */
const isRealTargetInside = async (rt: Runtime, root: string, target: string): Promise<boolean> => {
  const absRoot = rt.path.resolve(root);
  const absTarget = rt.path.resolve(absRoot, target);
  if (!isInside(rt, absRoot, absTarget)) return false;
  if (!rt.fs.realpath) return true;
  let realRoot: string;
  try {
    realRoot = await rt.fs.realpath(absRoot);
  } catch {
    return false;
  }
  let probe = absTarget;
  for (;;) {
    try {
      const realProbe = await rt.fs.realpath(probe);
      return isInside(rt, realRoot, realProbe);
    } catch (error) {
      if (!isEnoent(error)) return false;
      const parent = rt.path.dirname(probe);
      if (parent === probe) return false;
      const name = rt.path.basename(probe);
      // A dangling symlink fails realpath with ENOENT while still appearing in its parent directory.
      const entries = await rt.fs.readdir(parent).catch((re: unknown) => (isEnoent(re) ? undefined : null));
      if (entries === null || (entries !== undefined && entries.includes(name))) return false;
      probe = parent;
    }
  }
};

/** Local files a page or stylesheet pulls in; anything external, missing or outside the project is an error. */
const resolveLink = async (
  rt: Runtime,
  root: string,
  source: string,
  raw: string,
): Promise<{ path: string; realRel: string } | null> => {
  const link = raw.trim();
  if (link.startsWith('data:') || link.startsWith('#')) return null;
  if (link.includes('://') || link.startsWith('//')) throw new ValueError(msg(`external dependency in project: ${link}`, `工程里有外部依赖：${link}`));
  const target = pyUnquote(link.split('?')[0]!.split('#')[0]!);
  if (target.includes('\0')) throw new ValueError(msg(`missing or external local dependency: ${link}`, `本地依赖缺失或在工程之外：${link}`));
  const resource = rt.path.resolve(rt.path.dirname(source), target);
  const safe = await resolveRealInside(rt, root, resource);
  if (!safe)
    throw new ValueError(msg(`missing or external local dependency: ${link}`, `本地依赖缺失或在工程之外：${link}`));
  return { path: safe.path, realRel: relPosix(rt, safe.realRoot, safe.realPath) };
};

/** Project-relative path → absolute file, for everything the pages reach (depth first, like the Python walk). */
const collectEntries = async (project: Project): Promise<Map<string, string>> => {
  const { rt, root } = project;
  const entries = new Map<string, string>([[MANIFEST_NAME, project.manifestPath]]);
  for (const page of project.manifest.pages) {
    const path = rt.path.resolve(project.pageHtmlPath(page.id));
    if (!(await resolveRealInside(rt, root, path))) throw new ValueError(msg('page outside project', '页面在工程目录之外'));
    entries.set(page.htmlPath, path);
  }
  const pending = [...entries].filter(([rel]) => rel.endsWith('.html')).map(([, path]) => path);
  const visited = new Set<string>();
  for (let source = pending.pop(); source !== undefined; source = pending.pop()) {
    if (visited.has(source)) continue;
    visited.add(source);
    const safeSource = await resolveRealInside(rt, root, source);
    if (!safeSource) throw new ValueError(msg('page outside project', '页面在工程目录之外'));
    for (const raw of links(await rt.fs.readText(safeSource.realPath))) {
      const resource = await resolveLink(rt, root, source, raw);
      if (!resource) continue;
      const rel = relPosix(rt, root, resource.path);
      if (INTERNAL.some((prefix) => rel.startsWith(prefix) || resource.realRel.startsWith(prefix)))
        throw new ValueError(
          msg(
            `${relPosix(rt, root, source)} uses ${rel}, a working file that does not ship (${INTERNAL.join(' and ')} stay out of the package): copy the picture into assets/, point the page at the copy, then package again`,
            `${relPosix(rt, root, source)} 用到了 ${rel}，这是不随工程打包的工作文件（${INTERNAL.join(' 和 ')} 不进入工程包）：请把图片复制到 assets/，让页面改用这份副本，然后重新打包`,
          ),
        );
      entries.set(rel, resource.path);
      if (['.css', '.html'].includes(rt.path.extname(resource.path))) pending.push(resource.path);
    }
  }
  return entries;
};

/** The license files next to every font file the project ships. */
const addLicenses = async (project: Project, entries: Map<string, string>): Promise<void> => {
  const { rt, root } = project;
  for (const file of [...entries.values()].filter((f) => FONT_EXTENSIONS.has(rt.path.extname(f)))) {
    const dir = rt.path.dirname(file);
    for (const name of (await rt.fs.readdir(dir)).filter((n) => n.includes('LICENSE'))) {
      const license = rt.path.join(dir, name);
      if (!(await isFile(rt, license))) continue;
      const safe = await resolveRealInside(rt, root, license);
      if (!safe) {
        const rel = relPosix(rt, root, license);
        throw new ValueError(msg(`missing or external local dependency: ${rel}`, `本地依赖缺失或在工程之外：${rel}`));
      }
      entries.set(relPosix(rt, root, license), safe.path);
    }
  }
};

/** Only safe metadata travels: no provider settings, plans, reviews or sources, and the concept is closed. */
const portableManifest = (project: Project, shipped: ReadonlySet<string>) => {
  const manifest = JSON.parse(JSON.stringify(project.manifest)) as Record<string, unknown>;
  const assets = Array.isArray(manifest.assets) ? (manifest.assets as { path?: string }[]) : [];
  manifest.assets = assets.filter((asset) => asset.path !== undefined && shipped.has(asset.path));
  manifest.sources = [];
  manifest.concept = { status: 'manual', prompt: null, fixture: null };
  for (const key of ['provider', 'seriesPlan', 'seriesReview', 'templateProfile', 'reviews']) delete manifest[key];
  manifest.delivery = { kind: 'editable-project', reviewStatus: 'draft-after-import' };
  return manifest;
};

/** The editor build and the font bank of this installation, under `runtime/assets/`; only what is present is shipped. */
const runtimeFiles = async (rt: Runtime): Promise<Map<string, string>> => {
  const files = new Map<string, string>();
  const assets = rt.path.join(rt.skillRoot, 'assets');
  const add = (file: string) => files.set(`runtime/assets/${relPosix(rt, assets, file)}`, file);
  for (const file of await walkFiles(rt, rt.path.join(assets, 'canvas'))) add(file);
  const fontRoot = rt.path.join(assets, 'fonts');
  const palette = rt.path.join(fontRoot, 'palette.json');
  if (!(await isFile(rt, palette))) return files;
  add(palette);
  const notice = rt.path.join(fontRoot, 'NOTICE.txt');
  if (await isFile(rt, notice)) add(notice);
  const roles = (JSON.parse(await rt.fs.readText(palette)) as { roles?: { id: string; cssPath: string }[] }).roles ?? [];
  for (const role of roles) {
    const dir = rt.path.join(fontRoot, role.id);
    const present = (await walkFiles(rt, dir)).filter((f) => rt.path.dirname(f) === dir);
    if (!present.some((f) => f.endsWith('.woff2'))) continue; // a role without its font files would only ship dead CSS
    for (const file of [rt.path.join(fontRoot, role.cssPath), ...present])
      if (await isFile(rt, file)) add(file);
  }
  return files;
};

/** Fonts are already compressed: store `.woff2` as it is, deflate everything else. */
const payload = (rt: Runtime, path: string, data: Uint8Array): [Uint8Array, ZipOptions] => [
  data,
  { level: path.endsWith('.woff2') ? 0 : 6, mtime: rt.now() },
];

/** Writes the delivery ZIP (default `exports/project.popost.zip`) and returns its absolute path. */
export const exportProject = async (project: Project, out?: string): Promise<string> => {
  const { rt } = project;
  const target = out ? fromCwd(rt, out) : rt.path.join(project.exportsDir, 'project.popost.zip');
  const tmp = `${target}.${rt.randomUUID()}.tmp`;
  if (
    !out &&
    (!(await isRealTargetInside(rt, project.root, target)) ||
      !(await isRealTargetInside(rt, project.root, `${target}.tmp`)) ||
      !(await isRealTargetInside(rt, project.root, tmp)))
  )
    throw new ValueError(msg('export path outside project', '导出路径在工程目录之外'));
  const entries = await collectEntries(project);
  await addLicenses(project, entries);
  const zippable: Zippable = {};
  const manifest = portableManifest(project, new Set(entries.keys()));
  zippable[MANIFEST_NAME] = payload(rt, MANIFEST_NAME, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  for (const [rel, path] of entries) {
    if (rel === MANIFEST_NAME) continue;
    const safe = await resolveRealInside(rt, project.root, path);
    if (!safe) throw new ValueError(msg(`missing resource: ${rel}`, `资源缺失：${rel}`));
    zippable[rel] = payload(rt, rel, await rt.fs.readFile(safe.realPath));
  }
  for (const [rel, path] of await runtimeFiles(rt)) zippable[rel] = payload(rt, rel, await rt.fs.readFile(path));
  zippable['OPEN.txt'] = payload(rt, 'OPEN.txt', new TextEncoder().encode(openTxt()));
  try {
    await rt.fs.writeFile(tmp, zipSync(zippable));
    await rt.fs.rename(tmp, target);
  } catch (error) {
    await rt.fs.rm(tmp).catch(() => undefined);
    throw error;
  }
  return target;
};

/** After unpacking: every page file exists and every listed asset is inside the project with a matching checksum. */
const verifyUnpacked = async (project: Project): Promise<void> => {
  const { rt, root } = project;
  for (const page of project.manifest.pages)
    if (!(await resolveRealInside(rt, root, project.pageHtmlPath(page.id)))) throw new ValueError(msg(`missing page ${page.id}`, `缺少页面 ${page.id}`));
  for (const asset of project.manifest.assets) {
    const resource = rt.path.resolve(root, asset.path);
    const safe = await resolveRealInside(rt, root, resource);
    if (!safe) throw new ValueError(msg('missing or unsafe asset', '资产缺失或路径不安全'));
    if (asset.sha256 && sha256(await rt.fs.readFile(safe.realPath)) !== asset.sha256)
      throw new ValueError(msg('asset checksum mismatch', '资产校验和不一致'));
  }
};

/**
 * Validate the archive, unpack it into a new directory and load it as a project. Names and sizes are checked before
 * anything is written; the project is then loaded and verified in place, and the directory is removed again if that
 * fails (a virtual disk may not support renaming a directory, so there is no staging directory to swap in).
 */
export const importProject = async (rt: Runtime, data: Uint8Array, destination: string): Promise<Project> => {
  const dest = fromCwd(rt, destination);
  if (await rt.fs.stat(dest)) throw new ValueError(msg('destination already exists; choose a new project directory', '目标目录已存在；请选择一个新的工程目录'));
  assertSafeArchive(data, MANIFEST_NAME);
  const files = unzipSync(data, { filter: (file) => !file.name.endsWith('/') });
  // The sizes in the directory are the archive's own claim; check what actually came out as well.
  if (Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0) > MAX_EXPANDED) throw new ValueError(msg('project archive too large', '工程压缩包过大'));
  await rt.fs.mkdir(dest);
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const path = rt.path.resolve(dest, name);
      if (!(await isRealTargetInside(rt, dest, path))) throw new ValueError(msg('unsafe archive path', '压缩包里有不安全的路径'));
      await rt.fs.writeFile(path, bytes);
    }
    const project = await Project.load(rt, dest);
    await verifyUnpacked(project);
    return project;
  } catch (error) {
    await rt.fs.rm(dest);
    throw error;
  }
};
