import type {
  AnchorStrategy,
  AssetRole,
  GroupedModels,
  JobAsset,
  JobEvent,
  JobModels,
  JobPlan,
  JobRecord,
  StudioSessionInfo,
  VoiceMode,
  WorkbenchPublicConfig,
} from '../../shared/types.ts';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const api = {
  getConfig: () => requestJson<WorkbenchPublicConfig>('/api/config'),

  updateConfig: (patch: { baseUrl?: string; apiKey?: string; defaults?: Partial<JobModels> }) =>
    requestJson<WorkbenchPublicConfig>('/api/config', {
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

  savePlan: (jobId: string, plan: JobPlan, voiceMode?: VoiceMode) =>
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
