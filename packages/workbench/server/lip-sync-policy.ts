export type LipSyncDecision = 'direct_voiceover' | 'audio_driven_edit' | 'prompt_user_choice';

/**
 * Returns false when env overrides force incompatible or custom upload field names
 * (e.g. MAAS_VIDEO_REF_IMAGES_FIELD=first_frame_image or non-standard audio field),
 * so audio-driven edit degrades byte-for-byte back to audio: false without audios.
 */
export function supportsAudioDrivenFieldGuards(env: NodeJS.ProcessEnv = process.env): boolean {
  const refImagesField = (env.MAAS_VIDEO_REF_IMAGES_FIELD || 'reference_images').trim();
  const refAudiosField = (env.MAAS_VIDEO_REF_AUDIOS_FIELD || 'reference_audios').trim();
  return refImagesField !== 'first_frame_image' && refAudiosField === 'reference_audios';
}

export interface ShotLipSyncRoute {
  shotIndex: number;
  speakingOnCamera: boolean;
  decision: LipSyncDecision;
  message: string;
}

/**
 * Inspects a gateway /v1/video/integration-profile response to determine whether
 * reference_audios is natively supported for audio-driven lip-sync video editing.
 */
export function supportsReferenceAudiosFromProfile(profile: Record<string, unknown> | null | undefined): boolean {
  if (!profile || typeof profile !== 'object') return false;
  const limits = profile.media_limits;
  if (limits && typeof limits === 'object' && !Array.isArray(limits)) {
    const maxAudios = (limits as Record<string, unknown>).max_audios;
    if (typeof maxAudios === 'number' && maxAudios <= 0) return false;
  }
  const scenarios = profile.scenarios;
  if (!Array.isArray(scenarios) || scenarios.length === 0) return false;
  return scenarios.some((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const s = raw as Record<string, unknown>;
    const req = Array.isArray(s.required_fields) ? s.required_fields : [];
    const opt = Array.isArray(s.optional_fields) ? s.optional_fields : [];
    const forb = Array.isArray(s.forbidden_fields) ? s.forbidden_fields : [];
    const acceptsAudio = req.includes('reference_audios') || opt.includes('reference_audios');
    const acceptsVideo = req.includes('reference_videos') || opt.includes('reference_videos');
    return acceptsAudio && acceptsVideo && !forb.includes('reference_audios') && !forb.includes('reference_videos');
  });
}

/**
 * 3-way adaptive routing for replacing narration on videos that may contain on-camera speech:
 * - Off-camera / product / B-roll shots -> direct voiceover mix (0 extra video fee)
 * - On-camera speech + gateway supports reference_audios -> audio-driven edit
 * - On-camera speech + gateway lacks reference_audios -> prompt user (keep original / AI reshoot / voiceover overlay)
 */
export function evaluateLipSyncRoutes(params: {
  shots: ReadonlyArray<{ speakingOnCamera?: boolean }>;
  lipSyncMode: 'auto' | 'off';
  supportsReferenceAudios: boolean;
}): ShotLipSyncRoute[] {
  const { shots, lipSyncMode, supportsReferenceAudios } = params;
  return shots.map((shot, shotIndex) => {
    const speaking = Boolean(shot.speakingOnCamera);
    if (!speaking || lipSyncMode === 'off') {
      return {
        shotIndex,
        speakingOnCamera: speaking,
        decision: 'direct_voiceover',
        message: speaking ? '已关闭口型同步，按纯配音叠混原 BGM。' : '非正面口播镜头，直接混音配音与原 BGM（零额外口型费）。',
      };
    }
    if (supportsReferenceAudios) {
      return {
        shotIndex,
        speakingOnCamera: true,
        decision: 'audio_driven_edit',
        message: '检测到正面口播镜头，且当前模型支持 reference_audios 音驱口型；可先合成并试听目标配音（inputs/dub-target.wav），再经预检传入 edit.audios 驱动口型。',
      };
    }
    return {
      shotIndex,
      speakingOnCamera: true,
      decision: 'prompt_user_choice',
      message: '检测到正面口播镜头，当前模型不支持 reference_audios 口型驱动；建议保留该镜原声、切为 AI 重拍或知情叠加配音。',
    };
  });
}

/**
 * Resolves the job-level lip-sync decision across source_edit shots and editShotSpans.
 * Only activates 'audio_driven_edit' when clone_narration + voice replace + lipSyncMode='auto'
 * + non-empty beats + on-camera speaking shot + gateway supports reference_audios + field guards pass.
 */
export function resolveJobLipSyncRoute(params: {
  anchorStrategy: string;
  voiceMode: string;
  audioMixMode?: string | null;
  lipSyncMode?: 'auto' | 'off' | null;
  beats?: ReadonlyArray<{ newText: string }>;
  shots?: ReadonlyArray<{ speakingOnCamera?: boolean }>;
  editShotSpans?: ReadonlyArray<{ speakingOnCamera?: boolean }>;
  supportsReferenceAudios: boolean;
  env?: NodeJS.ProcessEnv;
}): LipSyncDecision {
  const {
    anchorStrategy,
    voiceMode,
    audioMixMode,
    lipSyncMode,
    beats,
    shots,
    editShotSpans,
    supportsReferenceAudios,
    env = process.env,
  } = params;
  const hasVoiceReplace = Boolean(
    anchorStrategy === 'source_edit' &&
      voiceMode === 'clone_narration' &&
      audioMixMode &&
      audioMixMode !== 'keep_original',
  );
  const hasText = Boolean(beats?.some((b) => b.newText.trim().length > 0));
  if (!hasVoiceReplace || !hasText) return 'direct_voiceover';

  const effectiveShots: ReadonlyArray<{ speakingOnCamera?: boolean }> =
    editShotSpans && editShotSpans.length > 0
      ? editShotSpans
      : shots && shots.length > 0
        ? shots
        : [];
  const routes = evaluateLipSyncRoutes({
    shots: effectiveShots,
    lipSyncMode: lipSyncMode === 'off' ? 'off' : 'auto',
    supportsReferenceAudios: supportsReferenceAudios && supportsAudioDrivenFieldGuards(env),
  });
  if (routes.some((r) => r.decision === 'audio_driven_edit')) return 'audio_driven_edit';
  if (routes.some((r) => r.decision === 'prompt_user_choice')) return 'prompt_user_choice';
  return 'direct_voiceover';
}
