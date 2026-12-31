import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobPlan } from '../../shared/types.ts';
import { WorkbenchDb } from '../db.ts';
import * as router from '../router.ts';
import * as routerCsrf from '../router-csrf.ts';
import * as routerFiles from '../router-files.ts';
import * as routerHttp from '../router-http.ts';
import * as routerPlanValidate from '../router-plan-validate.ts';
import * as routerStudioState from '../router-studio-state.ts';

const dirs: string[] = [];
const dbs: WorkbenchDb[] = [];

function makeTempDir(prefix = 'wb-router-split-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFakeReq(body: string | Buffer, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from(body.length ? [Buffer.isBuffer(body) ? body : Buffer.from(body)] : []) as IncomingMessage;
  stream.headers = headers;
  stream.on('end', () => {
    stream.complete = true;
  });
  return stream;
}

async function withFileServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

afterEach(() => {
  while (dbs.length) {
    dbs.pop()?.close();
  }
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('router helper split parity & real-path seams', () => {
  it('re-exports identical helper references from router.ts', () => {
    expect(router.checkLoopbackCsrf).toBe(routerCsrf.checkLoopbackCsrf);
    expect(router.invalidateJobArtifacts).toBe(routerStudioState.invalidateJobArtifacts);
  });

  it('enforces loopback host, origin, referer, and sec-fetch-site rules in router-csrf', () => {
    expect(routerCsrf.normalizeLoopbackHostHeader('127.0.0.1:4320')).toBe('127.0.0.1:4320');
    expect(routerCsrf.normalizeLoopbackHostHeader('::1')).toBe('[::1]');
    expect(routerCsrf.normalizeLoopbackHostHeader('[::1]:5178')).toBe('[::1]:5178');
    expect(routerCsrf.normalizeLoopbackHostHeader('127.0.0.1:99999')).toBeNull();
    expect(routerCsrf.normalizeLoopbackHostHeader('evil.example:4320')).toBeNull();

    expect(routerCsrf.checkHeaderOriginMatchesHost('Origin', 'http://127.0.0.1:4320', '127.0.0.1:4320').ok).toBe(true);
    expect(routerCsrf.checkHeaderOriginMatchesHost('Origin', 'https://127.0.0.1:4320', '127.0.0.1:4320').ok).toBe(false);
    expect(routerCsrf.checkHeaderOriginMatchesHost('Referer', 'http://localhost:4320/x', '127.0.0.1:4320').ok).toBe(false);

    expect(routerCsrf.checkLoopbackCsrf('GET', {}).ok).toBe(false);
    expect(routerCsrf.checkLoopbackCsrf('GET', { host: '127.0.0.1:4320', 'sec-fetch-site': 'cross-site' }, '/api/jobs').ok).toBe(false);
    expect(routerCsrf.checkLoopbackCsrf('GET', { host: '127.0.0.1:4320', 'sec-fetch-site': 'cross-site' }, '/').ok).toBe(true);
    expect(routerCsrf.checkLoopbackCsrf('POST', { host: '[::1]:4320', origin: 'http://[::1]:4320' }).ok).toBe(true);
    expect(routerCsrf.checkLoopbackCsrf('POST', { host: '127.0.0.1:4320' }).ok).toBe(true);
  });

  it('parses JSON, validates headers/limits, and streams uploads safely in router-http', async () => {
    expect(routerHttp.parseOptionalLanguage(undefined)).toBeUndefined();
    expect(routerHttp.parseOptionalLanguage('  ')).toBe('');
    expect(routerHttp.parseOptionalLanguage('OTHER')).toBe('other');
    expect(routerHttp.parseOptionalLanguage('zh-CN')).toBe('zh-CN');
    expect(() => routerHttp.parseOptionalLanguage('invalid_lang!')).toThrow(routerHttp.HttpError);

    expect(routerHttp.parsePaginationParam('25.9', 10, 1, 50)).toBe(25);
    expect(routerHttp.parsePaginationParam('999', 10, 1, 50)).toBe(50);
    expect(routerHttp.parsePaginationParam('abc', 10, 1, 50)).toBe(10);
    expect(routerHttp.formatMaxBytes(2 * 1024 * 1024)).toBe('2 MB');
    expect(routerHttp.formatMaxBytes(4096)).toBe('4 KB');
    expect(routerHttp.formatMaxBytes(123)).toBe('123 bytes');
    expect(routerHttp.safeDecode('a%20b')).toBe('a b');
    expect(() => routerHttp.safeDecode('%E0%A4%A')).toThrow(routerHttp.HttpError);
    expect(routerHttp.isPlainObject({ ok: true })).toBe(true);
    expect(routerHttp.isPlainObject([])).toBe(false);

    const parsed = await routerHttp.readJsonBody<{ a: number }>(
      makeFakeReq('{"a":1}', { 'content-type': 'application/json; charset=utf-8', 'content-length': '7' }),
    );
    expect(parsed).toEqual({ a: 1 });

    await expect(
      routerHttp.readJsonBody(makeFakeReq('x=1', { 'content-type': 'text/plain', 'content-length': '3' })),
    ).rejects.toMatchObject({ status: 415 });
    await expect(
      routerHttp.readJsonBody(makeFakeReq('{"a":"123456"}', { 'content-type': 'application/json' }), 8),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      routerHttp.readJsonBody(makeFakeReq('[1,2]', { 'content-type': 'application/json', 'content-length': '5' })),
    ).rejects.toMatchObject({ status: 400 });

    const ac = new AbortController();
    ac.abort();
    await expect(
      routerHttp.readJsonBody(makeFakeReq('{}', { 'content-type': 'application/json' }), 1024, ac.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const dir = makeTempDir();
    const target = join(dir, 'inputs', 'clip.mp4');
    const uploaded = await routerHttp.streamUploadToTempFile(makeFakeReq('hello-video'), target, 1024);
    expect(uploaded.sizeBytes).toBe(11);
    expect(readFileSync(uploaded.tmpPath, 'utf8')).toBe('hello-video');
    await expect(routerHttp.streamUploadToTempFile(makeFakeReq(''), target, 1024)).rejects.toMatchObject({ status: 400 });
    await expect(routerHttp.streamUploadToTempFile(makeFakeReq('0123456789'), target, 4)).rejects.toMatchObject({ status: 413 });
    expect(await routerHttp.waitWithTimeout(Promise.resolve('ok'), 50)).toBe(true);
  });

  it('guards paths, upload extensions, atomic writes, and HTTP range/sandbox responses in router-files', async () => {
    const root = makeTempDir();
    const outside = makeTempDir('wb-outside-');
    mkdirSync(join(root, 'project'), { recursive: true });
    const dataFile = join(root, 'project', 'sample.txt');
    writeFileSync(dataFile, '0123456789', 'utf8');
    const svgFile = join(root, 'project', 'evil.svg');
    writeFileSync(svgFile, '<svg></svg>', 'utf8');
    writeFileSync(
      join(root, 'project', 'video.json'),
      JSON.stringify({ materials: [{ file: './assets/voice.wav' }] }),
      'utf8',
    );

    expect(routerFiles.isUploadRole('ref_video')).toBe(true);
    expect(routerFiles.isUploadRole('unknown')).toBe(false);
    expect(routerFiles.isRelInside('project/sample.txt')).toBe(true);
    expect(routerFiles.isRelInside('../escape.txt')).toBe(false);
    expect(routerFiles.resolveInside(root, 'project/sample.txt')).toBe(dataFile);
    expect(routerFiles.resolveInside(root, '../escape.txt')).toBeNull();
    expect(routerFiles.resolveUploadExtension('ref_video', `${'a'.repeat(130)}.MP4`).ext).toBe('.mp4');
    expect(() => routerFiles.resolveUploadExtension('person_image', '.svg')).toThrow(routerHttp.HttpError);
    expect(routerFiles.readReferencedProjectFiles(root).has('assets/voice.wav')).toBe(true);

    const atomicDest = join(root, 'atomic.txt');
    routerFiles.writeFileAtomicNoSymlink(atomicDest, 'v1');
    expect(routerFiles.isRegularNonSymlinkFile(atomicDest)).toBe(true);
    expect(readFileSync(atomicDest, 'utf8')).toBe('v1');
    if (process.platform !== 'win32') {
      const secret = join(outside, 'secret.txt');
      writeFileSync(secret, 'secret', 'utf8');
      const link = join(root, 'project', 'link.txt');
      symlinkSync(secret, link);
      expect(routerFiles.resolveInside(root, 'project/link.txt')).toBeNull();
      expect(() => routerFiles.writeFileAtomicNoSymlink(link, 'boom')).toThrow(/symlink/);
    }

    await withFileServer((req, res) => {
      if (req.url === '/svg') {
        routerFiles.sendFileWithRange(req, res, svgFile, { sandboxed: true });
      } else {
        routerFiles.sendFileWithRange(req, res, dataFile, { sandboxed: true });
      }
    }, async (baseUrl) => {
      const r206 = await fetch(`${baseUrl}/data`, { headers: { Range: 'bytes=2-5' } });
      expect(r206.status).toBe(206);
      expect(await r206.text()).toBe('2345');

      const rSuffix = await fetch(`${baseUrl}/data`, { headers: { Range: 'bytes=-3' } });
      expect(rSuffix.status).toBe(206);
      expect(await rSuffix.text()).toBe('789');

      const r416 = await fetch(`${baseUrl}/data`, { headers: { Range: 'bytes=99-120' } });
      expect(r416.status).toBe(416);

      const rSvg = await fetch(`${baseUrl}/svg`);
      expect(rSvg.status).toBe(200);
      expect(rSvg.headers.get('content-type')).toBe('application/octet-stream');
      expect(rSvg.headers.get('content-disposition')).toContain('attachment');
      expect(rSvg.headers.get('content-security-policy')).toContain('sandbox');
    });
  });

  it('tracks studio export freshness and invalidates artifacts safely in router-studio-state', () => {
    const root = makeTempDir();
    const db = new WorkbenchDb(join(root, 'workbench.sqlite'));
    dbs.push(db);
    const workDir = join(root, 'job-1');
    mkdirSync(join(workDir, 'project', 'out'), { recursive: true });
    mkdirSync(join(workDir, 'project', '.studio', 'exports'), { recursive: true });
    mkdirSync(join(workDir, 'inputs'), { recursive: true });

    const videoObj = { shots: [] };
    const videoJson = JSON.stringify(videoObj);
    writeFileSync(join(workDir, 'project', 'video.json'), videoJson, 'utf8');
    const sourceHash = createHash('sha256').update(JSON.stringify(videoObj)).digest('hex');
    const finalPath = join(workDir, 'project', 'out', 'final.mp4');
    writeFileSync(finalPath, 'old-final', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(finalPath, oldTime, oldTime);
    const exportedPath = join(workDir, 'project', '.studio', 'exports', 'v2.mp4');
    writeFileSync(exportedPath, 'new-export', 'utf8');
    writeFileSync(
      join(workDir, 'project', '.studio', 'last-export.json'),
      JSON.stringify({ file: '.studio/exports/v2.mp4', sourceHash }),
      'utf8',
    );

    const job = db.createJob({
      id: 'job-1',
      title: 'Test',
      topic: '',
      workDir,
      voiceMode: 'native_host',
      autoRun: false,
      trimStartSec: 0,
      trimEndSec: 10,
      anchorStrategy: 'faithful_bg',
      refAudioText: '',
      models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    });
    db.upsertAsset({
      id: 'asset-final-1',
      jobId: job.id,
      role: 'final_mp4',
      relPath: 'project/out/final.mp4',
      filename: 'final.mp4',
      mime: 'video/mp4',
      sizeBytes: 9,
    });
    db.updateJob(job.id, { status: 'completed', stage: 'done', result: { outputMp4Url: '/api/jobs/job-1/files/project/out/final.mp4' } });

    const newest = routerStudioState.findNewestStudioExport(join(workDir, 'project'));
    expect(newest?.relPath).toBe('project/.studio/exports/v2.mp4');
    expect(routerStudioState.studioExportIsStale(join(workDir, 'project'), newest!)).toBe(false);
    expect(routerStudioState.enrichJobWithStudioState(db.getJob(job.id)!, db).result?.studioExportAvailable).toBe(true);

    writeFileSync(join(workDir, 'project', 'video.json'), JSON.stringify({ shots: [{ id: 's1' }] }), 'utf8');
    expect(routerStudioState.studioExportIsStale(join(workDir, 'project'), newest!)).toBe(true);

    expect(routerStudioState.enrichJobWithStudioState(db.getJob(job.id)!, db).result?.studioExportAvailable).toBeUndefined();
    db.updateJob(job.id, { result: { ...db.getJob(job.id)!.result, studioExportAvailable: true } });
    const enriched = routerStudioState.enrichJobWithStudioState(db.getJob(job.id)!, db);
    expect(enriched.result?.studioExportAvailable).toBe(false);

    routerStudioState.invalidateJobArtifacts(db.getJob(job.id)!, 'ref_video', db);
    const resetJob = db.getJob(job.id)!;
    expect(resetJob.status).toBe('draft');
    expect(resetJob.stage).toBe('upload');
    expect(db.getAssetByRole(job.id, 'final_mp4')).toBeNull();
  });

  it('validates edit settings, source-edit plans, and full storyboard plans in router-plan-validate', () => {
    expect(routerPlanValidate.parseEditTarget('object', true)).toBe('object');
    expect(() => routerPlanValidate.parseEditTarget('object', false)).toThrow(routerHttp.HttpError);
    expect(() => routerPlanValidate.validateEditSettings('clone_narration', 10)).toThrow(routerHttp.HttpError);
    expect(() => routerPlanValidate.validateEditSettings('native_host', 20)).toThrow(routerHttp.HttpError);
    expect(() =>
      routerPlanValidate.validateEditSettings('native_host', 20, null, { allowHybridDuration: true }),
    ).not.toThrow();
    expect(routerPlanValidate.validateOptionalBoundedString('ok', 'field', 10)).toBe('ok');
    expect(() => routerPlanValidate.validateOptionalBoundedString('too-long', 'field', 3)).toThrow(routerHttp.HttpError);

    const savedSourceEdit: JobPlan = {
      planVersion: 'v1',
      editInputKey: 'a'.repeat(64),
      referenceDurationSec: 8,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: '',
      beats: [],
      shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'old' }],
    };
    const updatedSourceEdit = routerPlanValidate.validateSourceEditPlan(
      { ...savedSourceEdit, shots: [{ ...savedSourceEdit.shots[0]!, prompt: 'new prompt' }] },
      savedSourceEdit,
    );
    expect(updatedSourceEdit.shots[0]?.prompt).toBe('new prompt');
    expect(updatedSourceEdit.planVersion).not.toBe('v1');
    expect(() =>
      routerPlanValidate.validateSourceEditPlan(
        { ...savedSourceEdit, shots: [{ ...savedSourceEdit.shots[0]!, seconds: 9 }] },
        savedSourceEdit,
      ),
    ).toThrow(routerHttp.HttpError);
    expect(() =>
      routerPlanValidate.validateSourceEditPlan(
        { ...savedSourceEdit, shots: [{ ...savedSourceEdit.shots[0]!, prompt: 'changed' }] },
        { ...savedSourceEdit, layerStrategyResolved: 'layered_mux' },
      ),
    ).toThrow(routerHttp.HttpError);

    const validPlan: JobPlan = {
      referenceDurationSec: 6,
      shotCount: 1,
      hasSplitScreen: false,
      anchorPrompt: 'clean studio host',
      detectedLanguage: 'zh-CN',
      beats: [{ index: 0, startSec: 0, endSec: 3, originalText: '原句', newText: '新句' }],
      shots: [{ id: 's1', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'host speaking' }],
    };
    expect(routerPlanValidate.validateJobPlan(validPlan)).toMatchObject({ shotCount: 1, detectedLanguage: 'zh-CN' });
    expect(() =>
      routerPlanValidate.validateJobPlan({
        ...validPlan,
        beats: [
          { index: 1, startSec: 0, endSec: 1, originalText: 'a', newText: 'b' },
          { index: 1, startSec: 1, endSec: 2, originalText: 'c', newText: 'd' },
        ],
      }),
    ).toThrow(routerHttp.HttpError);
    expect(() =>
      routerPlanValidate.validateJobPlan({
        ...validPlan,
        shots: [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'x' }],
      }),
    ).toThrow(routerHttp.HttpError);
    expect(() =>
      routerPlanValidate.validateJobPlan({ ...validPlan, detectedLanguage: 'bad lang!' }),
    ).toThrow(routerHttp.HttpError);
  });
});
