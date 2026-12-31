import { createHash, randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isHybridWindowJob } from '../shared/hybrid-plan.ts';
import { isPersonLayerKind } from '../shared/recipe.ts';
import type { EditPreflight, EditPreflightLayerItem, JobRecord, JobPlan } from '../shared/types.ts';
import { assessDirectEdit } from '../shared/portrait-model.ts';
import type { ResolvedWorkbenchConfig as Config } from './config.ts';
import { stripApiSecrets } from './child-output.ts';
import {
  buildHybridExecutionPlan,
  buildHybridUnitPreviewShape,
  buildHybridUnitWireBody,
  resolveHybridTemplateFps,
  validateHybridPlanConstraints,
} from './hybrid-window-orchestrator.ts';
import {
  probeAudioFileMeta,
  readExistingDubTarget,
  resolveDubBindingState,
  type DubBindingState,
} from './dub-audio.ts';
import { listGroupedModels, normalizeMaasBaseUrl, readResponseTextLimited } from './maas-client.ts';
import {
  supportsAudioDrivenFieldGuards,
  supportsReferenceAudiosFromProfile,
  type LipSyncDecision,
} from './lip-sync-policy.ts';
import { aggregateLayerPreflights, buildLayerExecutionSpecs } from './multi-layer-orchestrator.ts';
import { defaultChildRunner, type ChildRunner } from './pipeline.ts';
import { prepareLayerReferenceImages } from './product-edit.ts';
import { effectiveSourceClipRel, sourceEditRequest, validateSourceEditInputBinding } from './source-edit.ts';
import { sha256File } from './file-hash.ts';

type RecordValue = Record<string, unknown>;
export type EditPayload = ReturnType<typeof sourceEditRequest> & {
  audios?: string[];
  audio?: boolean;
};
type Edit = EditPayload;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const SHA256_HEX = /^[0-9a-f]{64}$/;
const fieldMap = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value)
  ? value as RecordValue : {};
const money = (value: unknown) => typeof value === 'string' || typeof value === 'number'
  ? (/^\d{1,15}(\.\d{1,12})?$/.test(String(value)) ? String(value) : undefined) : undefined;

function fingerprintLocalMedia(file: string): string {
  const trimmed = file.trim();
  if (!trimmed) return '';
  if (!existsSync(trimmed)) return `missing:${trimmed}`;
  return `file:${extname(trimmed).toLowerCase()}:${sha256File(trimmed)}`;
}

export function editGeneratorReqHash(model: string, resolution: string, edit: Edit, config: Config): string {
  const env = process.env;
  const duration = Number.isFinite(edit.seconds) && edit.seconds > 0 ? Math.max(1, Math.round(edit.seconds)) : 5;
  const ratio = edit.aspect && edit.aspect !== 'adaptive' ? edit.aspect : null;
  const generateAudio = edit.audio !== false;
  return hash({
    baseUrl: normalizeMaasBaseUrl(config.baseUrl),
    model: model.trim(),
    prompt: edit.prompt,
    duration,
    resolution: resolution.trim() || '720P',
    generateAudio,
    ratio,
    refImagesField: (env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim(),
    refVideosField: (env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim(),
    refAudiosField: (env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim(),
    firstFrame: null,
    lastFrame: null,
    images: edit.images.length > 0 ? edit.images.map(fingerprintLocalMedia) : null,
    videos: edit.videos.length > 0 ? edit.videos.map(fingerprintLocalMedia) : null,
    audios: edit.audios && edit.audios.length > 0 ? edit.audios.map(fingerprintLocalMedia) : null,
  }).slice(0, 16);
}

export type SidecarState = 'missing' | 'matching' | 'mismatched' | 'corrupt';

export function inspectEditSidecar(sidecarPath: string, reqHash: string): SidecarState {
  const st = lstatSync(sidecarPath, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (!st.isFile()) return 'corrupt';
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  } catch {
    return 'corrupt';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'corrupt';
  const saved = parsed as RecordValue;
  if (saved.state === 'submitting' || saved.state === 'ready_to_download') return 'corrupt';
  const savedJobId = typeof saved.jobId === 'string' ? saved.jobId.trim() : '';
  const savedReqHash = typeof saved.reqHash === 'string' ? saved.reqHash : '';
  if (!savedJobId || !savedReqHash) return 'corrupt';
  if (saved.quoteHash !== undefined && (typeof saved.quoteHash !== 'string' || !SHA256_HEX.test(saved.quoteHash))) {
    return 'corrupt';
  }
  return savedReqHash === reqHash ? 'matching' : 'mismatched';
}

export function editFingerprint(job: JobRecord, plan: JobPlan, edit: Edit, config: Config) {
  const refAudioSha256 =
    edit.audios && edit.audios.length > 0 ? edit.audios.map(fingerprintLocalMedia) : null;
  const generateAudio = edit.audio !== false;
  return hash({
    baseUrl: config.baseUrl, model: job.models.video || config.defaults.video,
    res: job.models.videoResolution || config.defaults.videoResolution, voiceMode: job.voiceMode,
    prompt: edit.prompt, seconds: edit.seconds, aspect: edit.aspect, audio: generateAudio,
    editInputKey: plan.editInputKey, firstFrameSha256: null, refAudioSha256,
    images: edit.images.map(fingerprintLocalMedia),
    refClipSha256: sha256File(join(job.workDir, effectiveSourceClipRel(job))),
  }).slice(0,16);
}

export function editWireBody(model: string, resolution: string, edit: Edit) {
  // Mirror the generator upload limits before allocating or sending base64.
  const env = process.env;
  if ((env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim() !== 'reference_images' ||
      (env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim() !== 'reference_videos' ||
      (edit.audios?.length && (env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim() !== 'reference_audios')) {
    throw new Error('当前模型预检不支持自定义素材字段，请恢复标准图片、视频和音频字段。');
  }
  const limit = (raw:string | undefined, fallback:number) =>
    Number.isFinite(Number(raw)) && Number(raw)>0 ? Math.floor(Number(raw)) : fallback;
  const single = limit(env.POPOST_MEDIA_MAX_UPLOAD_BYTES,100*1024*1024);
  const total = limit(env.POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES,120*1024*1024);
  let bytes = 0;
  const prefix = (file: string) => {
    const type = new Map([
      ['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.png','image/png'],['.webp','image/webp'],
      ['.mp4','video/mp4'],
      ['.wav','audio/wav'],['.mp3','audio/mpeg'],['.m4a','audio/mp4'],['.ogg','audio/ogg'],['.flac','audio/flac'],['.aac','audio/aac'],
    ]).get(extname(file).toLowerCase());
    if (!type) throw new Error('不支持的参考素材格式。');
    return 'data:' + type + ';base64,';
  };
  const audios = edit.audios ?? [];
  for (const file of [...edit.images,...edit.videos,...audios]) {
    const size = statSync(file).size;
    if (size > single) throw new Error('单个素材超过上传限制，请压缩后重新预检。');
    bytes += prefix(file).length + 4*Math.ceil(size/3);
  }
  if (bytes > total) throw new Error('素材编码后总量超过上传限制，请压缩后重新预检。');
  const encode = (file:string) => prefix(file) + readFileSync(file, 'base64');
  const generateAudio = edit.audio !== false;
  return { model, prompt: edit.prompt, duration: edit.seconds, resolution, generate_audio: generateAudio,
    ...(edit.aspect && edit.aspect !== 'adaptive' ? { ratio: edit.aspect } : {}),
    reference_images: edit.images.map(encode), reference_videos: edit.videos.map(encode),
    ...(audios.length > 0 ? { reference_audios: audios.map(encode) } : {}) };
}

function buildPreviewShape(model: string, resolution: string, edit: Edit): ReturnType<typeof editWireBody> {
  const audios = edit.audios ?? [];
  return {
    model,
    prompt: edit.prompt,
    duration: edit.seconds,
    resolution,
    generate_audio: edit.audio !== false,
    ...(edit.aspect && edit.aspect !== 'adaptive' ? { ratio: edit.aspect } : {}),
    reference_images: edit.images.map(() => 'preview'),
    reference_videos: edit.videos.map(() => 'preview'),
    ...(audios.length > 0 ? { reference_audios: audios.map(() => 'preview') } : {}),
  };
}

export function checkEditProfile(
  profile: RecordValue,
  body: RecordValue,
  imageBytes: number | readonly number[],
  videoBytes?: number,
  options?: {
    requireReferenceVideos?: boolean;
    audioBytes?: number | readonly number[];
    audioSeconds?: number | readonly number[];
  },
) {
  const requireReferenceVideos = options?.requireReferenceVideos !== false;
  if (profile.model_name !== body.model || !Array.isArray(profile.scenarios) ||
      typeof profile.profile_revision !== 'string' || !profile.profile_revision) throw new Error('模型能力契约缺失或型号不一致。');
  const limits = fieldMap(profile.media_limits);
  const parameters = fieldMap(profile.parameters);
  const imageSizes = Array.isArray(imageBytes) ? imageBytes : [imageBytes];
  const maxImageByteActual = imageSizes.length > 0 ? Math.max(...imageSizes) : 0;
  const refImages = Array.isArray(body.reference_images) ? body.reference_images : [];
  const refVideos = Array.isArray(body.reference_videos) ? body.reference_videos : [];
  const imageCountActual = body.first_frame_image
    ? Math.max(1, imageSizes.length)
    : Math.max(requireReferenceVideos ? 1 : 0, refImages.length || imageSizes.length);
  const audioCountActual = Array.isArray(body.reference_audios) ? body.reference_audios.length : 0;
  const audioByteList = options?.audioBytes === undefined
    ? []
    : Array.isArray(options.audioBytes)
      ? options.audioBytes
      : [options.audioBytes];
  const audioSecList = options?.audioSeconds === undefined
    ? []
    : Array.isArray(options.audioSeconds)
      ? options.audioSeconds
      : [options.audioSeconds];
  const maxAudioByteActual = audioByteList.length > 0 ? Math.max(...audioByteList) : undefined;
  const maxAudioSecActual = audioSecList.length > 0 ? Math.max(...audioSecList) : undefined;
  const checks: Record<string, number> = {
    ...(imageCountActual > 0 ? { max_images: imageCountActual } : {}),
    ...(requireReferenceVideos || refVideos.length > 0 ? { max_videos: Math.max(1, refVideos.length) } : {}),
    ...(typeof body.duration === 'number' ? { max_video_seconds: body.duration } : {}),
    max_image_bytes: maxImageByteActual,
    ...(typeof videoBytes === 'number' ? { max_video_bytes: videoBytes } : {}),
    ...(audioCountActual > 0 ? { max_audios: audioCountActual } : {}),
    ...(audioCountActual > 0 && typeof maxAudioByteActual === 'number' && Number.isFinite(maxAudioByteActual)
      ? { max_audio_bytes: maxAudioByteActual }
      : {}),
    ...(audioCountActual > 0 && typeof maxAudioSecActual === 'number' && Number.isFinite(maxAudioSecActual)
      ? { max_audio_seconds: maxAudioSecActual }
      : {}),
  };
  if (audioCountActual > 0 && typeof limits.max_audio_seconds === 'number' && maxAudioSecActual === undefined) {
    throw new Error('无法探测目标配音时长，无法校验模型 max_audio_seconds 限制，请确认本地 FFmpeg 可用。');
  }
  for (const [name, actual] of Object.entries(checks)) {
    const max = limits[name];
    if (typeof max === 'number' && actual > max) throw new Error('参考素材超过模型限制 ' + name + '，上限 ' + max);
  }
  for (const [name,value] of Object.entries(body)) {
    const rule = fieldMap(parameters[name]);
    if (typeof value === 'number' && ((typeof rule.minimum === 'number' && value < rule.minimum) ||
        (typeof rule.maximum === 'number' && value > rule.maximum))) throw new Error('时长超过模型允许范围。');
    if (Array.isArray(rule.enum) && !rule.enum.some(candidate =>
      String(candidate).toLowerCase() === String(value).toLowerCase())) throw new Error('模型不接受参数 ' + name + '，请调整。');
  }
  if (!profile.scenarios.length) return '当前账号尚无已验证场景。预检仅校验已知限制与价格，服务商仍可能拒绝生成。';
  const compatible = profile.scenarios.some(raw => {
    const s = fieldMap(raw);
    const matchesRefVideo = !requireReferenceVideos || (
      Array.isArray(s.required_fields) && (
        s.required_fields.includes('reference_videos') ||
        (Array.isArray(s.optional_fields) && s.optional_fields.includes('reference_videos'))
      )
    );
    return Array.isArray(s.required_fields) && s.required_fields.every(k => typeof k === 'string' && Object.hasOwn(body,k)) &&
      matchesRefVideo &&
      (!Array.isArray(s.forbidden_fields) || !s.forbidden_fields.some(k => Object.hasOwn(body,k)));
  });
  if (!compatible) throw new Error(requireReferenceVideos ? '已登记场景不支持此原片与目标图组合，请更换模型。' : '已登记场景不支持此 AI 重拍参数组合，请更换模型。');
  return undefined;
}

async function request(config: Config, path: string, input: unknown, signal: AbortSignal, send: typeof fetch) {
  const res = await send(normalizeMaasBaseUrl(config.baseUrl) + '/v1/video/' + path, {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal,AbortSignal.timeout(60_000)]),
    headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type':'application/json' },
    body: JSON.stringify(input),
  });
  if (path === 'integration-profile' && [404,405].includes(res.status)) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const raw = await readResponseTextLimited(res);
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    if (res.ok) throw new Error('MaaS 预检返回了无效 JSON，请稍后重试。未提交生成。');
  }
  const data = fieldMap(parsed);
  if (!res.ok) {
    const code = fieldMap(data.error).code;
    const label = typeof code === 'string' && /^[A-Z_0-9]{2,50}$/.test(code) ? code : res.status;
    throw new Error('MaaS 预检拒绝当前输入（' + label + '），请核对模型、时长、比例与素材组合。未提交生成。');
  }
  return fieldMap(data.data);
}

export async function fetchIntegrationProfile(
  config: Config,
  model: string,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<RecordValue | null> {
  return request(config, 'integration-profile', { model }, signal, send);
}

export interface BoundQuote {
  id: string;
  expiresAt: string;
  bodyHash: string;
  key: string;
}

export interface BoundQuoteBudgetMeta {
  unitId: string;
  quoteId: string;
  amount: number;
  currency: string;
}

export interface EditApproval {
  mode: EditPreflight['mode'];
  expires: number;
  quote?: BoundQuote;
  layerQuotes?: Record<string, BoundQuote>;
  budgetQuotes?: BoundQuoteBudgetMeta[];
  maxGatewayImages?: number | null;
  supportsReferenceAudios?: boolean;
  lipSyncRoute?: LipSyncDecision;
  dubAudioAbs?: string;
  dubAudioSha256?: string;
}

function validatePreflightQuote(
  q: RecordValue | null,
  model: string,
  profile: RecordValue,
  contextLabel = '',
): { quoteId: string; expiresAt: string; expiresMs: number; currency: string; reserve: string; estimated: string } {
  const reserve = money(q?.reserve_amount);
  const estimated = money(q?.estimated_cost_amount);
  const expiresAt = typeof q?.expires_at === 'string' ? q.expires_at : '';
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  if (
    !q ||
    q.model_name !== model ||
    q.profile_revision !== profile.profile_revision ||
    typeof q.quote_id !== 'string' ||
    !q.quote_id.trim() ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= Date.now() ||
    typeof q.currency !== 'string' ||
    !/^[A-Z]{3}$/.test(q.currency) ||
    !reserve ||
    !estimated
  ) {
    throw new Error(`${contextLabel}MaaS 报价不完整、已过期或模型契约已变，请重新预检。`);
  }
  return {
    quoteId: q.quote_id,
    expiresAt,
    expiresMs,
    currency: q.currency,
    reserve,
    estimated,
  };
}

export class EditTickets {
  private active = new Map<string, { view: EditPreflight; binding: string; approval: EditApproval }>();

  private binding(
    job: JobRecord,
    config: Config,
    redo: readonly string[],
    redoLayers: readonly string[] = [],
    dub?: Pick<DubBindingState, 'lipSyncRoute' | 'dubAudioSha256'>,
  ) {
    const dubAudioSha256 = dub?.dubAudioSha256 ?? readExistingDubTarget(job.workDir)?.sha256 ?? '';
    const lipSyncRoute = dub?.lipSyncRoute ?? job.recipe?.audioMix.lipSyncMode ?? 'auto';
    return hash([job.id, job.topic, job.plan, job.recipe, job.models, job.estimate, job.voiceMode,
      job.assets?.find(a => a.role === 'ref_audio')?.id, job.refAudioText, config.baseUrl, config.apiKey, config.defaults, redo, redoLayers,
      lipSyncRoute, dubAudioSha256,
      (process.env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim(),
      (process.env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim()]);
  }

  private validate(job: JobRecord, config: Config, redo: readonly string[], ticket: unknown, redoLayers: readonly string[] = []) {
    const saved = this.active.get(job.id);
    if (!saved || saved.approval.expires <= Date.now()) {
      throw new Error('预检已过期或请求发生变化，请重新预检并确认。');
    }
    const dubState = resolveDubBindingState({
      job,
      plan: job.plan,
      baseUrl: config.baseUrl,
      defaultTtsModel: config.defaults.tts,
      supportsReferenceAudios: Boolean(saved.approval.supportsReferenceAudios),
    });
    if (
      saved.view.ticket !== ticket ||
      saved.binding !== this.binding(job, config, redo, redoLayers, dubState) ||
      (saved.approval.lipSyncRoute === 'audio_driven_edit' &&
        (!dubState.ready || dubState.dubAudioSha256 !== saved.approval.dubAudioSha256))
    ) {
      throw new Error('预检已过期或请求发生变化，请重新预检并确认。');
    }
    if (isHybridWindowJob(job, job.plan!)) {
      validateSourceEditInputBinding(job, job.plan!, { allowHybridDuration: true });
    } else if (saved.approval.lipSyncRoute === 'audio_driven_edit' && saved.approval.dubAudioAbs) {
      sourceEditRequest(job, job.plan!, { dubAudioAbs: saved.approval.dubAudioAbs, lipSyncRoute: 'audio_driven_edit' });
    } else {
      sourceEditRequest(job, job.plan!);
    }
    return saved.approval;
  }

  peek(job: JobRecord, config: Config, redo: readonly string[], ticket: unknown, redoLayers: readonly string[] = []) {
    return this.validate(job, config, redo, ticket, redoLayers);
  }

  take(job: JobRecord, config: Config, redo: readonly string[], ticket: unknown, redoLayers: readonly string[] = []) {
    const approval = this.validate(job, config, redo, ticket, redoLayers);
    this.active.delete(job.id);
    return approval;
  }

  async prepare(
    job: JobRecord,
    config: Config,
    redo: readonly string[],
    signal: AbortSignal,
    send = fetch,
    redoLayers: readonly string[] = [],
    runner: ChildRunner = defaultChildRunner,
  ) {
    for (const [id,item] of this.active) if (item.approval.expires <= Date.now()) this.active.delete(id);
    this.active.delete(job.id);
    const plan = job.plan!;
    const model = job.models.video || config.defaults.video;
    const resolution = job.models.videoResolution || config.defaults.videoResolution;
    const issue = (
      result: Omit<EditPreflight, 'ticket'>,
      approvalExtras?: Omit<EditApproval, 'mode' | 'expires'> & { expiresMs?: number },
      dubBinding?: Pick<DubBindingState, 'lipSyncRoute' | 'dubAudioSha256'>,
    ) => {
      const expires =
        approvalExtras?.expiresMs ??
        (approvalExtras?.quote ? Date.parse(approvalExtras.quote.expiresAt) : Date.now() + 120_000);
      if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error('报价已过期，请重新预检。');
      const binding = this.binding(job, config, redo, redoLayers, dubBinding);
      const view = { ...result,
        ...(job.voiceMode === 'clone_narration' ? { narrationModel: job.models.tts || config.defaults.tts } : {}),
        expiresAt: new Date(expires).toISOString(), ticket: randomUUID() };
      const { expiresMs: _ignored, ...rest } = approvalExtras ?? {};
      this.active.set(job.id, { view, binding, approval: { mode: view.mode, expires, ...rest } });
      return view;
    };
    const resolvePreparedDub = (supportsRefAudios: boolean): DubBindingState => {
      const dubState = resolveDubBindingState({
        job,
        plan,
        baseUrl: config.baseUrl,
        defaultTtsModel: config.defaults.tts,
        supportsReferenceAudios: supportsRefAudios,
      });
      if (dubState.lipSyncRoute === 'audio_driven_edit' && supportsRefAudios && supportsAudioDrivenFieldGuards() && !dubState.ready) {
        throw new Error('检测到正面口播且当前模型支持音驱口型，请先合成并试听目标配音（prepare-dub-audio）后再预检。');
      }
      return dubState;
    };
    const collectAudioLimits = async (audios: readonly string[] | undefined) => {
      if (!audios || audios.length === 0) return {};
      const metas = await Promise.all(
        audios.map((file) =>
          probeAudioFileMeta(file, config.tools.ffmpegBin, runner, {
            cwd: job.workDir,
            env: stripApiSecrets(process.env, { includePopostHome: true }),
            signal,
            redact: config.apiKey,
          }),
        ),
      );
      const audioBytes = metas.map((m) => m.bytes);
      const audioSeconds = metas.map((m) => m.durationSec).filter((d): d is number => typeof d === 'number' && Number.isFinite(d));
      return {
        audioBytes,
        ...(audioSeconds.length === audios.length ? { audioSeconds } : {}),
      };
    };

    const isObjectOnlyEdit =
      job.recipe && job.recipe.layers.length > 0
        ? job.recipe.layers.every((l) => !isPersonLayerKind(l.kind))
        : job.editTarget === 'object';

    if (isHybridWindowJob(job, plan)) {
      const { hybridPlan } = validateHybridPlanConstraints(job, plan);
      const zeroFeeItems: EditPreflightLayerItem[] = hybridPlan.entries
        .filter((e) => e.policy === 'keep_original' || e.policy === 'user_broll_replace')
        .map((e) => ({
          layerId: `zero-${e.shotIndex}`,
          label: e.policy === 'keep_original' ? `第 ${e.shotIndex + 1} 镜 · 保留原镜` : `第 ${e.shotIndex + 1} 镜 · 实拍替换`,
          mode: 'cached' as const,
        }));
      const hasBillableUnits = hybridPlan.windowGroups.length > 0 || hybridPlan.aiReshootShotCount > 0;
      if (!hasBillableUnits) {
        const fallbackDub = resolveDubBindingState({
          job,
          plan,
          baseUrl: config.baseUrl,
          defaultTtsModel: config.defaults.tts,
          supportsReferenceAudios: false,
        });
        return issue(
          {
            mode: 'cached',
            strategy: 'hybrid_windows',
            supportsReferenceAudios: false,
            lipSyncRoute: fallbackDub.lipSyncRoute,
            dubAudioReady: false,
            layers: zeroFeeItems,
            warning: '全部镜头为原样保留或本地实拍替换，本次不发起付费视频生成。',
          },
          { supportsReferenceAudios: false, lipSyncRoute: fallbackDub.lipSyncRoute },
          fallbackDub,
        );
      }

      const catalog = await listGroupedModels(config.baseUrl, config.apiKey, send, signal).catch((error) => {
        if (error instanceof Error && /^GET \/v1\/models failed with HTTP (404|405)\b/.test(error.message)) return undefined;
        throw error;
      });
      const meta = catalog?.meta?.[model];
      const maxWinSec = Math.max(
        4,
        ...hybridPlan.windowGroups.map((g) => Math.ceil(g.editDurationSec)),
        ...hybridPlan.entries.filter((e) => e.policy === 'ai_reshoot').map((e) => Math.ceil(e.durationSec)),
      );
      const hasLocalEdit = hybridPlan.windowGroups.length > 0;
      const assessment = assessDirectEdit(
        isObjectOnlyEdit ? { ...meta, supportsRealPersonAssets: undefined } : meta,
        resolution,
        maxWinSec,
      );

      const profile = await request(config, 'integration-profile', { model }, signal, send);
      const rawMaxImages = fieldMap(profile?.media_limits).max_images;
      const maxGatewayImages = typeof rawMaxImages === 'number' && rawMaxImages >= 1 ? rawMaxImages : null;
      const supportsReferenceAudios = supportsReferenceAudiosFromProfile(profile);
      const dubState = resolvePreparedDub(supportsReferenceAudios);

      const execPlan = await buildHybridExecutionPlan({
        job,
        plan,
        config,
        maxGatewayImages,
        redoUnitIds: redoLayers,
        fps: resolveHybridTemplateFps(job.workDir),
        ffmpegBin: config.tools.ffmpegBin,
        runner,
        options: { cwd: job.workDir, env: stripApiSecrets(process.env, { includePopostHome: true }), signal, redact: config.apiKey },
        ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
          ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
          : {}),
      });

      if (execPlan.units.length === 0) {
        return issue(
          {
            mode: 'cached',
            strategy: 'hybrid_windows',
            supportsReferenceAudios,
            lipSyncRoute: dubState.lipSyncRoute,
            dubAudioReady: dubState.ready,
            layers: zeroFeeItems,
            warning: '全部窗口无可见替换图层或均为保留/实拍，本次不发起付费视频生成。',
          },
          {
            maxGatewayImages,
            supportsReferenceAudios,
            lipSyncRoute: dubState.lipSyncRoute,
            ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
              ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
              : {}),
          },
          dubState,
        );
      }

      const needsLocalEditGen = execPlan.units.some((u) => u.kind === 'local_edit_window' && u.cacheState === 'generate');
      if (needsLocalEditGen && assessment.status === 'blocked') throw new Error(assessment.reason);
      if (needsLocalEditGen && !profile && hasLocalEdit && assessment.direct) {
        throw new Error('直传需要服务商预检，此接口未开放。');
      }

      const items: EditPreflightLayerItem[] = [];
      const layerQuotes: Record<string, BoundQuote> = Object.create(null);
      const budgetQuotes: BoundQuoteBudgetMeta[] = [];
      let earliestExpiry = Infinity;

      for (const unit of execPlan.units) {
        if (unit.cacheState === 'disk' || unit.cacheState === 'resumable_sidecar') {
          items.push({ layerId: unit.id, label: unit.label, mode: 'cached' });
          continue;
        }
        if (!profile) {
          items.push({
            layerId: unit.id,
            label: unit.label,
            mode: 'legacy',
            warning: unit.staleNotice ?? '该服务未提供能力契约，无法取得实时预检报价。继续将按旧接口计费。',
          });
          continue;
        }
        const imageBytes =
          unit.kind === 'local_edit_window' && unit.edit
            ? unit.edit.images.map((img) => statSync(img).size)
            : unit.reshoot?.firstFrame
              ? [statSync(unit.reshoot.firstFrame).size]
              : [];
        const videoBytes =
          unit.kind === 'local_edit_window' && unit.edit ? statSync(unit.edit.videos[0]!).size : undefined;
        const previewShape = buildHybridUnitPreviewShape(model, resolution, unit);
        const unitAudios = unit.kind === 'local_edit_window' ? unit.edit?.audios : unit.reshoot?.audios;
        const audioLimits = await collectAudioLimits(unitAudios);
        const warn = [
          checkEditProfile(profile, previewShape, imageBytes, videoBytes, {
            requireReferenceVideos: unit.kind === 'local_edit_window',
            ...audioLimits,
          }),
          unit.staleNotice,
        ]
          .filter(Boolean)
          .join(' ') || undefined;
        const wire = buildHybridUnitWireBody(model, resolution, unit);
        const q = await request(config, 'generations/preflight', wire, signal, send);
        const validated = validatePreflightQuote(q, model, profile, `「${unit.label}」`);
        earliestExpiry = Math.min(earliestExpiry, validated.expiresMs);
        layerQuotes[unit.id] = {
          id: validated.quoteId,
          expiresAt: validated.expiresAt,
          bodyHash: hash(wire),
          key: randomUUID(),
        };
        budgetQuotes.push({
          unitId: `hybrid:${unit.id}`,
          quoteId: validated.quoteId,
          amount: Number(validated.reserve),
          currency: validated.currency,
        });
        items.push({
          layerId: unit.id,
          label: unit.label,
          mode: 'quoted',
          currency: validated.currency,
          estimated: validated.estimated,
          reserve: validated.reserve,
          ...(warn ? { warning: warn } : {}),
        });
      }

      const quotedCurrencies = new Set(
        items.filter((i) => i.mode === 'quoted' && i.currency).map((i) => i.currency!),
      );
      if (quotedCurrencies.size > 1) {
        throw new Error(`混合分段返回了不一致的计价币种（${[...quotedCurrencies].join(' / ')}），已阻止降级直传，请更换统一计价的模型或分批处理。`);
      }
      const agg = aggregateLayerPreflights([...items, ...zeroFeeItems], 'layered_mux');
      return issue(
        {
          ...agg,
          strategy: 'hybrid_windows',
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          dubAudioReady: dubState.ready,
          ...(agg.mode === 'cached'
            ? { warning: '全部待生成分段均命中本地缓存，其余镜头为零费保留/实拍，本次不发起新的付费视频生成。' }
            : {}),
        },
        {
          maxGatewayImages,
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
            ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
            : {}),
          ...(agg.mode === 'quoted'
            ? {
                layerQuotes,
                budgetQuotes,
                expiresMs: earliestExpiry,
              }
            : {}),
        },
        dubState,
      );
    }

    const edit = sourceEditRequest(job,plan);

    // Multi-layer layered_mux preflight: uses the exact canonical spec builder as execution
    // so prompts, reference normalization/stitching, sidecars, and per-layer quotes stay bound.
    if (job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'layered_mux') {
      const catalog = await listGroupedModels(config.baseUrl, config.apiKey, send, signal).catch((error) => {
        if (error instanceof Error && /^GET \/v1\/models failed with HTTP (404|405)\b/.test(error.message)) return undefined;
        throw error;
      });
      const meta = catalog?.meta?.[model];
      const assessment = assessDirectEdit(
        isObjectOnlyEdit ? { ...meta, supportsRealPersonAssets: undefined } : meta,
        resolution,
        edit.seconds,
      );
      if (assessment.status === 'blocked') throw new Error(assessment.reason);

      const profile = await request(config, 'integration-profile', { model }, signal, send);
      const rawMaxImages = fieldMap(profile?.media_limits).max_images;
      const maxGatewayImages = typeof rawMaxImages === 'number' && rawMaxImages >= 1 ? rawMaxImages : null;
      const supportsReferenceAudios = supportsReferenceAudiosFromProfile(profile);
      const dubState = resolvePreparedDub(supportsReferenceAudios);

      const specs = await buildLayerExecutionSpecs({
        job,
        plan,
        recipe: job.recipe,
        config,
        redoLayerIds: redoLayers,
        maxGatewayImages,
        ffmpeg: config.tools.ffmpegBin,
        runner,
        options: { cwd: job.workDir, env: stripApiSecrets(process.env, { includePopostHome: true }), signal, redact: config.apiKey },
        ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
          ? { dubAudioAbs: dubState.dubAudioAbs }
          : {}),
      });

      const needsGeneration = specs.some((s) => s.cacheState === 'generate');
      if (needsGeneration && !profile && assessment.direct) {
        throw new Error('直传需要服务商预检，此接口未开放。');
      }

      const items: EditPreflightLayerItem[] = [];
      const layerQuotes: Record<string, BoundQuote> = Object.create(null);
      const budgetQuotes: BoundQuoteBudgetMeta[] = [];
      let earliestExpiry = Infinity;

      for (const spec of specs) {
        if (spec.cacheState === 'disk' || spec.cacheState === 'resumable_sidecar') {
          items.push({ layerId: spec.layer.id, label: spec.layer.label, mode: 'cached' });
          continue;
        }
        if (!profile) {
          items.push({
            layerId: spec.layer.id,
            label: spec.layer.label,
            mode: 'legacy',
            warning: spec.staleNotice ?? '该服务未提供能力契约，无法取得实时预检报价。继续将按旧接口计费。',
          });
          continue;
        }
        const imageBytes = spec.edit.images.map((img) => statSync(img).size);
        const videoBytes = statSync(spec.edit.videos[0]!).size;
        const previewShape = buildPreviewShape(model, resolution, spec.edit);
        const audioLimits = await collectAudioLimits(spec.edit.audios);
        const warn = [checkEditProfile(profile, previewShape, imageBytes, videoBytes, audioLimits), spec.staleNotice]
          .filter(Boolean)
          .join(' ') || undefined;
        const wire = editWireBody(model, resolution, spec.edit);
        const q = await request(config, 'generations/preflight', wire, signal, send);
        const validated = validatePreflightQuote(q, model, profile, `图层「${spec.layer.label}」`);
        earliestExpiry = Math.min(earliestExpiry, validated.expiresMs);
        layerQuotes[spec.layer.id] = {
          id: validated.quoteId,
          expiresAt: validated.expiresAt,
          bodyHash: hash(wire),
          key: randomUUID(),
        };
        budgetQuotes.push({
          unitId: `layer:${spec.layer.id}`,
          quoteId: validated.quoteId,
          amount: Number(validated.reserve),
          currency: validated.currency,
        });
        items.push({
          layerId: spec.layer.id,
          label: spec.layer.label,
          mode: 'quoted',
          currency: validated.currency,
          estimated: validated.estimated,
          reserve: validated.reserve,
          ...(warn ? { warning: warn } : {}),
        });
      }

      const quotedCurrencies = new Set(
        items.filter((i) => i.mode === 'quoted' && i.currency).map((i) => i.currency!),
      );
      if (quotedCurrencies.size > 1) {
        throw new Error(`多层编辑返回了不一致的计价币种（${[...quotedCurrencies].join(' / ')}），已阻止降级直传，请更换统一计价的模型或分批处理。`);
      }
      const agg = aggregateLayerPreflights(items, 'layered_mux');
      return issue(
        {
          ...agg,
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          dubAudioReady: dubState.ready,
        },
        {
          maxGatewayImages,
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
            ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
            : {}),
          ...(agg.mode === 'quoted'
            ? {
                layerQuotes,
                budgetQuotes,
                expiresMs: earliestExpiry,
              }
            : {}),
        },
        dubState,
      );
    }

    const output = join(job.workDir,'project/assets/source-edit.mp4');
    const isJointMultiLayer = Boolean(
      job.recipe && job.recipe.layers.length > 1 && plan.layerStrategyResolved === 'joint_single_call',
    );
    const checkCachedFor = (candidateEdit: Edit) => {
      const fp = editFingerprint(job, plan, candidateEdit, config);
      const reqHash = editGeneratorReqHash(model, resolution, candidateEdit, config);
      const marker = output + '.workbench-req.sha256';
      const stagingSidecar = output + '.redo-' + fp + '.mp4.maas-job.json';
      const mainSidecar = output + '.maas-job.json';
      const stagingState = inspectEditSidecar(stagingSidecar, reqHash);
      const mainState = inspectEditSidecar(mainSidecar, reqHash);
      if (stagingState === 'matching' || mainState === 'matching') {
        return { hit: true as const, mainState };
      }
      if (stagingState === 'corrupt' || stagingState === 'mismatched') {
        throw new Error('当前请求的未完结任务回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。');
      }
      if (!redo.length && stagingState === 'missing' && statSync(output, { throwIfNoEntry: false })?.size &&
          existsSync(marker) && readFileSync(marker, 'utf8').trim() === fp) {
        return { hit: true as const, mainState };
      }
      if (mainState === 'corrupt') {
        throw new Error('原视频编辑回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。');
      }
      return { hit: false as const, mainState };
    };

    const rawCache = checkCachedFor(edit);
    const maybeAudioDriven = Boolean(
      job.voiceMode === 'clone_narration' &&
        job.recipe &&
        job.recipe.audioMix.mode !== 'keep_original' &&
        job.recipe.audioMix.lipSyncMode === 'auto' &&
        plan.beats.some((b) => b.newText.trim().length > 0) &&
        ((plan.editShotSpans?.some((s) => s.speakingOnCamera)) || plan.shots.some((s) => s.speakingOnCamera)) &&
        supportsAudioDrivenFieldGuards(),
    );
    if (rawCache.hit && !maybeAudioDriven) {
      const fallbackDub = resolveDubBindingState({
        job,
        plan,
        baseUrl: config.baseUrl,
        defaultTtsModel: config.defaults.tts,
        supportsReferenceAudios: false,
      });
      return issue(
        {
          mode: 'cached',
          ...(isJointMultiLayer ? { strategy: 'joint_single_call' as const } : {}),
          supportsReferenceAudios: false,
          lipSyncRoute: fallbackDub.lipSyncRoute,
          dubAudioReady: false,
          warning: '仅复用已有视频或续取已有任务，不发起新生成。',
        },
        { supportsReferenceAudios: false, lipSyncRoute: fallbackDub.lipSyncRoute },
        fallbackDub,
      );
    }

    const catalog = await listGroupedModels(config.baseUrl, config.apiKey, send, signal).catch(error => {
      if (error instanceof Error && /^GET \/v1\/models failed with HTTP (404|405)\b/.test(error.message)) return undefined;
      throw error;
    });
    const meta = catalog?.meta?.[model];
    const assessment = assessDirectEdit(isObjectOnlyEdit ? { ...meta, supportsRealPersonAssets:undefined } : meta,
      resolution,edit.seconds);
    if (assessment.status === 'blocked') throw new Error(assessment.reason);
    const profile = await request(config,'integration-profile',{model},signal,send);
    const rawMaxImages = fieldMap(profile?.media_limits).max_images;
    const maxGatewayImages = typeof rawMaxImages === 'number' && rawMaxImages >= 1 ? rawMaxImages : null;
    const supportsReferenceAudios = supportsReferenceAudiosFromProfile(profile);
    const dubState = resolvePreparedDub(supportsReferenceAudios);

    // Normalize oversized (>2MB / >1536px) reference images and stitch multi-angle single-layer product refs if max_images===1.
    const editInputRaw =
      dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
        ? sourceEditRequest(job, plan, { dubAudioAbs: dubState.dubAudioAbs, lipSyncRoute: 'audio_driven_edit' })
        : sourceEditRequest(job, plan);
    const preparedRefs =
      editInputRaw.images.length > 0
        ? await prepareLayerReferenceImages({
            imagePaths: editInputRaw.images,
            maxGatewayImages: isJointMultiLayer ? null : maxGatewayImages,
            ...(isJointMultiLayer ? { maxImages: editInputRaw.images.length } : {}),
            workDir: job.workDir,
            ffmpeg: config.tools.ffmpegBin,
            runner,
            options: { cwd: job.workDir, env: stripApiSecrets(process.env, { includePopostHome: true }), signal, redact: config.apiKey },
          })
        : { images: editInputRaw.images, stitched: false };
    const editInput: Edit = { ...editInputRaw, images: preparedRefs.images };

    const preparedChanged =
      preparedRefs.images.length !== edit.images.length ||
      preparedRefs.images.some((p, idx) => p !== edit.images[idx]) ||
      Boolean(editInputRaw.audios?.length) !== Boolean(edit.audios?.length) ||
      editInputRaw.audio !== edit.audio;
    const preparedCache = preparedChanged ? checkCachedFor(editInput) : rawCache;
    if (preparedCache.hit) {
      return issue(
        {
          mode: 'cached',
          ...(isJointMultiLayer ? { strategy: 'joint_single_call' as const } : {}),
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          dubAudioReady: dubState.ready,
          warning: '仅复用已有视频或续取已有任务，不发起新生成。',
        },
        {
          maxGatewayImages,
          supportsReferenceAudios,
          lipSyncRoute: dubState.lipSyncRoute,
          ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
            ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
            : {}),
        },
        dubState,
      );
    }

    const staleNotice = preparedCache.mainState === 'mismatched'
      ? '检测到此前不同参数的未完结编辑回执，继续将按当前参数单独提交生成并保留旧回执，请留意平台账单。'
      : undefined;
    const withStaleNotice = (base?: string) => [base, staleNotice].filter(Boolean).join(' ') || undefined;

    if (!profile) {
      if (assessment.direct) throw new Error('直传需要服务商预检，此接口未开放。');
      return issue(
        {
          mode: 'legacy',
          ...(isJointMultiLayer ? { strategy: 'joint_single_call' as const } : {}),
          supportsReferenceAudios: false,
          lipSyncRoute: dubState.lipSyncRoute,
          dubAudioReady: false,
          warning: withStaleNotice('该服务未提供能力契约，无法取得实时预检报价。继续将按旧接口计费。'),
        },
        { maxGatewayImages, supportsReferenceAudios: false, lipSyncRoute: dubState.lipSyncRoute },
        dubState,
      );
    }
    const imageBytes = editInput.images.map((img) => statSync(img).size);
    const videoBytes = statSync(editInput.videos[0]!).size;
    const previewShape = buildPreviewShape(model, resolution, editInput);
    const audioLimits = await collectAudioLimits(editInput.audios);
    const warning = withStaleNotice(checkEditProfile(profile, previewShape, imageBytes, videoBytes, audioLimits));
    const body = editWireBody(model, resolution, editInput);
    const q = await request(config,'generations/preflight',body,signal,send);
    const validated = validatePreflightQuote(q, model, profile);
    return issue(
      {
        mode: 'quoted',
        ...(isJointMultiLayer ? { strategy: 'joint_single_call' as const } : {}),
        currency: validated.currency,
        estimated: validated.estimated,
        reserve: validated.reserve,
        warning,
        supportsReferenceAudios,
        lipSyncRoute: dubState.lipSyncRoute,
        dubAudioReady: dubState.ready,
      },
      {
        maxGatewayImages,
        supportsReferenceAudios,
        lipSyncRoute: dubState.lipSyncRoute,
        ...(dubState.lipSyncRoute === 'audio_driven_edit' && dubState.dubAudioAbs
          ? { dubAudioAbs: dubState.dubAudioAbs, dubAudioSha256: dubState.dubAudioSha256 }
          : {}),
        expiresMs: validated.expiresMs,
        quote: {
          id: validated.quoteId,
          expiresAt: validated.expiresAt,
          bodyHash: hash(body),
          key: randomUUID(),
        },
        budgetQuotes: [
          {
            unitId: 'video:host',
            quoteId: validated.quoteId,
            amount: Number(validated.reserve),
            currency: validated.currency,
          },
        ],
      },
      dubState,
    );
  }
}
