import type {
  AnchorStrategy,
  AssetRole,
  GroupedModels,
  JobAsset,
  JobEvent,
  JobModels,
  JobPlan,
  JobRecord,
  ScriptBeat,
  StudioSessionInfo,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../shared/types.ts';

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

export function extractOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const api = {
  getConfig: () => requestJson<WorkbenchPublicConfig>('/api/config'),

  updateConfig: (patch: {
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    defaults?: Partial<JobModels>;
  }) =>
    requestJson<WorkbenchPublicConfig & { apiKeyCleared?: boolean }>('/api/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  listMaasModels: () => requestJson<GroupedModels & { unconfigured?: boolean }>('/api/maas/models'),

  listJobs: () => requestJson<{ jobs: JobRecord[] }>('/api/jobs'),

  createJob: (input: Partial<{
    title: string;
    topic: string;
    voiceMode: VoiceMode;
    autoRun: boolean;
    trimStartSec: number;
    trimEndSec: number;
    anchorStrategy: AnchorStrategy;
    refAudioText: string;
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
      refAudioText: string;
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

  uploadAsset: (jobId: string, role: AssetRole, file: File) =>
    requestJson<{ asset: JobAsset; durationSec: number | null; job: JobRecord }>(
      `/api/jobs/${encodeURIComponent(jobId)}/upload?role=${encodeURIComponent(role)}&filename=${encodeURIComponent(file.name)}`,
      { method: 'POST', body: file },
    ),

  previewVoiceClone: (jobId: string, body: { previewText: string; refAudioText?: string; ttsModel?: string }) =>
    requestJson<{ url: string; sizeBytes: number }>(`/api/jobs/${encodeURIComponent(jobId)}/voice/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  startAnalyze: (jobId: string) =>
    requestJson<{ ok: boolean; position: number; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/analyze`, {
      method: 'POST',
    }),

  savePlan: (jobId: string, plan: PlanWithMeta, voiceMode?: VoiceMode) =>
    requestJson<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan, voiceMode }),
    }),

  regenerateAnchor: (jobId: string, body: { prompt?: string; strategy?: AnchorStrategy; imageModel?: string }) =>
    requestJson<{ anchorUrl: string; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/anchor/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),

  startProduce: (jobId: string) =>
    requestJson<{ ok: boolean; position: number; job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}/produce`, {
      method: 'POST',
    }),

  cancelJob: (jobId: string) =>
    requestJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  openStudio: (jobId: string) =>
    requestJson<StudioSessionInfo>(`/api/jobs/${encodeURIComponent(jobId)}/studio`, { method: 'POST' }),
};
