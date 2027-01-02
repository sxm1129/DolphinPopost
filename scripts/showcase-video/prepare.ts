import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve as pathResolve, sep } from 'node:path';
import { createNodeRuntime } from '../../skills/popost/src/node-runtime';
import { loadWords } from '../../skills/popost/src/video/compile/words';
import { probeFootage } from '../../skills/popost/src/video/compile/footage';
import { checkProject, readProjectFiles } from '../../skills/popost/src/video/project/check';
import { parseProject } from '../../skills/popost/src/video/project/schema';
import { editSchemas } from '../../skills/popost/src/video/preview/edit/routes';
import { shellHtml } from '../../skills/popost/src/video/preview/html';
import { resolve } from '../../skills/popost/src/video/timeline/resolve';

interface ShowcaseCase {
  id: string;
  project: string;
  video: string;
  titles: { en: string; zh: string };
  sceneAssets?: string[];
}

const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value) + '\n');
const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);

export const prepare = async (output: string, cases: ShowcaseCase[]) => {
  const rt = createNodeRuntime('codex');
  await mkdir(output, { recursive: true });
  const shell = shellHtml(true);
  const inline = shell.indexOf('<script>');
  const shellEnd = shell.lastIndexOf('</script>');
  if (inline < 0 || shellEnd < inline) throw new Error('Studio shell script is missing');
  const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'self'; form-action 'none'";
  const demoStyle = '#studio-export-open,#studio-compare,.studio-side-body:has(input[type=file]) > .primary,.studio-side-body > input[type=file] + .studio-note{display:none!important}';
  const html = (locale: string) => shell.slice(0, inline)
    .replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="' + csp + '"><style>' + demoStyle + '</style>')
    .replace('lang="en"', 'lang="' + locale + '"')
    + '<script type="module" src="../host.js"></script>' + shell.slice(shellEnd + '</script>'.length);
  await writeFile(join(output, 'studio.js'), shell.slice(inline + '<script>'.length, shellEnd));
  await writeJson(join(output, 'schema.json'), editSchemas());

  for (const item of cases) {
    if (!/^case-\d{2}$/.test(item.id)) throw new Error('Invalid showcase case ID');
    const root = await realpath(item.project);
    const raw = JSON.parse(await readFile(join(root, 'video.json'), 'utf8'));
    // A public playback copy needs timeline data, not production notes.
    delete raw.note;
    const { project, problems } = parseProject(raw);
    if (!project || problems.some((problem) => problem.level === 'error')) {
      throw new Error(item.id + ': ' + JSON.stringify(problems));
    }
    const [files, footage, words] = await Promise.all([
      readProjectFiles(rt, project, root),
      probeFootage(rt, project, root),
      loadWords(rt, project, root),
    ]);
    const errors = checkProject(project, { files, footage: footage.info, words })
      .filter((problem) => problem.level === 'error');
    if (errors.length) throw new Error(item.id + ': ' + JSON.stringify(errors));
    if (Object.values(footage.native ?? {}).includes(false)) throw new Error(item.id + ' requires browser-compatible footage');

    const target = join(output, item.id);
    const videos = new Map(project.materials.flatMap((material) => {
      const info = footage.info[material.id];
      return material.kind === 'video' && material.file && info && !('error' in info) ? [[material.file, info] as const] : [];
    }));
    const audioMaterials = new Set(project.materials
      .filter((material) => material.kind === 'audio')
      .map((material) => material.file));
    const audioFiles: Record<string, string> = {};
    const assets = [...new Set([...files.present, ...(item.sceneAssets ?? [])])].sort();
    for (const file of assets) {
      if (!/^[a-zA-Z0-9_./-]+$/.test(file) || file.split('/').some((part) => !part || part === '..' || part === '.')) {
        throw new Error('Asset path must stay inside the project: ' + file);
      }
      const source = await realpath(pathResolve(root, file));
      const rel = relative(root, source);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        throw new Error('Asset path must stay inside the project: ' + file);
      }
      const copy = join(target, 'project', file);
      await mkdir(dirname(copy), { recursive: true });
      const video = videos.get(file);
      if (video?.hasAudio || audioMaterials.has(file)) {
        const audio = file + '.m4a';
        ffmpeg(['-i', source, '-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
          join(target, 'project', audio)]);
        audioFiles[file] = audio;
      }
      if (!video) {
        if (!audioMaterials.has(file)) await copyFile(source, copy);
        continue;
      }
      // Keep original timing and aspect ratio. Short GOPs keep public timeline seeks responsive.
      ffmpeg(['-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-vf',
        "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
        '-g', String(Math.max(1, Math.round(video.fps / 2))), '-fps_mode', 'passthrough',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        '-f', 'mp4', copy]);
    }
    const thumbs = join(target, 'thumbs');
    await mkdir(thumbs, { recursive: true });
    // Sample the already-published MP4 for the timeline's navigation thumbnails.
    if (!item.video || item.video.startsWith('-') || basename(item.video).startsWith('-')) {
      throw new Error(item.id + ': invalid video path');
    }
    const videoSource = await realpath(item.video);
    if (videoSource.startsWith('-') || basename(videoSource).startsWith('-')) {
      throw new Error(item.id + ': invalid video path');
    }
    ffmpeg(['-i', videoSource, '-vf',
      'fps=1/2:start_time=0,scale=144:96:force_original_aspect_ratio=decrease', '-c:v', 'libwebp',
      '-start_number', '0', join(thumbs, '%03d.webp')]);
    const thumbnailCount = (await readdir(thumbs)).length;
    if (thumbnailCount === 0) throw new Error(item.id + ' has no timeline thumbnails');
    await writeJson(join(target, 'sample.json'), {
      titles: item.titles, source: raw, assets, scenes: files.scenes, footage: footage.info, words, audioFiles, thumbnailCount,
    });
    await writeFile(join(target, 'zh.html'), html('zh-CN'));
    await writeFile(join(target, 'en.html'), html('en'));
    const timeline = resolve(project, footage.info, words);
    console.log(item.id + ': ' + timeline.segments.length + ' segments, ' + timeline.frames / timeline.canvas.fps + ' s, ' + assets.length + ' project assets');
  }
};
