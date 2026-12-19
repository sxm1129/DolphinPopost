import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AnchorStrategy,
  JobModels,
  JobPlan,
  JobRecord,
  JobResult,
  JobStage,
  PlannedShot,
  ScriptBeat,
} from '../shared/types.ts';
import { ensureSpaceSafeCommand, type ConfigStore, type ResolvedWorkbenchConfig } from './config.ts';
import type { WorkbenchDb } from './db.ts';
import type { JobEventHub } from './event-hub.ts';
import { estimateProductionCost, rewriteScriptWithLlm } from './maas-client.ts';

export interface ChildRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  redact?: string;
  onStderrLine?: (line: string) => void;
}

export interface ChildRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ChildRunner = (cmd: string, args: readonly string[], opts?: ChildRunOptions) => Promise<ChildRunResult>;

const redact = (text: string, secret?: string): string =>
  secret && secret.length >= 4 ? text.split(secret).join('[REDACTED]') : text;

export const defaultChildRunner: ChildRunner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Task cancelled by user'));
      return;
    }

    const useGroup = process.platform !== 'win32';
    const proc = spawn(cmd, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      detached: useGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stderrPending = '';
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killTree = (sig: NodeJS.Signals) => {
      try {
        if (useGroup && proc.pid) {
          process.kill(-proc.pid, sig);
        } else {
          proc.kill(sig);
        }
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), 5_000);
      killTimer.unref();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const clearAbort = () => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      const safe = redact(chunk, opts.redact);
      stderr = (stderr + safe).slice(-8000);
      if (opts.onStderrLine) {
        stderrPending += safe;
        const lines = stderrPending.split(/\r?\n/);
        stderrPending = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) opts.onStderrLine(trimmed);
        }
      }
    });

    proc.on('error', (err) => {
      clearAbort();
      reject(new Error(redact(err.message, opts.redact)));
    });

    proc.on('close', (code) => {
      clearAbort();
      if (opts.onStderrLine && stderrPending.trim()) opts.onStderrLine(stderrPending.trim());
      if (opts.signal?.aborted) {
        reject(new Error('Task cancelled by user'));
        return;
      }
      resolve({ code: code ?? 1, stdout: redact(stdout, opts.redact), stderr });
    });
  });

export function parseTimelineMd(md: string): {
  beats: ScriptBeat[];
  shotCount: number;
  hasSplitScreen: boolean;
  splitStartSec?: number;
  splitEndSec?: number;
} {
  const beats: ScriptBeat[] = [];
  const beatRe = /^(\d+)\s+(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\s+(?:spoken only\s+)?"([^"]*)"/gm;
  let m: RegExpExecArray | null;
  while ((m = beatRe.exec(md)) !== null) {
    beats.push({
      index: Number(m[1]),
      startSec: Number(m[2]),
      endSec: Number(m[3]),
      originalText: m[4] ?? '',
      newText: m[4] ?? '',
    });
  }

  const shots: Array<{ num: number; start: number; end: number }> = [];
  const shotRe = /^#(\d+)\s+(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)/gm;
  while ((m = shotRe.exec(md)) !== null) {
    shots.push({ num: Number(m[1]), start: Number(m[2]), end: Number(m[3]) });
  }

  const hasSplitScreen = shots.length >= 2;
  const secondShot = shots[1];
  return {
    beats,
    shotCount: Math.max(shots.length, 1),
    hasSplitScreen,
    ...(hasSplitScreen && secondShot ? { splitStartSec: secondShot.start, splitEndSec: secondShot.end } : {}),
  };
}

export async function probeMediaDuration(
  filePath: string,
  runner: ChildRunner = defaultChildRunner,
  ffmpegBin = 'ffmpeg',
): Promise<number | null> {
  const res = await runner(ffmpegBin, ['-i', filePath]).catch(() => null);
  if (!res) return null;
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(res.stderr);
  if (!match) return null;
  const h = Number(match[1]);
  const min = Number(match[2]);
  const sec = Number(match[3]);
  return Number((h * 3600 + min * 60 + sec).toFixed(2));
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function resolveEffectiveModels(job: JobRecord, defaults: JobModels): JobModels {
  return {
    llm: job.models.llm || defaults.llm,
    image: job.models.image || defaults.image,
    video: job.models.video || defaults.video,
    videoResolution: job.models.videoResolution || defaults.videoResolution,
    tts: job.models.tts || defaults.tts,
  };
}

function buildToolEnv(
  resolved: ResolvedWorkbenchConfig,
  models: JobModels,
  refAudioPath?: string | null,
  refAudioText?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MAAS_BASE_URL: resolved.baseUrl,
    MAAS_API_KEY: resolved.apiKey,
    MAAS_IMAGE_MODEL: models.image,
    MAAS_VIDEO_MODEL: models.video,
    MAAS_VIDEO_RESOLUTION: models.videoResolution,
    MAAS_TTS_MODEL: models.tts,
    POPOST_LLM_URL: resolved.baseUrl ? `${resolved.baseUrl}/v1` : '',
    POPOST_LLM_MODEL: models.llm,
    POPOST_LLM_KEY: resolved.apiKey,
    POPOST_GEN_CMD: ensureSpaceSafeCommand([process.execPath, resolved.tools.genAdapterPath]),
    POPOST_GEN_FRAMES: 'true',
    POPOST_TTS_CMD: ensureSpaceSafeCommand([process.execPath, resolved.tools.ttsAdapterPath]),
  };
  if (resolved.tools.asrCmd) env.POPOST_ASR_CMD = resolved.tools.asrCmd;
  if (resolved.tools.ocrCmd) env.POPOST_OCR_CMD = resolved.tools.ocrCmd;
  if (refAudioPath) env.MAAS_TTS_REF_AUDIO = refAudioPath;
  if (refAudioText?.trim()) env.MAAS_TTS_REF_TEXT = refAudioText.trim();
  return env;
}

export class ReplicationPipeline {
  private readonly db: WorkbenchDb;
  private readonly configStore: ConfigStore;
  private readonly hub: JobEventHub;
  private readonly runner: ChildRunner;
  private readonly fetchImpl: typeof fetch;

  constructor(deps: {
    db: WorkbenchDb;
    configStore: ConfigStore;
    hub: JobEventHub;
    runner?: ChildRunner;
    fetchImpl?: typeof fetch;
  }) {
    this.db = deps.db;
    this.configStore = deps.configStore;
    this.hub = deps.hub;
    this.runner = deps.runner ?? defaultChildRunner;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  }

  private log(jobId: string, level: 'info' | 'progress' | 'warn' | 'error', stage: JobStage, message: string): void {
    if (!this.db.getJob(jobId)) return;
    const ev = this.db.appendEvent(jobId, level, stage, message);
    this.hub.emit(jobId, 'log', ev);
  }

  private setStage(jobId: string, status: JobRecord['status'], stage: JobStage): JobRecord | null {
    const updated = this.db.updateJob(jobId, { status, stage, errorMessage: null });
    if (updated) this.hub.emit(jobId, 'job', updated);
    return updated;
  }

  private recordFailure(jobId: string, signal: AbortSignal, err: unknown): void {
    const latest = this.db.getJob(jobId);
    if (!latest) return;
    const msg = err instanceof Error ? err.message : String(err);
    const cancelled = signal.aborted || msg.includes('cancelled');
    const updated = this.db.updateJob(jobId, {
      status: cancelled ? 'cancelled' : 'failed',
      errorMessage: cancelled ? '任务已取消' : msg,
    });
    this.log(jobId, cancelled ? 'warn' : 'error', latest.stage, cancelled ? '任务已取消' : msg);
    if (updated) this.hub.emit(jobId, 'job', updated);
  }

  async runVoiceClonePreview(input: {
    jobId: string;
    refAudioPath: string;
    refAudioText?: string;
    previewText: string;
    ttsModel?: string;
  }): Promise<{ url: string; relPath: string; sizeBytes: number }> {
    const job = this.db.getJob(input.jobId);
    if (!job) throw new Error('Job not found');
    const resolved = this.configStore.getResolved();
    if (!resolved.baseUrl || !resolved.apiKey) {
      throw new Error('请先在设置中配置 MaaS Base URL 与 API Key');
    }

    const ttsModel = input.ttsModel?.trim() || job.models.tts || resolved.defaults.tts;
    if (!ttsModel) throw new Error('请先选择声音克隆模型');

    const outRel = 'inputs/cloned-preview.wav';
    const outAbs = join(job.workDir, outRel);
    const txtAbs = join(job.workDir, 'inputs/cloned-preview.txt');
    mkdirSync(join(job.workDir, 'inputs'), { recursive: true });
    writeFileSync(txtAbs, input.previewText.trim() || '你好，这是一段声音克隆试听样本。', 'utf8');

    const env = buildToolEnv(
      resolved,
      { ...job.models, tts: ttsModel },
      input.refAudioPath,
      input.refAudioText,
    );

    const res = await this.runner(process.execPath, [resolved.tools.ttsAdapterPath, txtAbs, outAbs], {
      cwd: job.workDir,
      env,
      redact: resolved.apiKey,
    });
    if (res.code !== 0 || !existsSync(outAbs)) {
      throw new Error(res.stderr.trim() || `声音克隆试听失败 (exit ${res.code})`);
    }

    const sizeBytes = statSync(outAbs).size;
    const asset = this.db.upsertAsset({
      id: randomUUID(),
      jobId: job.id,
      role: 'cloned_preview',
      filename: 'cloned-preview.wav',
      relPath: outRel,
      mime: 'audio/wav',
      sizeBytes,
    });

    const latest = this.db.getJob(job.id);
    if (latest) {
      const updated = this.db.updateJob(job.id, {
        result: { ...(latest.result ?? {}), clonedWavUrl: asset.url },
      });
      if (updated) this.hub.emit(job.id, 'job', updated);
    }
    return { url: asset.url, relPath: outRel, sizeBytes };
  }

  async generateAnchorImage(
    jobId: string,
    opts: { prompt?: string; strategy?: AnchorStrategy; imageModel?: string; signal?: AbortSignal } = {},
  ): Promise<{ anchorUrl: string; prompt: string }> {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error('Job not found');
    const resolved = this.configStore.getResolved();
    const personAsset = this.db.getAssetByRole(jobId, 'person_image');
    if (!personAsset) throw new Error('请先上传人物参考图');

    const strategy = opts.strategy ?? job.anchorStrategy;
    const imageModel = opts.imageModel?.trim() || job.models.image || resolved.defaults.image;
    const prompt = opts.prompt?.trim() || job.plan?.anchorPrompt || '';

    const anchorRel = 'project/assets/host-anchor.png';
    const anchorAbs = join(job.workDir, anchorRel);
    mkdirSync(join(job.workDir, 'project/assets'), { recursive: true });

    if (strategy === 'raw_original') {
      copyFileSync(join(job.workDir, personAsset.relPath), anchorAbs);
    } else {
      if (!resolved.baseUrl || !resolved.apiKey || !imageModel) {
        throw new Error('生成定妆照需要配置 MaaS 地址、API Key 和生图模型');
      }
      const reqPath = join(job.workDir, 'inputs/anchor-req.json');
      writeFileSync(
        reqPath,
        JSON.stringify({
          prompt: prompt || '保持参考图人物五官与服装一致，室内温暖书房书架背景，竖屏 9:16 写实口播风格，无文字。',
          aspect: '9:16',
          images: [join(job.workDir, personAsset.relPath)],
        }),
        'utf8',
      );
      const env = buildToolEnv(resolved, { ...job.models, image: imageModel });
      this.log(jobId, 'info', 'anchor', `正在调用 ${imageModel} 生成人物定妆照...`);
      const res = await this.runner(process.execPath, [resolved.tools.genAdapterPath, 'image', reqPath, anchorAbs], {
        cwd: job.workDir,
        env,
        signal: opts.signal,
        redact: resolved.apiKey,
      });
      if (res.code !== 0 || !existsSync(anchorAbs)) {
        throw new Error(`定妆照生成失败: ${res.stderr.trim() || res.stdout.trim()}`);
      }
    }

    const asset = this.db.upsertAsset({
      id: randomUUID(),
      jobId,
      role: 'anchor_image',
      filename: 'host-anchor.png',
      relPath: anchorRel,
      mime: 'image/png',
      sizeBytes: statSync(anchorAbs).size,
    });

    const latest = this.db.getJob(jobId);
    const nextPlan: JobPlan | null = latest?.plan ? { ...latest.plan, anchorPrompt: prompt || latest.plan.anchorPrompt } : null;
    const anchorUrl = `${asset.url}?v=${Date.now()}`;
    if (latest) {
      const updated = this.db.updateJob(jobId, {
        anchorStrategy: strategy,
        models: { ...latest.models, image: imageModel },
        plan: nextPlan,
        result: { ...(latest.result ?? {}), anchorImageUrl: anchorUrl },
      });
      if (updated) this.hub.emit(jobId, 'job', updated);
    }
    this.log(jobId, 'info', 'anchor', '人物定妆照已更新。');
    return { anchorUrl, prompt: prompt || latest?.plan?.anchorPrompt || '' };
  }

  async runAnalyzeStage(jobId: string, signal: AbortSignal): Promise<void> {
    const job = this.db.getJob(jobId);
    if (!job) return;
    const resolved = this.configStore.getResolved();
    const ffmpegBin = resolved.tools.ffmpegBin;

    try {
      const refVideo = this.db.getAssetByRole(jobId, 'ref_video');
      if (!refVideo) throw new Error('请先上传参考视频');

      const effectiveModels = resolveEffectiveModels(job, resolved.defaults);
      const env = buildToolEnv(resolved, effectiveModels);

      // 1. Trim selected interval
      this.setStage(jobId, 'analyzing', 'trim');
      const refVideoAbs = join(job.workDir, refVideo.relPath);
      const clipRel = 'inputs/ref-clip.mp4';
      const clipAbs = join(job.workDir, clipRel);
      const startSec = Math.max(0, job.trimStartSec);
      const spanSec = Math.max(3, job.trimEndSec - startSec);
      const trimKey = sha256Json({ refVideo: refVideo.relPath, size: refVideo.sizeBytes, startSec, spanSec });
      const trimKeyFile = join(job.workDir, 'inputs/ref-clip.key');

      const reuseTrim = existsSync(clipAbs) && existsSync(trimKeyFile) && readFileSync(trimKeyFile, 'utf8').trim() === trimKey;
      if (!reuseTrim) {
        this.log(jobId, 'info', 'trim', `正在裁切参考片段 ${startSec.toFixed(1)}s - ${(startSec + spanSec).toFixed(1)}s...`);
        const trimRes = await this.runner(
          ffmpegBin,
          ['-y', '-loglevel', 'error', '-ss', String(startSec), '-t', String(spanSec), '-i', refVideoAbs, '-c:v', 'libx264', '-crf', '18', '-c:a', 'aac', clipAbs],
          { cwd: job.workDir, signal },
        );
        if (trimRes.code !== 0 || !existsSync(clipAbs)) {
          throw new Error(`参考视频裁切失败: ${trimRes.stderr}`);
        }
        writeFileSync(trimKeyFile, trimKey, 'utf8');
      } else {
        this.log(jobId, 'info', 'trim', '复用已裁切的参考片段。');
      }

      const clipAsset = this.db.upsertAsset({
        id: randomUUID(),
        jobId,
        role: 'generated_clip',
        filename: 'ref-clip.mp4',
        relPath: clipRel,
        mime: 'video/mp4',
        sizeBytes: statSync(clipAbs).size,
      });

      // 2. Popost describe (reuse existing ref/ when clip unchanged; refresh template if voiceMode changed)
      this.setStage(jobId, 'analyzing', 'describe');
      const timelinePath = join(job.workDir, 'ref/timeline.md');
      const templateFile = join(job.workDir, 'template/template.json');
      const speechKind = job.voiceMode === 'clone_narration' ? 'narration' : 'on-camera';
      const speechKindMarker = join(job.workDir, 'template/.speech-kind');

      const needDescribe = !reuseTrim || !existsSync(timelinePath);
      if (needDescribe) {
        this.log(jobId, 'info', 'describe', '正在执行本地拆解（镜头测量 + RapidOCR 字幕 + faster-whisper 词级转写）...');
        const descRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'describe', clipAbs, '--out', 'ref', '--project', 'project'],
          {
            cwd: job.workDir,
            env,
            signal,
            redact: resolved.apiKey,
            onStderrLine: (line) => this.log(jobId, 'progress', 'describe', line),
          },
        );
        if (descRes.code !== 0) {
          throw new Error(`视频拆解失败: ${descRes.stderr || descRes.stdout.slice(-300)}`);
        }
      } else {
        this.log(jobId, 'info', 'describe', '复用已完成的视频拆解产物。');
      }

      const cachedKey = existsSync(speechKindMarker) ? readFileSync(speechKindMarker, 'utf8').trim() : '';
      const expectedTemplateKey = `${trimKey}:${speechKind}`;
      if (needDescribe || !existsSync(templateFile) || cachedKey !== expectedTemplateKey) {
        const kindRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'speech-kind', 'confirm', 'ref', '--all', speechKind],
          { cwd: job.workDir, env, signal, redact: resolved.apiKey },
        );
        if (kindRes.code !== 0) {
          throw new Error(`确认语音类型失败: ${kindRes.stderr || kindRes.stdout.slice(-300)}`);
        }

        const tplRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'template', 'save', 'ref', '--out', 'template', '--name', 'remake'],
          { cwd: job.workDir, env, signal, redact: resolved.apiKey },
        );
        if (tplRes.code !== 0) {
          throw new Error(`模板保存失败: ${tplRes.stderr || tplRes.stdout.slice(-300)}`);
        }
        mkdirSync(join(job.workDir, 'template'), { recursive: true });
        writeFileSync(speechKindMarker, expectedTemplateKey, 'utf8');
      } else {
        this.log(jobId, 'info', 'describe', '复用已匹配的模板产物。');
      }

      // 3. Parse timeline.md & call MaaS LLM for beat-aligned script rewrite
      this.setStage(jobId, 'analyzing', 'plan');
      const timelineMd = readFileSync(timelinePath, 'utf8');
      const parsed = parseTimelineMd(timelineMd);
      const personAsset = this.db.getAssetByRole(jobId, 'person_image');

      this.log(jobId, 'info', 'plan', `拆解完成（${parsed.shotCount} 镜头 / ${parsed.beats.length} 条字幕），正在生成新主题卡点脚本...`);
      const rewritten = await rewriteScriptWithLlm(
        resolved.baseUrl,
        resolved.apiKey,
        effectiveModels.llm,
        {
          topic: job.topic,
          beats: parsed.beats,
          hasSplitScreen: parsed.hasSplitScreen,
          anchorStrategy: job.anchorStrategy,
          hasPersonImage: Boolean(personAsset),
        },
        this.fetchImpl,
      );

      const durationSec = Math.max(4, Math.ceil(spanSec));
      const shots: PlannedShot[] = [
        {
          id: 'host-talk',
          kind: 'host_talk',
          seconds: durationSec,
          aspect: '9:16',
          prompt: `室内温暖书房灯光下，人物保持与首帧一致的外貌与服装，面对镜头自然亲切地做手势口播，声音清晰自然，无字幕无水印。`,
        },
      ];
      if (parsed.hasSplitScreen) {
        shots.push({
          id: 'broll',
          kind: 'broll',
          seconds: Math.max(4, Math.min(8, Math.ceil((parsed.splitEndSec ?? 5) - (parsed.splitStartSec ?? 1.5)) + 1)),
          aspect: '16:9',
          prompt: rewritten.brollPrompt,
          splitStartSec: parsed.splitStartSec,
          splitEndSec: parsed.splitEndSec,
        });
      }

      const plan: JobPlan = {
        referenceDurationSec: Number(spanSec.toFixed(2)),
        shotCount: parsed.shotCount,
        hasSplitScreen: parsed.hasSplitScreen,
        splitStartSec: parsed.splitStartSec,
        splitEndSec: parsed.splitEndSec,
        anchorPrompt: rewritten.anchorPrompt,
        beats: rewritten.beats,
        shots,
      };

      const totalChars = rewritten.beats.reduce((sum, b) => sum + b.newText.length, 0);
      const estimate = await estimateProductionCost(
        resolved.baseUrl,
        resolved.apiKey,
        effectiveModels,
        shots,
        job.voiceMode,
        totalChars,
        this.fetchImpl,
      );

      const preAnchor = this.db.getJob(jobId);
      if (!preAnchor) return;
      this.db.updateJob(jobId, {
        models: effectiveModels,
        plan,
        estimate,
        result: { ...(preAnchor.result ?? {}), refClipMp4Url: clipAsset.url },
      });

      // 4. Generate anchor portrait if person image was uploaded (reuse existing if already generated)
      if (personAsset) {
        this.setStage(jobId, 'analyzing', 'anchor');
        const existingAnchor = join(job.workDir, 'project/assets/host-anchor.png');
        if (!existsSync(existingAnchor)) {
          await this.generateAnchorImage(jobId, {
            prompt: rewritten.anchorPrompt,
            strategy: job.anchorStrategy,
            imageModel: effectiveModels.image,
            signal,
          });
        } else {
          this.log(jobId, 'info', 'anchor', '复用已生成的人物定妆照。');
        }
      }

      const latest = this.db.getJob(jobId);
      if (!latest) return;
      if (latest.autoRun) {
        this.log(jobId, 'info', 'anchor', '已开启全自动模式，直接进入生视频与渲染阶段...');
        await this.runProduceStage(jobId, signal);
        return;
      }

      this.setStage(jobId, 'awaiting_confirm', 'anchor');
      this.log(jobId, 'info', 'anchor', '拆解、脚本与定妆照已就绪，请核对后点击「确认并一键生成成片」。');
    } catch (err) {
      this.recordFailure(jobId, signal, err);
    }
  }

  async runProduceStage(jobId: string, signal: AbortSignal): Promise<void> {
    const job = this.db.getJob(jobId);
    if (!job) return;
    const resolved = this.configStore.getResolved();
    const ffmpegBin = resolved.tools.ffmpegBin;

    try {
      if (!job.plan) throw new Error('请先完成拆解与脚本规划');
      const effectiveModels = resolveEffectiveModels(job, resolved.defaults);
      if (!resolved.baseUrl || !resolved.apiKey || !effectiveModels.video) {
        throw new Error('请先配置 MaaS 地址、API Key 与视频生成模型');
      }
      if (job.voiceMode === 'clone_narration' && !effectiveModels.tts) {
        throw new Error('克隆旁白模式需要先配置声音克隆模型');
      }

      this.setStage(jobId, 'generating', 'video_gen');
      const refAudio = this.db.getAssetByRole(jobId, 'ref_audio');
      const refAudioAbs = refAudio ? join(job.workDir, refAudio.relPath) : null;
      const env = buildToolEnv(resolved, effectiveModels, refAudioAbs, job.refAudioText);

      const assetsDir = join(job.workDir, 'project/assets');
      mkdirSync(assetsDir, { recursive: true });
      const anchorAsset = this.db.getAssetByRole(jobId, 'anchor_image');
      const personAsset = this.db.getAssetByRole(jobId, 'person_image');
      const firstFramePath = anchorAsset
        ? join(job.workDir, anchorAsset.relPath)
        : personAsset
          ? join(job.workDir, personAsset.relPath)
          : undefined;

      const fullScript = job.plan.beats.map((b) => b.newText).join('，');
      const hostShot = job.plan.shots.find((s) => s.kind === 'host_talk');
      const brollShot = job.plan.shots.find((s) => s.kind === 'broll');

      const hostOut = join(assetsDir, 'host-talk.mp4');
      const brollOut = join(assetsDir, 'broll.mp4');

      const genTasks: Array<Promise<void>> = [];

      if (hostShot) {
        const promptText =
          job.voiceMode === 'native_host'
            ? `${hostShot.prompt} 全程用普通话自然流畅说出以下台词：「${fullScript}」口型与语音自然同步，无字幕，无水印。`
            : `${hostShot.prompt} 人物自然微笑互动展示，无口播台词，无字幕，无水印。`;

        // Note: gen.mjs enforces mutual exclusion between firstFrame and reference audios/images.
        const useVoiceRef = job.voiceMode === 'native_host' && Boolean(refAudioAbs);
        const hostReqPayload = {
          prompt: promptText,
          seconds: hostShot.seconds,
          aspect: hostShot.aspect,
          ...(useVoiceRef
            ? { ...(firstFramePath ? { images: [firstFramePath] } : {}), audios: [refAudioAbs] }
            : { ...(firstFramePath ? { firstFrame: firstFramePath } : {}) }),
          ...(job.voiceMode === 'clone_narration' ? { audio: false } : {}),
        };
        const hostFp = sha256Json({ model: effectiveModels.video, res: effectiveModels.videoResolution, hostReqPayload });
        const hostFpFile = `${hostOut}.workbench-req.sha256`;

        if (existsSync(hostOut) && existsSync(hostFpFile) && readFileSync(hostFpFile, 'utf8').trim() === hostFp) {
          this.log(jobId, 'info', 'video_gen', '复用参数一致的已生成主视频。');
        } else {
          const reqPath = join(job.workDir, 'inputs/req-host.json');
          writeFileSync(reqPath, JSON.stringify(hostReqPayload), 'utf8');
          this.log(jobId, 'info', 'video_gen', `提交主视频生成 (${effectiveModels.video} · ${effectiveModels.videoResolution} · ${hostShot.seconds}s)...`);
          genTasks.push(
            this.runner(process.execPath, [resolved.tools.genAdapterPath, 'video', reqPath, hostOut], {
              cwd: job.workDir,
              env,
              signal,
              redact: resolved.apiKey,
            }).then((r) => {
              if (r.code !== 0 || !existsSync(hostOut)) {
                throw new Error(`主视频生成失败: ${r.stderr || r.stdout.slice(-300)}`);
              }
              writeFileSync(hostFpFile, hostFp, 'utf8');
              this.log(jobId, 'info', 'video_gen', '主视频生成完成。');
            }),
          );
        }
      }

      if (brollShot) {
        const brollReqPayload = {
          prompt: brollShot.prompt,
          seconds: brollShot.seconds,
          aspect: brollShot.aspect,
          audio: false,
        };
        const brollFp = sha256Json({ model: effectiveModels.video, res: effectiveModels.videoResolution, brollReqPayload });
        const brollFpFile = `${brollOut}.workbench-req.sha256`;

        if (existsSync(brollOut) && existsSync(brollFpFile) && readFileSync(brollFpFile, 'utf8').trim() === brollFp) {
          this.log(jobId, 'info', 'video_gen', '复用参数一致的已生成 B-roll 视频。');
        } else {
          const reqPath = join(job.workDir, 'inputs/req-broll.json');
          writeFileSync(reqPath, JSON.stringify(brollReqPayload), 'utf8');
          this.log(jobId, 'info', 'video_gen', `提交 B-roll 视频生成 (${effectiveModels.video} · ${effectiveModels.videoResolution} · ${brollShot.seconds}s)...`);
          genTasks.push(
            this.runner(process.execPath, [resolved.tools.genAdapterPath, 'video', reqPath, brollOut], {
              cwd: job.workDir,
              env,
              signal,
              redact: resolved.apiKey,
            }).then((r) => {
              if (r.code !== 0 || !existsSync(brollOut)) {
                throw new Error(`B-roll 视频生成失败: ${r.stderr || r.stdout.slice(-300)}`);
              }
              writeFileSync(brollFpFile, brollFp, 'utf8');
              this.log(jobId, 'info', 'video_gen', 'B-roll 视频生成完成。');
            }),
          );
        }
      }

      await Promise.all(genTasks);

      // Composite split-screen if broll exists
      this.setStage(jobId, 'rendering', 'speech_check');
      let activeClipRel = 'assets/host-talk.mp4';
      let activeClipAbs = hostOut;
      if (brollShot && existsSync(brollOut)) {
        const splitStart = brollShot.splitStartSec ?? job.plan.splitStartSec ?? 1.5;
        const splitEnd = brollShot.splitEndSec ?? job.plan.splitEndSec ?? 5.2;
        activeClipRel = 'assets/host-talk-composite.mp4';
        activeClipAbs = join(assetsDir, 'host-talk-composite.mp4');
        this.log(jobId, 'info', 'speech_check', `正在合成上下分屏画面 (${splitStart.toFixed(2)}s - ${splitEnd.toFixed(2)}s)...`);
        const compRes = await this.runner(
          ffmpegBin,
          [
            '-y', '-loglevel', 'error',
            '-i', hostOut,
            '-stream_loop', '-1', '-i', brollOut,
            '-filter_complex',
            `[0:v]scale=576:1024:force_original_aspect_ratio=increase,crop=576:1024[full];` +
              `[0:v]scale=576:1004:force_original_aspect_ratio=increase,crop=576:556:0:100[top];` +
              `[1:v]scale=576:468:force_original_aspect_ratio=increase,crop=576:468[bot];` +
              `[top][bot]vstack=inputs=2[split];` +
              `[full][split]overlay=0:0:enable='between(t,${splitStart},${splitEnd})':shortest=1[v]`,
            '-map', '[v]', '-map', '0:a?', '-r', '24', '-c:v', 'libx264', '-crf', '18', '-c:a', 'copy',
            activeClipAbs,
          ],
          { cwd: job.workDir, signal },
        );
        if (compRes.code !== 0 || !existsSync(activeClipAbs)) {
          throw new Error(`分屏合成失败: ${compRes.stderr}`);
        }
      }

      let speechShare: number | undefined;
      if (job.voiceMode === 'native_host') {
        const wavAbs = `${activeClipAbs}.speech.wav`;
        await this.runner(
          ffmpegBin,
          ['-y', '-loglevel', 'error', '-i', activeClipAbs, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', wavAbs],
          { cwd: job.workDir, signal },
        );
        const dur = (await probeMediaDuration(activeClipAbs, this.runner, ffmpegBin)) ?? (hostShot?.seconds ?? 10);
        const lines = job.plan.beats.map((b) => ({
          speaker: 'host',
          text: b.newText,
          beat: b.index,
          at: b.startSec,
          to: b.endSec,
        }));
        const receipt = {
          version: 1,
          mode: 'native',
          speaker: 'host',
          language: 'zh-CN',
          text: lines.map((l) => l.text).join(' '),
          lines,
          videoSha256: sha256File(activeClipAbs),
          audioSha256: existsSync(wavAbs) ? sha256File(wavAbs) : undefined,
          audio: `${activeClipRel.split('/').pop()}.speech.wav`,
          sourceFrames: Math.round(dur * 24),
          sourceFps: 24,
        };
        writeFileSync(`${activeClipAbs}.speech.json`, JSON.stringify(receipt, null, 2), 'utf8');

        this.log(jobId, 'info', 'speech_check', '正在执行口播词级对齐质检 (popost video speech-check)...');
        const checkRes = await this.runner(
          process.execPath,
          [resolved.tools.cliPath, 'video', 'speech-check', 'project'],
          { cwd: job.workDir, env, signal, redact: resolved.apiKey },
        );
        try {
          const parsedCheck = JSON.parse(checkRes.stdout.trim()) as { clips?: Array<{ share?: number }> };
          speechShare = parsedCheck.clips?.[0]?.share;
        } catch {
          // best-effort parse
        }
      }

      // Template fill
      this.setStage(jobId, 'rendering', 'fill');
      const fillShots = Array.from({ length: job.plan.shotCount }, (_, idx) => ({
        footage: activeClipRel,
        in: idx === 0 ? 0 : 'continue',
        speed: 1,
      }));
      const fillJson = {
        shots: fillShots,
        captions: job.plan.beats.map((b) => b.newText),
        ...(job.voiceMode === 'clone_narration' ? { voice: 'default' } : {}),
      };
      const fillPath = join(job.workDir, 'fill.json');
      writeFileSync(fillPath, JSON.stringify(fillJson, null, 2), 'utf8');

      const fillArgs = [resolved.tools.cliPath, 'video', 'template', 'fill', 'template', '--fill', fillPath, '--out', 'project'];
      if (job.voiceMode === 'clone_narration') {
        fillArgs.push('--speak', '--voice-asked', 'user selected voice-clone narration in workbench');
      }
      this.log(jobId, 'info', 'fill', '正在生成时间轴工程与字幕对齐 (popost video template fill)...');
      const fillRes = await this.runner(process.execPath, fillArgs, {
        cwd: job.workDir,
        env,
        signal,
        redact: resolved.apiKey,
      });
      if (fillRes.code !== 0) {
        throw new Error(`时间轴填充失败: ${fillRes.stderr || fillRes.stdout.slice(-400)}`);
      }

      // If clone_narration generated a narration wav under project/assets, register it for download
      let producedNarrationUrl: string | undefined;
      if (job.voiceMode === 'clone_narration') {
        const wavName = existsSync(assetsDir)
          ? readdirSync(assetsDir).find((f) => f.endsWith('.wav') && !f.endsWith('.speech.wav'))
          : undefined;
        if (wavName) {
          const narRel = `project/assets/${wavName}`;
          const narAsset = this.db.upsertAsset({
            id: randomUUID(),
            jobId,
            role: 'cloned_preview',
            filename: wavName,
            relPath: narRel,
            mime: 'audio/wav',
            sizeBytes: statSync(join(job.workDir, narRel)).size,
          });
          producedNarrationUrl = `${narAsset.url}?v=${Date.now()}`;
        }
      }

      // Render final MP4
      this.setStage(jobId, 'rendering', 'render');
      mkdirSync(join(job.workDir, 'project/out'), { recursive: true });
      const finalRel = 'project/out/final.mp4';
      const finalAbs = join(job.workDir, finalRel);
      this.log(jobId, 'info', 'render', '正在渲染最终成片 MP4 (popost video render)...');
      const renderRes = await this.runner(
        process.execPath,
        [resolved.tools.cliPath, 'video', 'render', 'project', '--out', finalRel],
        {
          cwd: job.workDir,
          env,
          signal,
          redact: resolved.apiKey,
          onStderrLine: (line) => this.log(jobId, 'progress', 'render', line),
        },
      );
      if (renderRes.code !== 0 || !existsSync(finalAbs)) {
        throw new Error(`成片渲染失败: ${renderRes.stderr || renderRes.stdout.slice(-400)}`);
      }

      // Extract visual review sheet
      const reviewDir = join(job.workDir, 'review/unseen');
      rmSync(reviewDir, { recursive: true, force: true });
      await this.runner(
        process.execPath,
        [resolved.tools.cliPath, 'video', 'look', finalRel, '--unseen', '--out', 'review/unseen'],
        { cwd: job.workDir, env, signal, redact: resolved.apiKey },
      );

      const finalAsset = this.db.upsertAsset({
        id: randomUUID(),
        jobId,
        role: 'final_mp4',
        filename: 'final.mp4',
        relPath: finalRel,
        mime: 'video/mp4',
        sizeBytes: statSync(finalAbs).size,
      });

      const finalDur = await probeMediaDuration(finalAbs, this.runner, ffmpegBin);
      const sheetRel = 'review/unseen/shot-01.jpg';
      const reviewSheetUrl = existsSync(join(job.workDir, sheetRel))
        ? `/api/jobs/${encodeURIComponent(jobId)}/files/${sheetRel}`
        : undefined;

      const latest = this.db.getJob(jobId);
      if (!latest) return;
      const result: JobResult = {
        ...(latest.result ?? {}),
        outputMp4Url: `${finalAsset.url}?v=${Date.now()}`,
        ...(producedNarrationUrl ? { clonedWavUrl: producedNarrationUrl } : {}),
        ...(reviewSheetUrl ? { reviewSheetUrl: `${reviewSheetUrl}?v=${Date.now()}` } : {}),
        ...(speechShare !== undefined ? { speechShare } : {}),
        ...(finalDur !== null ? { durationSec: finalDur } : {}),
      };

      const completed = this.db.updateJob(jobId, { status: 'completed', stage: 'done', result, errorMessage: null });
      if (completed) this.hub.emit(jobId, 'job', completed);
      this.log(jobId, 'info', 'done', '复刻成片渲染完成！可并排对比预览或跳转 Popost Video Studio 精修。');
    } catch (err) {
      this.recordFailure(jobId, signal, err);
    }
  }
}
