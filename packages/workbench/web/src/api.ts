import type { ConsentManifest, ConsentManifestEntry } from '../../shared/compliance.ts';
import type { ReplicationRecipe, ScenarioPreset } from '../../shared/recipe.ts';
import type {
  AnchorStrategy,
  BudgetSummary,
  VisionConsent,
  DraftExportResult,
  DraftExportTarget,
  DraftTargetInfo,
  EditPreflight,
  EditTarget,
  EditBox,
  AssetRole,
  GroupedModels,
  HookBatchDeriveResult,
  HookVariantInput,
  JobAsset,
  JobEvent,
  JobModels,
  JobPlan,
  JobRecord,
  JobsPageResponse,
  PopostLinkAuthStatus,
  PopostLinkParseResult,
  PopostLinkQuoteResult,
  ScriptBeat,
  StudioSessionInfo,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../shared/types.ts';

export const DEFAULT_JOB_TITLE = '新爆款视频复刻';
export const CUSTOM_MODEL_OPTION = '__popost_custom_model__';

export type BeatWithMeta = ScriptBeat & {
  maxChars?: number;
};

export type PlanWithMeta = Omit<JobPlan, 'beats'> & {
  beats: BeatWithMeta[];
  planVersion?: string;
  canvasWidth?: number;
  canvasHeight?: number;
  aspect?: string;
  maxClipSec?: number;
  rewriteWarning?: string;
};

export type MaaSConnectionState = 'unconfigured' | 'checking' | 'connected' | 'error';

export interface OrphanedBudgetItem {
  id: string;
  jobId: string;
  unitId: string;
  quoteId: string | null;
  amount: number | null;
  currency: string | null;
  billableUnits: number;
  createdAt: string;
  updatedAt: string;
  jobExists: boolean;
}

interface ConfirmedPlan {
  planVersion?: string;
  confirmClips: true;
  confirmedPlan: JobPlan;
  confirmedQuote: string;
  redoClipIds?: string[];
  redoLayerIds?: string[];
}

export type EditConfirmation = ConfirmedPlan & { confirmSourceEdit: true };
export type TicketedEdit = EditConfirmation & { editTicket: string };

export const EMPTY_MODELS: GroupedModels = {
  llm: [],
  image: [],
  video: [],
  tts: [],
  all: [],
};

export const FALLBACK_CONFIG: WorkbenchPublicConfig = {
  baseUrl: '',
  hasApiKey: false,
  maskedApiKey: '',
  defaults: {
    llm: '',
    image: '',
    video: '',
    videoResolution: '480P',
    tts: '',
  },
  tools: {
    cliBuilt: false,
    ffmpeg: false,
    asr: false,
    ocr: false,
    genAdapter: false,
    ttsAdapter: false,
  },
};

export function buildModelOptions(primary: string[], all: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of primary) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  for (const item of all) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function normalizeModelPickerState(
  options: string[],
  currentValue: string,
): { selectValue: string; isCustom: boolean; hasCurrentInOptions: boolean } {
  const trimmed = currentValue.trim();
  if (!trimmed) {
    return { selectValue: '', isCustom: false, hasCurrentInOptions: false };
  }
  if (options.includes(currentValue)) {
    return { selectValue: currentValue, isCustom: false, hasCurrentInOptions: true };
  }
  if (options.includes(trimmed)) {
    return { selectValue: trimmed, isCustom: false, hasCurrentInOptions: true };
  }
  return { selectValue: CUSTOM_MODEL_OPTION, isCustom: true, hasCurrentInOptions: false };
}

export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatEstimatePrice(
  amount: number | null,
  currency: string | null | undefined,
  fallbackLabel = '待计费',
): string {
  if (amount === null || !Number.isFinite(amount)) return fallbackLabel;
  const cur = typeof currency === 'string' ? currency.trim() : '';
  if (cur === 'CNY') return `¥${amount.toFixed(2)}`;
  if (cur) return `${cur} ${amount.toFixed(2)}`;
  return `${amount.toFixed(2)} (币种未知)`;
}

export function withCacheBuster(url: string | null | undefined, version?: string | null): string | undefined {
  if (!url) return undefined;
  if (!version) return url;
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  const base = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const existingQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';
  const params = new URLSearchParams(existingQuery);
  params.set('v', version);
  return `${base}?${params.toString()}${hash}`;
}

export function deliveryPreviewUrls(job: JobRecord) {
  const createdAt = job.assets?.find((asset) => asset.role === 'final_mp4')?.createdAt;
  const report = job.result?.quality;
  return {
    outputUrl: withCacheBuster(job.result?.outputMp4Url, report?.artifactHash ?? createdAt),
    reviewSheetUrl: withCacheBuster(job.result?.reviewSheetUrl, report?.checkedAt ?? createdAt),
  };
}

export function extractOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function createAbortError(message = '上传已取消'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new ApiError(data.error || `HTTP ${res.status}`, res.status);
  return data;
}

export const api = {
  getConfig: () => requestJson<WorkbenchPublicConfig>('/api/config'),

  updateConfig: (patch: {
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    defaults?: Partial<JobModels>;
    budget?: {
      maxDailyAmountByCurrency?: Record<string, number | null> | null;
      maxBillableUnitsPerJob?: number | null;
      maxDailyBillableUnits?: number | null;
    };
  }) =>
    requestJson<WorkbenchPublicConfig & { apiKeyCleared?: boolean }>('/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  listMaasModels: () => requestJson<GroupedModels & { unconfigured?: boolean }>('/api/maas/models'),

  listJobs: async (params?: { limit?: number; offset?: number }): Promise<JobsPageResponse> => {
    const query = new URLSearchParams();
    if (typeof params?.limit === 'number' && Number.isFinite(params.limit)) {
      query.set('limit', String(Math.max(1, Math.floor(params.limit))));
    }
    if (typeof params?.offset === 'number' && Number.isFinite(params.offset)) {
      query.set('offset', String(Math.max(0, Math.floor(params.offset))));
    }
    const qs = query.toString();
    const data = await requestJson<Partial<JobsPageResponse> & { jobs: JobRecord[] }>(
      qs ? `/api/jobs?${qs}` : '/api/jobs',
    );
    const list = Array.isArray(data.jobs) ? data.jobs : [];
    return {
      jobs: list,
      total: typeof data.total === 'number' && Number.isFinite(data.total) ? data.total : list.length,
      limit:
        typeof data.limit === 'number' && Number.isFinite(data.limit)
          ? data.limit
          : (params?.limit ?? list.length),
      offset:
        typeof data.offset === 'number' && Number.isFinite(data.offset)
          ? data.offset
          : (params?.offset ?? 0),
    };
  },

  createJob: (input: Partial<{
    title: string;
    topic: string;
    voiceMode: VoiceMode;
    autoRun: boolean;
    trimStartSec: number;
    trimEndSec: number;
    anchorStrategy: AnchorStrategy;
    editTarget: EditTarget;
    recipe: ReplicationRecipe;
    refAudioText: string;
    language: string;
    models: Partial<JobModels>;
  }>) =>
    requestJson<{ job: JobRecord }>('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),

  getJob: (jobId: string) => requestJson<{ job: JobRecord; events: JobEvent[] }>(`/api/jobs/${encodeURIComponent(jobId)}`),

  updateJob: (
    jobId: string,
    patch: Partial<{
      title: string;
      topic: string;
      voiceMode: VoiceMode;
      autoRun: boolean;
      trimStartSec: number;
      trimEndSec: number;
      anchorStrategy: AnchorStrategy;
      editTarget: EditTarget;
      editBox: EditBox | null;
      recipe: ReplicationRecipe | null;
      selectionContext: string;
      refAudioText: string;
      language: string;
      models: Partial<JobModels>;
    }>,
  ) =>
    requestJson<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  deleteJob: (jobId: string) =>
    requestJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),

  deleteAsset: (jobId: string, assetId: string) =>
    requestJson<{ job: JobRecord }>(
      `/api/jobs/${encodeURIComponent(jobId)}/assets/${encodeURIComponent(assetId)}`,
      { method: 'DELETE' },
    ),

  uploadAsset: (
    jobId: string,
    role: AssetRole,
    file: File,
    options?: { onProgress?: (pct: number) => void; signal?: AbortSignal; revision?: string; layerId?: string },
  ): Promise<{ asset: JobAsset; durationSec: number | null; job: JobRecord }> =>
    new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(createAbortError());
        return;
      }

      const xhr = new XMLHttpRequest();
      const layerQuery = options?.layerId ? `&layerId=${encodeURIComponent(options.layerId)}` : '';
      const url = `/api/jobs/${encodeURIComponent(jobId)}/upload?role=${encodeURIComponent(role)}&filename=${encodeURIComponent(file.name)}${layerQuery}`;

      const cleanup = () => {
        options?.signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        xhr.abort();
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });

      xhr.open('POST', url);
      if (options?.revision) xhr.setRequestHeader('X-Workbench-Revision', options.revision);
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || event.total <= 0) return;
        const pct = Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100)));
        options?.onProgress?.(pct);
      };

      xhr.onload = () => {
        cleanup();
        let data: { error?: string; asset?: JobAsset; durationSec?: number | null; job?: JobRecord } = {};
        try {
          data = JSON.parse(xhr.responseText || '{}') as typeof data;
        } catch {
          data = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          options?.onProgress?.(100);
          resolve(data as { asset: JobAsset; durationSec: number | null; job: JobRecord });
          return;
        }
        reject(new Error(data.error || `HTTP ${xhr.status}`));
      };

      xhr.onerror = () => {
        cleanup();
        reject(new Error('网络错误，上传失败'));
      };

      xhr.onabort = () => {
        cleanup();
        reject(createAbortError());
      };

      xhr.send(file);
    }),

  previewVoiceClone: (jobId: string, body: { previewText: string; refAudioText?: string; ttsModel?: string }) =>
    requestJson<{ url: string; sizeBytes: number }>(`/api/jobs/${encodeURIComponent(jobId)}/voice/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  startAnalyze: (jobId: string, confirmRewriteModel?: string, portraitEdit?: boolean,
    director?: { confirmVision?: VisionConsent; context: string }) =>
    requestJson<{ ok: boolean; position: number; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmRewriteModel, portraitEdit, ...(director && { director: true, directorContext: director.context, confirmVision: director.confirmVision }) }),
    }),

  savePlan: (jobId: string, plan: PlanWithMeta, voiceMode?: VoiceMode) =>
    requestJson<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan, voiceMode }),
    }),

  regenerateAnchor: (jobId: string, body: { prompt?: string; strategy?: AnchorStrategy; imageModel?: string; confirmImage: boolean }) =>
    requestJson<{ anchorUrl: string; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/anchor/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  editPreflight: (jobId: string, confirmation: EditConfirmation, signal?: AbortSignal) =>
    requestJson<{ preflight: EditPreflight }>(`/api/jobs/${encodeURIComponent(jobId)}/edit-preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(confirmation),
      signal,
    }),

  prepareDubAudio: (
    jobId: string,
    body?: { refAudioText?: string; ttsModel?: string; force?: boolean },
    signal?: AbortSignal,
  ) =>
    requestJson<{
      prepared: boolean;
      skipped: boolean;
      lipSyncRoute: 'direct_voiceover' | 'audio_driven_edit' | 'prompt_user_choice';
      supportsReferenceAudios: boolean;
      reason?: string;
      url?: string;
      relPath?: string;
      sizeBytes?: number;
      cacheKey?: string;
      dubAudioSha256?: string;
      cached?: boolean;
    }>(`/api/jobs/${encodeURIComponent(jobId)}/prepare-dub-audio`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal,
    }),

  startProduce: (jobId: string, confirmation?: (ConfirmedPlan & { confirmSourceEdit?: never }) | TicketedEdit) =>
    requestJson<{ ok: boolean; position: number; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/produce`, {
      method: 'POST',
      ...(confirmation ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(confirmation) } : {}),
    }),

  recheckQuality: (jobId: string) =>
    requestJson<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/quality/recheck`, { method: 'POST' }),

  approveQuality: (jobId: string, receipt: { artifactHash: string; checkedAt: string }) =>
    requestJson<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/quality/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(receipt),
    }),

  cancelJob: (jobId: string) =>
    requestJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  openStudio: (jobId: string) =>
    requestJson<StudioSessionInfo>(`/api/jobs/${encodeURIComponent(jobId)}/studio`, { method: 'POST' }),

  closeStudio: (jobId: string) =>
    requestJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}/studio`, { method: 'DELETE' }),

  touchStudioSession: (jobId: string) =>
    requestJson<{ ok: boolean; active: boolean }>(
      `/api/jobs/${encodeURIComponent(jobId)}/studio/heartbeat`,
      { method: 'POST' },
    ),

  syncStudioExport: (jobId: string, options?: { reapplyPostProcessing?: boolean }) =>
    requestJson<{
      job: JobRecord;
      syncedFrom?: string;
      reapplyPostProcessing?: boolean;
      postProcessingReapplied?: boolean;
    }>(`/api/jobs/${encodeURIComponent(jobId)}/studio/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reapplyPostProcessing: options?.reapplyPostProcessing !== false }),
    }),

  listOrphanedBudget: () =>
    requestJson<{
      ok: boolean;
      items: OrphanedBudgetItem[];
      budgetSummary: BudgetSummary;
    }>('/api/budget/orphaned'),

  resolveGlobalOrphanedBudget: (body: {
    resolution: 'released' | 'committed';
    reservationId?: string;
    jobId?: string;
    scope?: 'all';
  }) =>
    requestJson<{
      ok: boolean;
      resolvedCount: number;
      budgetSummary: BudgetSummary;
    }>('/api/budget/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  resolveOrphanedBudget: (jobId: string, resolution: 'released' | 'committed') =>
    requestJson<{
      ok: boolean;
      resolvedCount: number;
      job: JobRecord;
      budgetSummary: BudgetSummary;
      globalBudgetSummary?: BudgetSummary;
    }>(`/api/jobs/${encodeURIComponent(jobId)}/budget/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolution }),
    }),

  getDraftTargets: (jobId: string) =>
    requestJson<{ applications: DraftTargetInfo[] }>(
      `/api/jobs/${encodeURIComponent(jobId)}/draft-targets`,
    ),

  exportNativeDraft: (
    jobId: string,
    body: { target: DraftExportTarget; requestId: string; open?: boolean },
  ) =>
    requestJson<DraftExportResult>(
      `/api/jobs/${encodeURIComponent(jobId)}/draft-export`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),

  deriveJob: (jobId: string, body: { preset: ScenarioPreset; title?: string }) =>
    requestJson<{ job: JobRecord; sourceSha256: string }>(`/api/jobs/${encodeURIComponent(jobId)}/derive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  deriveHookVariants: (
    jobId: string,
    body: {
      variants: HookVariantInput[];
      hookEndSec?: number;
      hookPolicy?: 'local_edit' | 'ai_reshoot';
      lockTailMode?: 'auto' | 'cached_hybrid' | 'keep_original';
      preset?: Exclude<ScenarioPreset, 'custom'>;
    },
  ) =>
    requestJson<HookBatchDeriveResult>(`/api/jobs/${encodeURIComponent(jobId)}/derive-hooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  getPopostLinkStatus: () => requestJson<PopostLinkAuthStatus>('/api/popost-link/status'),

  quotePopostLink: () =>
    requestJson<PopostLinkQuoteResult>('/api/popost-link/quote', {
      method: 'POST',
    }),

  importLinkToJob: (
    jobId: string,
    body: { url: string; confirm: true; maxCredits: number; note?: string },
    signal?: AbortSignal,
  ) =>
    requestJson<PopostLinkParseResult>(`/api/jobs/${encodeURIComponent(jobId)}/import-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    }),

  getConsentManifest: (jobId: string) =>
    requestJson<{ manifest: ConsentManifest; path: string }>(
      `/api/jobs/${encodeURIComponent(jobId)}/consent-manifest`,
    ),

  saveConsentManifest: (jobId: string, entries: ConsentManifestEntry[]) =>
    requestJson<{ manifest: ConsentManifest; path: string }>(
      `/api/jobs/${encodeURIComponent(jobId)}/consent-manifest`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries }),
      },
    ),
};
