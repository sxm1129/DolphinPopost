import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import type { AnchorStrategy, AssetRole, JobModels, JobPlan, VoiceMode } from '../shared/types.ts';
import type { ConfigStore } from './config.ts';
import type { UpdateJobPatch, WorkbenchDb } from './db.ts';
import type { JobEventHub } from './event-hub.ts';
import { listGroupedModels } from './maas-client.ts';
import { probeMediaDuration, type ReplicationPipeline } from './pipeline.ts';
import type { JobQueue } from './queue.ts';
import type { StudioProcessPool } from './studio-pool.ts';

export interface RouterDeps {
  db: WorkbenchDb;
  configStore: ConfigStore;
  hub: JobEventHub;
  queue: JobQueue;
  pipeline: ReplicationPipeline;
  studioPool: StudioProcessPool;
  staticDir?: string;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MIME_MAP: Record<string, string> = {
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
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
};

const VALID_UPLOAD_ROLES = new Set<AssetRole>(['ref_video', 'person_image', 'ref_audio']);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URI component');
  }
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new HttpError(413, 'Request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

async function streamUploadToFile(req: IncomingMessage, targetPath: string, maxBytes = 500 * 1024 * 1024): Promise<number> {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  return await new Promise<number>((resolveDone, reject) => {
    const ws = createWriteStream(targetPath);
    let total = 0;
    let settled = false;

    const cleanupAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      req.unpipe(ws);
      req.resume();
      const removeFile = () => {
        try {
          rmSync(targetPath, { force: true });
        } catch {
          // ignore
        }
        reject(err);
      };
      if (ws.closed) {
        removeFile();
      } else {
        ws.once('close', removeFile);
        ws.destroy();
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        cleanupAndReject(new HttpError(413, 'Uploaded file exceeds 500 MB limit'));
      }
    });
    req.on('aborted', () => cleanupAndReject(new HttpError(499, 'Upload aborted by client')));
    req.on('close', () => {
      if (!req.complete) cleanupAndReject(new HttpError(499, 'Upload closed prematurely'));
    });
    req.on('error', (err) => cleanupAndReject(err));
    ws.on('error', (err) => cleanupAndReject(err));
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      resolveDone(total);
    });
    req.pipe(ws);
  });
}

function resolveInside(rootDir: string, relPath: string): string | null {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, relPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || rel.includes('..\\')) return null;
  return absTarget;
}

function pipeFileStream(res: ServerResponse, absPath: string, opts?: { start?: number; end?: number }): void {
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

function sendFileWithRange(req: IncomingMessage, res: ServerResponse, absPath: string, downloadName?: string): void {
  if (!existsSync(absPath)) {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }
  const stat = statSync(absPath);
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'Not a file' });
    return;
  }
  const mime = MIME_MAP[extname(absPath).toLowerCase()] || 'application/octet-stream';
  const baseHeaders: Record<string, string | number> = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };
  if (downloadName) {
    baseHeaders['content-disposition'] = `attachment; filename="${downloadName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`;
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
      pipeFileStream(res, absPath, { start, end });
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
  pipeFileStream(res, absPath);
}

function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_').slice(0, 120);
  return cleaned || fallback;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'same-site', 'none']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Defense-in-depth CSRF guard for the local loopback workbench API:
 * blocks cross-site browser requests carrying foreign Origin or Sec-Fetch-Site headers
 * while permitting same-origin/loopback UI requests and headerless local CLI/curl calls.
 */
export function checkLoopbackCsrf(
  method: string,
  headers: IncomingMessage['headers'],
): { ok: true } | { ok: false; reason: string } {
  if (!MUTATING_METHODS.has(method.toUpperCase())) return { ok: true };

  const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite && !ALLOWED_FETCH_SITES.has(fetchSite)) {
    return { ok: false, reason: `Cross-site request blocked (Sec-Fetch-Site: ${fetchSite})` };
  }

  const origin = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (origin) {
    try {
      const parsed = new URL(origin);
      const protoOk = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      const hostOk = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
      if (!protoOk || !hostOk) {
        return { ok: false, reason: `Cross-origin request blocked (Origin: ${origin})` };
      }
    } catch {
      return { ok: false, reason: 'Cross-origin request blocked (invalid Origin header)' };
    }
  }

  return { ok: true };
}

export function createRequestHandler(deps: RouterDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      const csrf = checkLoopbackCsrf(method, req.headers);
      if (!csrf.ok) {
        sendJson(res, 403, { error: csrf.reason });
        return;
      }
      // --- Health & Config ---
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, queue: deps.queue.stats(), config: deps.configStore.getPublic() });
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, deps.configStore.getPublic());
        return;
      }

      if (method === 'PUT' && pathname === '/api/config') {
        const body = await readJsonBody<{
          baseUrl?: string;
          apiKey?: string;
          defaults?: Partial<JobModels>;
        }>(req);
        const updated = deps.configStore.update(body);
        sendJson(res, 200, updated);
        return;
      }

      if (method === 'GET' && pathname === '/api/maas/models') {
        const resolved = deps.configStore.getResolved();
        if (!resolved.baseUrl || !resolved.apiKey) {
          sendJson(res, 200, { llm: [], image: [], video: [], tts: [], all: [], unconfigured: true });
          return;
        }
        const grouped = await listGroupedModels(resolved.baseUrl, resolved.apiKey);
        sendJson(res, 200, grouped);
        return;
      }

      // --- Jobs collection ---
      if (method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: deps.db.listJobs(50) });
        return;
      }

      if (method === 'POST' && pathname === '/api/jobs') {
        const body = await readJsonBody<{
          title?: string;
          topic?: string;
          voiceMode?: VoiceMode;
          autoRun?: boolean;
          trimStartSec?: number;
          trimEndSec?: number;
          anchorStrategy?: AnchorStrategy;
          refAudioText?: string;
          models?: Partial<JobModels>;
        }>(req);
        const resolved = deps.configStore.getResolved();
        const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
        const workDir = join(resolved.jobsDir, id);
        mkdirSync(join(workDir, 'inputs'), { recursive: true });

        const job = deps.db.createJob({
          id,
          title: body.title?.trim() || body.topic?.trim() || `复刻任务 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
          topic: body.topic?.trim() || '',
          voiceMode: body.voiceMode === 'clone_narration' ? 'clone_narration' : 'native_host',
          autoRun: Boolean(body.autoRun),
          trimStartSec: Number.isFinite(body.trimStartSec) ? Math.max(0, Number(body.trimStartSec)) : 0,
          trimEndSec: Number.isFinite(body.trimEndSec) ? Math.max(3, Number(body.trimEndSec)) : 10.7,
          anchorStrategy:
            body.anchorStrategy === 'creative' || body.anchorStrategy === 'raw_original'
              ? body.anchorStrategy
              : 'faithful_bg',
          refAudioText: body.refAudioText?.trim() || '',
          models: { ...resolved.defaults, ...body.models },
          workDir,
        });
        sendJson(res, 201, { job });
        return;
      }

      // --- Single job routes ---
      const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (jobMatch) {
        const jobId = safeDecode(jobMatch[1] ?? '');
        const sub = jobMatch[2] ?? '';
        const job = deps.db.getJob(jobId);
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }

        if (method === 'GET' && !sub) {
          sendJson(res, 200, { job, events: deps.db.listEvents(jobId, 100) });
          return;
        }

        if (method === 'PATCH' && !sub) {
          const raw = await readJsonBody<Record<string, unknown>>(req);
          const safePatch: UpdateJobPatch = {};
          if (typeof raw.title === 'string') safePatch.title = raw.title.trim().slice(0, 120) || job.title;
          if (typeof raw.topic === 'string') safePatch.topic = raw.topic.slice(0, 500);
          if (raw.voiceMode === 'native_host' || raw.voiceMode === 'clone_narration') safePatch.voiceMode = raw.voiceMode;
          if (typeof raw.autoRun === 'boolean') safePatch.autoRun = raw.autoRun;
          if (typeof raw.trimStartSec === 'number' && Number.isFinite(raw.trimStartSec) && raw.trimStartSec >= 0) {
            safePatch.trimStartSec = raw.trimStartSec;
          }
          if (typeof raw.trimEndSec === 'number' && Number.isFinite(raw.trimEndSec) && raw.trimEndSec > 0) {
            safePatch.trimEndSec = raw.trimEndSec;
          }
          if (raw.anchorStrategy === 'faithful_bg' || raw.anchorStrategy === 'creative' || raw.anchorStrategy === 'raw_original') {
            safePatch.anchorStrategy = raw.anchorStrategy;
          }
          if (typeof raw.refAudioText === 'string') safePatch.refAudioText = raw.refAudioText.slice(0, 1000);
          if (raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
            const m = raw.models as Partial<JobModels>;
            const nextRes = m.videoResolution === '480P' || m.videoResolution === '720P' || m.videoResolution === '1080P'
              ? m.videoResolution
              : job.models.videoResolution;
            safePatch.models = {
              llm: typeof m.llm === 'string' ? m.llm.trim() : job.models.llm,
              image: typeof m.image === 'string' ? m.image.trim() : job.models.image,
              video: typeof m.video === 'string' ? m.video.trim() : job.models.video,
              videoResolution: nextRes,
              tts: typeof m.tts === 'string' ? m.tts.trim() : job.models.tts,
            };
          }
          const updated = deps.db.updateJob(jobId, safePatch);
          if (updated) deps.hub.emit(jobId, 'job', updated);
          sendJson(res, 200, { job: updated });
          return;
        }

        if (method === 'DELETE' && !sub) {
          deps.queue.cancel(jobId);
          deps.studioPool.closeJob(jobId);
          deps.db.deleteJob(jobId);
          rmSync(job.workDir, { recursive: true, force: true });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && sub === 'events') {
          deps.hub.subscribe(jobId, res);
          const recent = deps.db.listEvents(jobId, 50);
          deps.hub.emit(jobId, 'snapshot', { job, events: recent });
          return;
        }

        if (method === 'POST' && sub === 'upload') {
          const role = url.searchParams.get('role') as AssetRole | null;
          if (!role || !VALID_UPLOAD_ROLES.has(role)) {
            sendJson(res, 400, { error: 'Invalid upload role (ref_video | person_image | ref_audio)' });
            return;
          }
          const rawName = url.searchParams.get('filename') || `${role}.bin`;
          const safeName = sanitizeFilename(rawName, `${role}.bin`);
          const ext = extname(safeName) || (role === 'ref_video' ? '.mp4' : role === 'person_image' ? '.png' : '.wav');
          const relPath = `inputs/${role}${ext}`;
          const absPath = join(job.workDir, relPath);
          const sizeBytes = await streamUploadToFile(req, absPath);
          const mime = MIME_MAP[ext.toLowerCase()] || 'application/octet-stream';

          const asset = deps.db.upsertAsset({
            id: randomUUID(),
            jobId,
            role,
            filename: safeName,
            relPath,
            mime,
            sizeBytes,
          });

          let durationSec: number | null = null;
          if (role === 'ref_video') {
            const resolved = deps.configStore.getResolved();
            durationSec = await probeMediaDuration(absPath, undefined, resolved.tools.ffmpegBin);
            if (durationSec !== null) {
              const defaultEnd = Math.min(durationSec, 10.7);
              deps.db.updateJob(jobId, {
                refVideoDurationSec: durationSec,
                trimStartSec: 0,
                trimEndSec: Number(defaultEnd.toFixed(1)),
              });
            }
          }

          const latest = deps.db.getJob(jobId);
          if (latest) deps.hub.emit(jobId, 'job', latest);
          sendJson(res, 200, { asset, durationSec, job: latest });
          return;
        }

        if (method === 'POST' && sub === 'voice/preview') {
          const body = await readJsonBody<{ previewText?: string; refAudioText?: string; ttsModel?: string }>(req);
          const refAudio = deps.db.getAssetByRole(jobId, 'ref_audio');
          if (!refAudio) {
            sendJson(res, 400, { error: '请先上传参考声音文件' });
            return;
          }
          if (body.refAudioText !== undefined) {
            deps.db.updateJob(jobId, { refAudioText: body.refAudioText.trim() });
          }
          const out = await deps.pipeline.runVoiceClonePreview({
            jobId,
            refAudioPath: join(job.workDir, refAudio.relPath),
            refAudioText: body.refAudioText ?? job.refAudioText,
            previewText: body.previewText || '最近大家发现了吗，咱身边换新能源家庭SUV的，好像是越来越多了！',
            ttsModel: body.ttsModel,
          });
          sendJson(res, 200, { ...out, url: `${out.url}?v=${Date.now()}` });
          return;
        }

        if (method === 'POST' && sub === 'analyze') {
          if (deps.queue.isBusy(jobId)) {
            sendJson(res, 409, { error: '该任务已在执行队列中' });
            return;
          }
          if (!deps.db.getAssetByRole(jobId, 'ref_video')) {
            sendJson(res, 400, { error: '请先上传参考视频' });
            return;
          }
          deps.db.updateJob(jobId, { status: 'queued', errorMessage: null });
          const queued = deps.queue.enqueue({
            jobId,
            run: (signal) => deps.pipeline.runAnalyzeStage(jobId, signal),
          });
          const latest = deps.db.getJob(jobId);
          if (latest) deps.hub.emit(jobId, 'job', latest);
          sendJson(res, 202, { ok: true, position: queued.position, job: latest });
          return;
        }

        if (method === 'PATCH' && sub === 'plan') {
          const body = await readJsonBody<{ plan: JobPlan; voiceMode?: VoiceMode }>(req);
          const updated = deps.db.updateJob(jobId, {
            plan: body.plan,
            ...(body.voiceMode === 'native_host' || body.voiceMode === 'clone_narration'
              ? { voiceMode: body.voiceMode }
              : {}),
          });
          if (updated) deps.hub.emit(jobId, 'job', updated);
          sendJson(res, 200, { job: updated });
          return;
        }

        if (method === 'POST' && sub === 'anchor/regenerate') {
          const body = await readJsonBody<{ prompt?: string; strategy?: AnchorStrategy; imageModel?: string }>(req);
          const out = await deps.pipeline.generateAnchorImage(jobId, body);
          sendJson(res, 200, { ...out, job: deps.db.getJob(jobId) });
          return;
        }

        if (method === 'POST' && sub === 'produce') {
          if (deps.queue.isBusy(jobId)) {
            sendJson(res, 409, { error: '该任务已在执行队列中' });
            return;
          }
          if (!job.plan) {
            sendJson(res, 400, { error: '请先完成拆解与脚本规划' });
            return;
          }
          const resolved = deps.configStore.getResolved();
          const videoModel = job.models.video || resolved.defaults.video;
          const ttsModel = job.models.tts || resolved.defaults.tts;
          if (!resolved.baseUrl || !resolved.apiKey || !videoModel) {
            sendJson(res, 400, { error: '请先在设置或任务中配置 MaaS 地址、API Key 与视频生成模型' });
            return;
          }
          if (job.voiceMode === 'clone_narration' && !ttsModel) {
            sendJson(res, 400, { error: '克隆旁白模式需要先配置声音克隆模型' });
            return;
          }
          deps.db.updateJob(jobId, { status: 'queued', errorMessage: null });
          const queued = deps.queue.enqueue({
            jobId,
            run: (signal) => deps.pipeline.runProduceStage(jobId, signal),
          });
          const latest = deps.db.getJob(jobId);
          if (latest) deps.hub.emit(jobId, 'job', latest);
          sendJson(res, 202, { ok: true, position: queued.position, job: latest });
          return;
        }

        if (method === 'POST' && sub === 'cancel') {
          const cancelled = deps.queue.cancel(jobId);
          if (cancelled) {
            const updated = deps.db.updateJob(jobId, { status: 'cancelled', errorMessage: '任务已取消' });
            if (updated) deps.hub.emit(jobId, 'job', updated);
          }
          sendJson(res, 200, { ok: true, cancelled });
          return;
        }

        if (method === 'POST' && sub === 'studio') {
          const resolved = deps.configStore.getResolved();
          const projectDir = join(job.workDir, 'project');
          if (!existsSync(join(projectDir, 'video.json'))) {
            sendJson(res, 400, { error: '该任务尚未生成 video.json，请先完成渲染后再打开 Studio' });
            return;
          }
          const refClip = join(job.workDir, 'inputs/ref-clip.mp4');
          const session = await deps.studioPool.open({
            jobId,
            cliPath: resolved.tools.cliPath,
            projectDir,
            referencePath: existsSync(refClip) ? refClip : undefined,
          });
          sendJson(res, 200, session);
          return;
        }

        if (method === 'GET' && sub.startsWith('files/')) {
          const relPath = sub
            .slice('files/'.length)
            .split('/')
            .map(safeDecode)
            .join('/');
          const absPath = resolveInside(job.workDir, relPath);
          if (!absPath) {
            sendJson(res, 403, { error: 'Invalid file path' });
            return;
          }
          const downloadName = url.searchParams.get('download') === '1' ? relPath.split('/').pop() : undefined;
          sendFileWithRange(req, res, absPath, downloadName);
          return;
        }
      }

      // --- Static frontend files (production build) ---
      if (method === 'GET' && deps.staticDir && existsSync(deps.staticDir)) {
        const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const candidate = resolveInside(deps.staticDir, cleanRel);
        if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
          sendFileWithRange(req, res, candidate);
          return;
        }
        const indexHtml = join(deps.staticDir, 'index.html');
        if (existsSync(indexHtml)) {
          sendFileWithRange(req, res, indexHtml);
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, status, { error: message });
    }
  };
}
