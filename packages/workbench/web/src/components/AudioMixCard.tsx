import { useId, useRef } from 'react';
import type { AudioMixMode, ReplicationRecipe } from '../../../shared/recipe.ts';
import type { JobAsset, WorkbenchPublicConfig } from '../../../shared/types.ts';
import './ScenarioLauncher.css';

interface Props {
  recipe: ReplicationRecipe;
  assets: JobAsset[];
  config: WorkbenchPublicConfig | null;
  disabled?: boolean;
  uploadingBgm?: boolean;
  onChange: (next: ReplicationRecipe) => void;
  onUploadBgm?: (file: File) => void;
  onDeleteAsset?: (assetId: string) => void;
}

const AUDIO_MODES: ReadonlyArray<{ value: AudioMixMode; label: string; hint: string }> = [
  { value: 'keep_original', label: '保留原声', hint: '直通原视频音轨，零音频分离' },
  { value: 'replace_voice_keep_bgm', label: '换人声 · 保原 BGM', hint: '分离人声与背景乐，混入新配音并自动闪避' },
  { value: 'full_narration_replace', label: '全量替换配音', hint: '仅使用新生成配音/克隆旁白（可选叠加新 BGM）' },
  { value: 'custom_bgm', label: '配音 + 自定义 BGM', hint: '上传自有背景音乐并与新配音无损混音' },
];

const SEPARATION_ENGINES: ReadonlyArray<{ value: ReplicationRecipe['audioMix']['separationEngine']; label: string }> = [
  { value: 'auto', label: '自动探测（优先本地 Demucs，缺失降级 FFmpeg 闪避）' },
  { value: 'local_demucs', label: '本地 Demucs 精分离（零费用）' },
  { value: 'ffmpeg_duck', label: 'FFmpeg 侧链闪避降级（零额外依赖）' },
  { value: 'off', label: '关闭分离' },
];

const AUDIO_ACCEPT = '.wav,.mp3,.m4a,.ogg,.flac,.aac,audio/*';

export function AudioMixCard({
  recipe,
  assets,
  config,
  disabled = false,
  uploadingBgm = false,
  onChange,
  onUploadBgm,
  onDeleteAsset,
}: Props) {
  const baseId = useId();
  const bgmInputRef = useRef<HTMLInputElement | null>(null);
  const { audioMix } = recipe;
  const hasLocalSep = Boolean(config?.tools.audioSep);
  const sepBadgeLabel = config === null ? '检测中…' : hasLocalSep ? '本地精分离就绪' : 'FFmpeg 侧链闪避降级';
  const customBgm = audioMix.customBgmAssetId
    ? assets.find((a) => a.id === audioMix.customBgmAssetId && a.role === 'bgm_audio')
    : undefined;

  const updateAudio = (patch: Partial<ReplicationRecipe['audioMix']>) => {
    const nextAudio = {
      ...recipe.audioMix,
      ...patch,
    };
    if (patch.mode === 'keep_original' || patch.mode === 'replace_voice_keep_bgm') {
      delete nextAudio.customBgmAssetId;
    }
    onChange({
      ...recipe,
      audioMix: nextAudio,
    });
  };

  return (
    <section className="wb-card" aria-label="声音与背景乐混音" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong>声音与背景乐混音</strong>
        <span className={`wb-badge ${hasLocalSep ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
          {sepBadgeLabel}
        </span>
      </div>

      <div className="wb-grid-2" style={{ gap: 10 }}>
        <div className="wb-field">
          <label htmlFor={`${baseId}-mode`}>音轨策略</label>
          <select
            id={`${baseId}-mode`}
            name="audioMixMode"
            className="wb-select"
            value={audioMix.mode}
            disabled={disabled}
            onChange={(e) => updateAudio({ mode: e.target.value as AudioMixMode })}
          >
            {AUDIO_MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
          <span className="wb-muted" style={{ fontSize: 12 }}>
            {AUDIO_MODES.find((m) => m.value === audioMix.mode)?.hint}
          </span>
        </div>

        {audioMix.mode === 'replace_voice_keep_bgm' && (
          <div className="wb-field">
            <label htmlFor={`${baseId}-engine`}>分离引擎</label>
            <select
              id={`${baseId}-engine`}
              name="separationEngine"
              className="wb-select"
              value={audioMix.separationEngine}
              disabled={disabled}
              onChange={(e) =>
                updateAudio({
                  separationEngine: e.target.value as ReplicationRecipe['audioMix']['separationEngine'],
                })
              }
            >
              {SEPARATION_ENGINES.map((eng) => (
                <option key={eng.value} value={eng.value}>
                  {eng.label}
                </option>
              ))}
            </select>
            {config !== null && !hasLocalSep && audioMix.separationEngine !== 'off' && (
              <span className="wb-muted" style={{ fontSize: 12 }}>
                未检测到 popost-audio venv 或 POPOST_AUDIO_SEP_CMD，运行时将自动采用 FFmpeg 闪避保留底音。
              </span>
            )}
          </div>
        )}
      </div>

      {audioMix.mode !== 'keep_original' && (
        <div className="wb-grid-2" style={{ gap: 10, alignItems: 'end' }}>
          <div className="wb-field">
            <label htmlFor={`${baseId}-gain`}>
              背景乐音量：{audioMix.bgmGainDb > 0 ? `+${audioMix.bgmGainDb}` : audioMix.bgmGainDb} dB
            </label>
            <input
              id={`${baseId}-gain`}
              name="bgmGainDb"
              type="range"
              min={-24}
              max={6}
              step={1}
              value={audioMix.bgmGainDb}
              disabled={disabled}
              onChange={(e) => updateAudio({ bgmGainDb: Number(e.target.value) })}
            />
          </div>

          <div className="wb-field">
            <label htmlFor={`${baseId}-lipsync`}>口型同步策略</label>
            <select
              id={`${baseId}-lipsync`}
              name="lipSyncMode"
              className="wb-select"
              value={audioMix.lipSyncMode}
              disabled={disabled}
              onChange={(e) =>
                updateAudio({ lipSyncMode: e.target.value as 'auto' | 'off' })
              }
            >
              <option value="auto">探测原片编辑模型能力（仅提示，不驱动口型）</option>
              <option value="off">关闭（仅叠混新配音与 BGM）</option>
            </select>
          </div>
        </div>
      )}

      {(audioMix.mode === 'custom_bgm' || audioMix.mode === 'full_narration_replace') && onUploadBgm && (
        <div className="wb-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            ref={bgmInputRef}
            id={`${baseId}-bgm-file`}
            name="customBgmFile"
            type="file"
            accept={AUDIO_ACCEPT}
            style={{ display: 'none' }}
            disabled={disabled || uploadingBgm}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) onUploadBgm(file);
            }}
          />
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={disabled || uploadingBgm}
            onClick={() => bgmInputRef.current?.click()}
          >
            {uploadingBgm ? '上传 BGM 中...' : customBgm ? '更换自定义 BGM' : '+ 上传自定义 BGM'}
          </button>
          {customBgm && (
            <span className="wb-badge wb-badge-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {customBgm.filename}
              {onDeleteAsset && (
                <button
                  type="button"
                  aria-label={`移除背景乐 ${customBgm.filename}`}
                  className="wb-alert-close"
                  disabled={disabled || uploadingBgm}
                  onClick={() => onDeleteAsset(customBgm.id)}
                >
                  ×
                </button>
              )}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
