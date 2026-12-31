import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError, sendJson } from './router-http.ts';

export type UploadRole = 'ref_video' | 'person_image' | 'ref_audio' | 'layer_ref_image' | 'broll_video' | 'bgm_audio' | 'cta_image';

export const STATIC_MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/x-m4v',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

/**
 * Safe MIME map for untrusted/user-supplied job files under /api/jobs/:id/files/*.
 * Explicitly excludes active content types (.svg, .html, .htm, .js, .mjs, .css, .xml)
 * so they are always downgraded to application/octet-stream + Content-Disposition: attachment.
 */
export const SAFE_JOB_FILE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/x-m4v',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

export const ALLOWED_UPLOAD_EXTS: Record<UploadRole, ReadonlySet<string>> = {
  ref_video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']),
  person_image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  ref_audio: new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']),
  layer_ref_image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
  broll_video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']),
  bgm_audio: new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']),
  cta_image: new Set(['.png', '.jpg', '.jpeg', '.webp']),
};

export const DEFAULT_UPLOAD_EXT: Record<UploadRole, string> = {
  ref_video: '.mp4',
  person_image: '.png',
  ref_audio: '.wav',
  layer_ref_image: '.png',
  broll_video: '.mp4',
  bgm_audio: '.mp3',
  cta_image: '.png',
};

export const VALID_UPLOAD_ROLES = new Set<string>([
  'ref_video',
  'person_image',
  'ref_audio',
  'layer_ref_image',
  'broll_video',
  'bgm_audio',
  'cta_image',
]);

export const MAX_STUDIO_SOURCE_BYTES = 16 * 1024 * 1024;

export function isUploadRole(role: string | null): role is UploadRole {
  return role !== null && VALID_UPLOAD_ROLES.has(role);
}

export function resolveCanonicalPath(targetPath: string): string | null {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      lstatSync(cur);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return null;
      }
      const parent = dirname(cur);
      if (parent === cur) return null;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  try {
    const realBase = realpathSync(cur);
    return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
  } catch {
    // Broken/dangling symlink or unreadable ancestor
    return null;
  }
}

export function isRelInside(rel: string): boolean {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.includes('..\\') && !isAbsolute(rel);
}

export function resolveInside(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return null;
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, relPath);
  if (!isRelInside(relative(absRoot, absTarget))) return null;

  const rootReal = resolveCanonicalPath(absRoot);
  const targetReal = resolveCanonicalPath(absTarget);
  if (!rootReal || !targetReal) return null;
  if (!isRelInside(relative(rootReal, targetReal))) return null;
  return absTarget;
}

export function pipeFileStream(res: ServerResponse, absPath: string, opts?: { start?: number; end?: number }): void {
  const stream = createReadStream(absPath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Failed to read file stream' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

export function sendFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  absPath: string,
  options: { downloadName?: string; sandboxed?: boolean; headOnly?: boolean; cacheControl?: string } = {},
): void {
  let stat;
  try {
    stat = statSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') {
      sendJson(res, 404, { error: 'File not found' });
      return;
    }
    throw err;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'Not a file' });
    return;
  }
  const headOnly = Boolean(options.headOnly);
  const ext = extname(absPath).toLowerCase();
  const sandboxed = Boolean(options.sandboxed);
  const mappedMime = sandboxed ? SAFE_JOB_FILE_MIME_MAP[ext] : STATIC_MIME_MAP[ext];
  const mime = mappedMime || 'application/octet-stream';
  const baseHeaders: Record<string, string | number> = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': options.cacheControl ?? 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (sandboxed) {
    baseHeaders['content-security-policy'] = "default-src 'none'; sandbox";
  } else {
    baseHeaders['x-frame-options'] = 'DENY';
    if (ext === '.html') {
      baseHeaders['content-security-policy'] = "frame-ancestors 'none'";
    }
  }
  const forcedAttachmentName = sandboxed && !mappedMime ? absPath.split(/[/\\]/).pop() || 'file.bin' : undefined;
  const effectiveDownloadName = options.downloadName || forcedAttachmentName;
  if (effectiveDownloadName) {
    const asciiName = effectiveDownloadName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const utf8Name = encodeURIComponent(effectiveDownloadName).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    baseHeaders['content-disposition'] = `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`;
  }

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      let start: number;
      let end: number;
      if (!m[1] && m[2]) {
        // Suffix range: bytes=-N (last N bytes)
        const suffixLen = Number(m[2]);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0 || stat.size === 0) {
          res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
          return;
        }
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': end - start + 1,
      });
      if (headOnly) {
        res.end();
        return;
      }
      pipeFileStream(res, absPath, { start, end });
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
  if (headOnly) {
    res.end();
    return;
  }
  pipeFileStream(res, absPath);
}

export function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  if (!cleaned) return fallback;
  if (cleaned.length <= 120) return cleaned;
  const ext = extname(cleaned);
  if (ext && ext.length < 120) {
    return `${cleaned.slice(0, 120 - ext.length)}${ext}`;
  }
  return cleaned.slice(0, 120);
}

export function resolveUploadExtension(role: UploadRole, rawFilenameParam: string | null): { safeName: string; ext: string } {
  const defaultExt = DEFAULT_UPLOAD_EXT[role];
  const trimmed = rawFilenameParam?.trim() ?? '';
  if (!trimmed) {
    return { safeName: `${role}${defaultExt}`, ext: defaultExt };
  }
  // Extract and validate extension BEFORE truncating stem to 120 chars
  const cleanedFull = trimmed.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  let rawExt = extname(cleanedFull).toLowerCase();
  // Catch dotfile-style extension tricks like ".svg" or ".html" where path.extname returns ""
  if (!rawExt && /^\.[a-z0-9]+$/i.test(cleanedFull)) {
    rawExt = cleanedFull.toLowerCase();
  }
  const safeName = sanitizeFilename(cleanedFull, `${role}${defaultExt}`);
  if (!rawExt) {
    return { safeName, ext: defaultExt };
  }
  if (!ALLOWED_UPLOAD_EXTS[role].has(rawExt)) {
    throw new HttpError(
      400,
      `不支持的上传文件格式 "${rawExt}"（${role} 仅允许 ${[...ALLOWED_UPLOAD_EXTS[role]].join(', ')}）`,
    );
  }
  return { safeName, ext: rawExt };
}

export function safeRmPath(absPath: string | null): void {
  if (!absPath) return;
  try {
    rmSync(absPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

export function isRegularNonSymlinkFile(absPath: string | null): boolean {
  if (!absPath) return false;
  try {
    const st = lstatSync(absPath);
    return !st.isSymbolicLink() && st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function writeFileAtomicNoSymlink(destAbs: string, content: string | Buffer, mode?: number): void {
  if (existsSync(destAbs) && lstatSync(destAbs).isSymbolicLink()) {
    throw new Error('refusing to overwrite symlink');
  }
  const tmpAbs = `${destAbs}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpAbs, content, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      try {
        chmodSync(tmpAbs, mode);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
    }
    renameSync(tmpAbs, destAbs);
  } catch (err) {
    safeRmPath(tmpAbs);
    throw err;
  }
}

export function readReferencedProjectFiles(workDir: string): Set<string> {
  const out = new Set<string>();
  const videoJsonAbs = resolveInside(workDir, 'project/video.json');
  if (!videoJsonAbs || !isRegularNonSymlinkFile(videoJsonAbs)) return out;
  try {
    if (statSync(videoJsonAbs).size > MAX_STUDIO_SOURCE_BYTES) return out;
    const parsed = JSON.parse(readFileSync(videoJsonAbs, 'utf8')) as { materials?: Array<{ file?: unknown }> };
    for (const mat of parsed.materials ?? []) {
      if (typeof mat?.file === 'string' && mat.file.trim()) {
        out.add(mat.file.trim().replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
  } catch {
    // ignore unreadable project manifest when only building companion hints
  }
  return out;
}
