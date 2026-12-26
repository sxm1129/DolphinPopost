import { createHash, randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { EditPreflight, JobRecord, JobPlan } from '../shared/types.ts';
import { assessDirectEdit } from '../shared/portrait-model.ts';
import type { ResolvedWorkbenchConfig as Config } from './config.ts';
import { listGroupedModels, normalizeMaasBaseUrl, readResponseTextLimited } from './maas-client.ts';
import { sourceEditRequest } from './source-edit.ts';
import { sha256File } from './file-hash.ts';

type RecordValue = Record<string, unknown>;
type Edit = ReturnType<typeof sourceEditRequest>;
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
  return hash({
    baseUrl: normalizeMaasBaseUrl(config.baseUrl),
    model: model.trim(),
    prompt: edit.prompt,
    duration,
    resolution: resolution.trim() || '720P',
    generateAudio: edit.audio === false ? false : true,
    ratio,
    refImagesField: (env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim(),
    refVideosField: (env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim(),
    refAudiosField: (env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim(),
    firstFrame: null,
    lastFrame: null,
    images: edit.images.length > 0 ? edit.images.map(fingerprintLocalMedia) : null,
    videos: edit.videos.length > 0 ? edit.videos.map(fingerprintLocalMedia) : null,
    audios: null,
  }).slice(0, 16);
}

export type SidecarState = 'missing' | 'matching' | 'mismatched' | 'corrupt';

export function inspectEditSidecar(sidecarPath: string, reqHash: string): SidecarState {
  if (!existsSync(sidecarPath)) return 'missing';
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  } catch {
    return 'corrupt';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'corrupt';
  const saved = parsed as RecordValue;
  const savedJobId = typeof saved.jobId === 'string' ? saved.jobId.trim() : '';
  const savedReqHash = typeof saved.reqHash === 'string' ? saved.reqHash : '';
  if (!savedJobId || !savedReqHash) return 'corrupt';
  if (saved.quoteHash !== undefined && (typeof saved.quoteHash !== 'string' || !SHA256_HEX.test(saved.quoteHash))) {
    return 'corrupt';
  }
  return savedReqHash === reqHash ? 'matching' : 'mismatched';
}

export function editFingerprint(job: JobRecord, plan: JobPlan, edit: Edit, config: Config) {
  return hash({
    baseUrl: config.baseUrl, model: job.models.video || config.defaults.video,
    res: job.models.videoResolution || config.defaults.videoResolution, voiceMode: job.voiceMode,
    prompt: edit.prompt, seconds: edit.seconds, aspect: edit.aspect, audio: false,
    editInputKey: plan.editInputKey, firstFrameSha256: null, refAudioSha256: null,
    refClipSha256: sha256File(join(job.workDir, 'inputs/ref-clip.mp4')),
  }).slice(0,16);
}

export function editWireBody(model: string, resolution: string, edit: Edit) {
  // Mirror the generator upload limits before allocating or sending base64.
  const env = process.env;
  if ((env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim() !== 'reference_images' ||
      (env.MAAS_VIDEO_REF_VIDEOS_FIELD || 'reference_videos').trim() !== 'reference_videos') {
    throw new Error('当前模型预检不支持自定义素材字段，请恢复标准图片和视频字段。');
  }
  const limit = (raw:string | undefined, fallback:number) =>
    Number.isFinite(Number(raw)) && Number(raw)>0 ? Math.floor(Number(raw)) : fallback;
  const single = limit(env.POPOST_MEDIA_MAX_UPLOAD_BYTES,100*1024*1024);
  const total = limit(env.POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES,120*1024*1024);
  let bytes = 0;
  const prefix = (file: string) => {
    const type = new Map([['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.png','image/png'],
      ['.webp','image/webp'],['.mp4','video/mp4']]).get(extname(file).toLowerCase());
    if (!type) throw new Error('不支持的参考素材格式。');
    return 'data:' + type + ';base64,';
  };
  for (const file of [...edit.images,...edit.videos]) {
    const size = statSync(file).size;
    if (size > single) throw new Error('单个素材超过上传限制，请压缩后重新预检。');
    bytes += prefix(file).length + 4*Math.ceil(size/3);
  }
  if (bytes > total) throw new Error('素材编码后总量超过上传限制，请压缩后重新预检。');
  const encode = (file:string) => prefix(file) + readFileSync(file, 'base64');
  return { model, prompt: edit.prompt, duration: edit.seconds, resolution, generate_audio: false,
    ...(edit.aspect && edit.aspect !== 'adaptive' ? { ratio: edit.aspect } : {}),
    reference_images: edit.images.map(encode), reference_videos: edit.videos.map(encode) };
}

export function checkEditProfile(
  profile: RecordValue,
  body: ReturnType<typeof editWireBody>,
  imageBytes: number,
  videoBytes?: number,
) {
  if (profile.model_name !== body.model || !Array.isArray(profile.scenarios) ||
      typeof profile.profile_revision !== 'string' || !profile.profile_revision) throw new Error('模型能力契约缺失或型号不一致。');
  const limits = fieldMap(profile.media_limits);
  const parameters = fieldMap(profile.parameters);
  for (const [name, actual] of Object.entries({
    max_images: 1,
    max_videos: 1,
    max_video_seconds: body.duration,
    max_image_bytes: imageBytes,
    ...(typeof videoBytes === 'number' ? { max_video_bytes: videoBytes } : {}),
  })) {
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
    return Array.isArray(s.required_fields) && s.required_fields.every(k => typeof k === 'string' && Object.hasOwn(body,k)) &&
      (s.required_fields.includes('reference_videos') ||
        (Array.isArray(s.optional_fields) && s.optional_fields.includes('reference_videos'))) &&
      (!Array.isArray(s.forbidden_fields) || !s.forbidden_fields.some(k => Object.hasOwn(body,k)));
  });
  if (!compatible) throw new Error('已登记场景不支持此原片与目标图组合，请更换模型。');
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

export interface EditApproval {
  mode: EditPreflight['mode'];
  expires: number;
  quote?: { id: string; expiresAt: string; bodyHash: string; key: string };
}

export class EditTickets {
  private active = new Map<string, { view: EditPreflight; binding: string; approval: EditApproval }>();

  private binding(job: JobRecord, config: Config, redo: readonly string[]) {
    return hash([job.id, job.plan, job.models, job.estimate, config.baseUrl, config.apiKey, config.defaults, redo]);
  }

  take(job: JobRecord, config: Config, redo: readonly string[], ticket: unknown) {
    const saved = this.active.get(job.id);
    if (!saved || saved.view.ticket !== ticket || saved.binding !== this.binding(job,config,redo) ||
        saved.approval.expires <= Date.now()) throw new Error('预检已过期或请求发生变化，请重新预检并确认。');
    sourceEditRequest(job, job.plan!);
    this.active.delete(job.id);
    return saved.approval;
  }

  async prepare(job: JobRecord, config: Config, redo: readonly string[], signal: AbortSignal, send = fetch) {
    for (const [id,item] of this.active) if (item.approval.expires <= Date.now()) this.active.delete(id);
    this.active.delete(job.id);
    const plan = job.plan!;
    const edit = sourceEditRequest(job,plan);
    const model = job.models.video || config.defaults.video;
    const resolution = job.models.videoResolution || config.defaults.videoResolution;
    const binding = this.binding(job,config,redo);
    const issue = (result: Omit<EditPreflight,'ticket'>, quote?: EditApproval['quote']) => {
      const expires = quote ? Date.parse(quote.expiresAt) : Date.now()+120_000;
      if (!Number.isFinite(expires) || expires <= Date.now()) throw new Error('报价已过期，请重新预检。');
      const view = { ...result, expiresAt: new Date(expires).toISOString(), ticket: randomUUID() };
      this.active.set(job.id,{ view, binding, approval:{ mode:view.mode, expires, quote } });
      return view;
    };
    const output = join(job.workDir,'project/assets/source-edit.mp4');
    const fp = editFingerprint(job,plan,edit,config);
    const reqHash = editGeneratorReqHash(model,resolution,edit,config);
    const marker = output + '.workbench-req.sha256';
    const stagingSidecar = output + '.redo-' + fp + '.mp4.maas-job.json';
    const mainSidecar = output + '.maas-job.json';
    const stagingState = inspectEditSidecar(stagingSidecar,reqHash);
    const mainState = inspectEditSidecar(mainSidecar,reqHash);
    if (stagingState === 'matching' || mainState === 'matching') {
      return issue({ mode:'cached', warning:'仅复用已有视频或续取已有任务，不发起新生成。' });
    }
    if (stagingState === 'corrupt' || stagingState === 'mismatched') {
      throw new Error('当前请求的未完结任务回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。');
    }
    if (!redo.length && stagingState === 'missing' && statSync(output,{throwIfNoEntry:false})?.size &&
        existsSync(marker) && readFileSync(marker,'utf8').trim() === fp) {
      return issue({ mode:'cached', warning:'仅复用已有视频或续取已有任务，不发起新生成。' });
    }
    if (mainState === 'corrupt') {
      throw new Error('原视频编辑回执损坏或状态不明，已阻止重复扣费。请先核对平台账单或清理损坏回执后重试。');
    }
    const staleNotice = mainState === 'mismatched'
      ? '检测到此前不同参数的未完结编辑回执，继续将按当前参数单独提交生成并保留旧回执，请留意平台账单。'
      : undefined;
    const withStaleNotice = (base?: string) => [base, staleNotice].filter(Boolean).join(' ') || undefined;
    const catalog = await listGroupedModels(config.baseUrl, config.apiKey, send, signal).catch(error => {
      if (error instanceof Error && /^GET \/v1\/models failed with HTTP (404|405)\b/.test(error.message)) return undefined;
      throw error;
    });
    const meta = catalog?.meta?.[model];
    const assessment = assessDirectEdit(job.editTarget === 'object' ? { ...meta, supportsRealPersonAssets:undefined } : meta,
      resolution,edit.seconds);
    if (assessment.status === 'blocked') throw new Error(assessment.reason);
    const profile = await request(config,'integration-profile',{model},signal,send);
    if (!profile) {
      if (assessment.direct) throw new Error('直传需要服务商预检，此接口未开放。');
      return issue({ mode:'legacy', warning: withStaleNotice('该服务未提供能力契约，无法取得实时预检报价。继续将按旧接口计费。') });
    }
    const editInput = sourceEditRequest(job, plan);
    const imageBytes = statSync(editInput.images[0]!).size;
    const videoBytes = statSync(editInput.videos[0]!).size;
    const previewShape: ReturnType<typeof editWireBody> = {
      model,
      prompt: editInput.prompt,
      duration: editInput.seconds,
      resolution,
      generate_audio: false,
      ...(editInput.aspect && editInput.aspect !== 'adaptive' ? { ratio: editInput.aspect } : {}),
      reference_images: [],
      reference_videos: [],
    };
    const warning = withStaleNotice(checkEditProfile(profile, previewShape, imageBytes, videoBytes));
    const body = editWireBody(model, resolution, editInput);
    const q = await request(config,'generations/preflight',body,signal,send);
    const reserve = money(q?.reserve_amount);
    const estimated = money(q?.estimated_cost_amount);
    if (!q || q.model_name !== model || q.profile_revision !== profile.profile_revision ||
        typeof q.quote_id !== 'string' || !q.quote_id.trim() || typeof q.expires_at !== 'string' ||
        typeof q.currency !== 'string' || !/^[A-Z]{3}$/.test(q.currency) || !reserve || !estimated) {
      throw new Error('MaaS 报价不完整或模型契约已变，请重新预检。');
    }
    return issue({ mode:'quoted', currency:q.currency, estimated, reserve, warning },
      { id:q.quote_id, expiresAt:q.expires_at, bodyHash:hash(body), key:randomUUID() });
  }
}
