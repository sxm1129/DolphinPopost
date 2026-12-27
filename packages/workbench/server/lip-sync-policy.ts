export type LipSyncDecision = 'direct_voiceover' | 'audio_driven_edit' | 'prompt_user_choice';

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
        message: '检测到正面口播镜头，且当前模型支持 reference_audios 音驱口型；当前工作台先按配音与原 BGM 分离混音（若需严格口型贴合，可在外部或后续阶段接入目标配音音轨驱动）。',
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
