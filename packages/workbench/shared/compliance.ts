/**
 * Local AIGC explicit badge configuration and portrait/voice consent manifest schema.
 * Strictly stores textual attestation metadata only — never face vectors, voiceprints,
 * embeddings, or raw biometric images/audio.
 */
export type AigcBadgePosition = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';

export interface AigcBadgeConfig {
  enabled: boolean;
  label: string;
  position: AigcBadgePosition;
}

export const MAX_AIGC_BADGE_LABEL_LEN = 32;
export const DEFAULT_AIGC_BADGE_LABEL = 'AI 生成';

export const DEFAULT_AIGC_BADGE: Readonly<AigcBadgeConfig> = {
  enabled: false,
  label: DEFAULT_AIGC_BADGE_LABEL,
  position: 'top_left',
};

export const AIGC_BADGE_POSITION_OPTIONS: ReadonlyArray<{ value: AigcBadgePosition; label: string }> = [
  { value: 'top_left', label: '左上角' },
  { value: 'top_right', label: '右上角' },
  { value: 'bottom_left', label: '左下角' },
  { value: 'bottom_right', label: '右下角' },
];

export const VALID_AIGC_BADGE_POSITIONS: ReadonlySet<string> = new Set<AigcBadgePosition>([
  'top_left',
  'top_right',
  'bottom_left',
  'bottom_right',
]);

export function sanitizeAigcBadgeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_AIGC_BADGE_LABEL;
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const normalized = cleaned.replace(/ {2,}/g, ' ').trim().slice(0, MAX_AIGC_BADGE_LABEL_LEN);
  return normalized || DEFAULT_AIGC_BADGE_LABEL;
}

export type ConsentSubjectKind = 'portrait' | 'voice';

export interface ConsentManifestEntry {
  id: string;
  subjectKind: ConsentSubjectKind;
  subjectLabel: string;
  assetIds: string[];
  declarationAccepted: boolean;
  declarationText: string;
  confirmedBy: string;
  confirmedAt: string;
  evidenceNote?: string;
}

export interface ConsentManifest {
  version: 1;
  jobId: string;
  updatedAt: string;
  biometricDataStored: false;
  entries: ConsentManifestEntry[];
}

export const DEFAULT_CONSENT_DECLARATIONS: Readonly<Record<ConsentSubjectKind, string>> = {
  portrait: '本人确认已获得所涉及人物的明确肖像授权，同意在本任务中用于局部替换或视频合成，不涉及未经授权的冒用。',
  voice: '本人确认已获得参考音频权利人的明确声音克隆与配音授权，仅用于本项目合法内容制作与发布。',
};

export const MAX_CONSENT_ENTRIES = 20;
export const MAX_CONSENT_LABEL_LEN = 80;
export const MAX_CONSENT_DECLARATION_LEN = 300;
export const MAX_CONSENT_NOTE_LEN = 240;

const FORBIDDEN_BIOMETRIC_KEYS: ReadonlySet<string> = new Set([
  'embedding',
  'embeddings',
  'facevector',
  'facevectors',
  'faceembedding',
  'faceembeddings',
  'facecrop',
  'faceimage',
  'rawface',
  'rawimage',
  'rawaudio',
  'voiceprint',
  'voiceprints',
  'speakerembedding',
  'biometric',
  'biometrics',
  'biometricdata',
  'landmarks',
  'descriptor',
  'descriptors',
  'imagebase64',
  'audiobase64',
  'dataurl',
  'pixels',
]);

const DATA_URI_RE = /\bdata:(?:image|audio|video|application\/octet-stream)\//i;

export function findForbiddenBiometricField(value: unknown, path = '$', depth = 0): string | null {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (DATA_URI_RE.test(value)) return `${path} (data URI)`;
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenBiometricField(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalized = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (FORBIDDEN_BIOMETRIC_KEYS.has(normalized)) {
        return `${path}.${k}`;
      }
      const hit = findForbiddenBiometricField(v, `${path}.${k}`, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function createEmptyConsentManifest(jobId: string, updatedAt = new Date().toISOString()): ConsentManifest {
  return {
    version: 1,
    jobId,
    updatedAt,
    biometricDataStored: false,
    entries: [],
  };
}
