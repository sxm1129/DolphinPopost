import { useEffect, useMemo, useRef, useState } from 'react';
import type { AnchorStrategy, GroupedModels, JobRecord, VoiceMode } from '../../../shared/types.ts';
import { api, buildModelOptions, type PlanWithMeta, withCacheBuster } from '../api.ts';
import { useJobDraft } from '../hooks/useJobDraft.ts';

interface Props {
  job: JobRecord;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
  registerBeforeLeave?: (fn: (() => Promise<boolean>) | null) => void;
}

const VIDEO_ACCEPT =
  '.mp4,.mov,.webm,.mkv,.m4v,video/mp4,video/quicktime,video/webm,video/x-matroska,video/x-m4v';
const AUDIO_ACCEPT =
  '.wav,.mp3,.m4a,.ogg,.flac,.aac,audio/wav,audio/mpeg,audio/mp4,audio/ogg,audio/flac,audio/aac';

export function Step1Inputs({ job, models, onJobUpdated, onError, registerBeforeLeave }: Props) {
  const videoRef = useRef<HTMLInputElement>(null);
  const personRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLInputElement>(null);
  const previewSeqRef = useRef(0);
  const jobIdRef = useRef(job.id);
  const refAudioIdRef = useRef<string | null>(null);

  const [uploading, setUploading] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [previewText, setPreviewText] = useState('最近大家发现了吗，咱身边换新能源家庭SUV的，好像是越来越多了！');
  const [previewResultUrl, setPreviewResultUrl] = useState<string | null>(null);

  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const personImage = job.assets?.find((a) => a.role === 'person_image');
  const refAudio = job.assets?.find((a) => a.role === 'ref_audio');
  const clonedPreviewAsset = job.assets?.find((a) => a.role === 'cloned_preview');
  const refAudioId = refAudio?.id ?? null;

  jobIdRef.current = job.id;
  refAudioIdRef.current = refAudioId;

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);

  const {
    draft,
    isDirty,
    savingDraft,
    setTextField,
    setModelField,
    setVideoResolution,
    setTrimRange,
    beginTrimDrag,
    endTrimDrag,
    onFieldFocus,
    onFieldBlur,
    commitImmediate,
    prepareForVideoReplace,
    resetTrimFromJob,
    resetTrimFromCurrentJob,
    flushDraft,
  } = useJobDraft({
    job,
    isLocked,
    onJobUpdated,
    onError,
  });

  useEffect(() => {
    if (!registerBeforeLeave) return;
    registerBeforeLeave(() => flushDraft());
    return () => registerBeforeLeave(null);
  }, [registerBeforeLeave, flushDraft]);

  const serverClonedAudioUrl = clonedPreviewAsset
    ? withCacheBuster(clonedPreviewAsset.url, clonedPreviewAsset.createdAt)
    : withCacheBuster(job.result?.clonedWavUrl, job.updatedAt);

  useEffect(() => {
    previewSeqRef.current += 1;
    setCloning(false);
    setPreviewResultUrl(null);
  }, [job.id, refAudioId]);

  useEffect(() => {
    setPreviewResultUrl(null);
  }, [serverClonedAudioUrl]);

  const effectiveClonedAudioUrl = previewResultUrl ?? serverClonedAudioUrl ?? null;

  const llmOptions = useMemo(() => buildModelOptions(models.llm, models.all), [models.llm, models.all]);
  const imageOptions = useMemo(() => buildModelOptions(models.image, models.all), [models.image, models.all]);
  const videoOptions = useMemo(() => buildModelOptions(models.video, models.all), [models.video, models.all]);
  const ttsOptions = useMemo(() => buildModelOptions(models.tts, models.all), [models.tts, models.all]);

  const handleUpload = async (role: 'ref_video' | 'person_image' | 'ref_audio', file: File | undefined) => {
    if (!file || isLocked || uploading || cloning || starting) return;
    setUploading(role);
    onError('');
    try {
      if (role === 'ref_video') {
        await prepareForVideoReplace();
      } else if (role === 'ref_audio') {
        previewSeqRef.current += 1;
        setPreviewResultUrl(null);
      }
      const res = await api.uploadAsset(job.id, role, file);
      if (res.job) {
        if (role === 'ref_video') {
          resetTrimFromJob(res.job);
        }
        onJobUpdated(res.job);
      }
    } catch (e) {
      if (role === 'ref_video') {
        resetTrimFromCurrentJob();
      }
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(null);
    }
  };

  const handleClonePreview = async () => {
    if (isLocked || cloning || uploading || starting || !refAudioId) return;
    const seq = ++previewSeqRef.current;
    const audioIdAtStart = refAudioId;
    const jobIdAtStart = job.id;
    setCloning(true);
    onError('');
    try {
      const flushed = await flushDraft();
      if (seq !== previewSeqRef.current || refAudioIdRef.current !== audioIdAtStart || jobIdRef.current !== jobIdAtStart) {
        return;
      }
      if (!flushed) return;
      const res = await api.previewVoiceClone(jobIdAtStart, {
        previewText,
        refAudioText: draft.refAudioText,
        ttsModel: draft.models.tts,
      });
      if (seq !== previewSeqRef.current || refAudioIdRef.current !== audioIdAtStart || jobIdRef.current !== jobIdAtStart) {
        return;
      }
      setPreviewResultUrl(res.url);
    } catch (e) {
      if (seq === previewSeqRef.current && refAudioIdRef.current === audioIdAtStart && jobIdRef.current === jobIdAtStart) {
        onError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setCloning(false);
      }
    }
  };

  const handleStartAnalyze = async () => {
    if (isLocked || starting || uploading || cloning) return;
    setStarting(true);
    onError('');
    try {
      const flushed = await flushDraft();
      if (!flushed) return;
      const res = await api.startAnalyze(job.id);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const maxDur = job.refVideoDurationSec && job.refVideoDurationSec > 0 ? job.refVideoDurationSec : 60;
  const minGap = maxDur >= 3 ? 3 : Math.max(0.5, Number((maxDur / 2).toFixed(1)));
  const startMax = Math.max(0, Number((maxDur - minGap).toFixed(1)));
  const clampedStart = Math.max(0, Math.min(draft.trimStartSec, startMax));
  const endMin = Math.min(maxDur, Number((clampedStart + minGap).toFixed(1)));
  const clampedEnd = Math.max(endMin, Math.min(draft.trimEndSec, maxDur));
  const clipSec = Math.max(0, clampedEnd - clampedStart);

  const planMeta = job.plan as PlanWithMeta | null;
  const maxClipSec = planMeta?.maxClipSec ?? 15;
  const exceedsMaxClip = clipSec > maxClipSec;
  const missingCloneAudio = job.voiceMode === 'clone_narration' && !refAudio;

  const uploadBusy = Boolean(uploading);
  const videoUploadDisabled = isLocked || uploadBusy || cloning || starting;
  const personUploadDisabled = isLocked || uploadBusy || cloning || starting;
  const audioUploadDisabled = isLocked || uploadBusy || cloning || starting;
  const personThumbSrc = personImage ? withCacheBuster(personImage.url, personImage.createdAt) : undefined;
  const refAudioSrc = refAudio ? withCacheBuster(refAudio.url, refAudio.createdAt) : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="wb-card">
        <div className="wb-card-title">
          <span>1. 上传爆款参考视频 &amp; 选择复刻区间</span>
          <div className="wb-row">
            {(savingDraft || isDirty) && (
              <span className="wb-badge wb-badge-muted">
                {savingDraft ? '保存中...' : '草稿待同步'}
              </span>
            )}
            {refVideo && <span className="wb-badge wb-badge-ok">已上传 · {refVideo.filename}</span>}
          </div>
        </div>
        <input
          ref={videoRef}
          type="file"
          accept={VIDEO_ACCEPT}
          disabled={videoUploadDisabled}
          style={{ display: 'none' }}
          onChange={(e) => {
            void handleUpload('ref_video', e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className={`wb-upload-box ${videoUploadDisabled ? 'disabled' : ''}`}
          disabled={videoUploadDisabled}
          onClick={() => videoRef.current?.click()}
        >
          <strong>
            {uploading === 'ref_video'
              ? '正在上传并探测时长...'
              : refVideo
                ? `点击替换：${refVideo.filename}`
                : '点击选择本地爆款参考视频 (MP4/MOV/WebM/MKV/M4V)'}
          </strong>
          <span className="wb-muted">
            {job.refVideoDurationSec
              ? `视频总长 ${job.refVideoDurationSec.toFixed(1)} 秒，单段复刻建议 ≤ ${maxClipSec} 秒（先截取 Hook 段快速验证）`
              : '支持任意抖音/小红书/TikTok 本地 MP4/MOV/WebM/MKV/M4V 视频，拆解与 OCR/ASR 全在本地免费完成'}
          </span>
        </button>

        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-trim-start">
              起始时间（秒）：{clampedStart.toFixed(1)}s
            </label>
            <input
              id="step1-trim-start"
              type="range"
              min={0}
              max={startMax}
              step={0.1}
              value={clampedStart}
              disabled={isLocked || uploadBusy || cloning || starting}
              onFocus={() => onFieldFocus('trimStartSec')}
              onBlur={() => {
                endTrimDrag();
                onFieldBlur('trimStartSec');
              }}
              onPointerDown={beginTrimDrag}
              onPointerUp={endTrimDrag}
              onPointerCancel={endTrimDrag}
              onTouchStart={beginTrimDrag}
              onTouchEnd={endTrimDrag}
              onTouchCancel={endTrimDrag}
              onChange={(e) => {
                const start = Math.max(0, Math.min(Number(e.target.value), startMax));
                const end = Math.min(maxDur, Math.max(Number((start + minGap).toFixed(1)), clampedEnd));
                setTrimRange(start, end);
              }}
            />
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-trim-end">
              结束时间（秒）：{clampedEnd.toFixed(1)}s（片段长 {clipSec.toFixed(1)}s）
            </label>
            <input
              id="step1-trim-end"
              type="range"
              min={endMin}
              max={maxDur}
              step={0.1}
              value={clampedEnd}
              disabled={isLocked || uploadBusy || cloning || starting}
              onFocus={() => onFieldFocus('trimEndSec')}
              onBlur={() => {
                endTrimDrag();
                onFieldBlur('trimEndSec');
              }}
              onPointerDown={beginTrimDrag}
              onPointerUp={endTrimDrag}
              onPointerCancel={endTrimDrag}
              onTouchStart={beginTrimDrag}
              onTouchEnd={endTrimDrag}
              onTouchCancel={endTrimDrag}
              onChange={(e) => {
                const end = Math.max(endMin, Math.min(Number(e.target.value), maxDur));
                setTrimRange(clampedStart, end);
              }}
            />
          </div>
        </div>

        {exceedsMaxClip ? (
          <div className="wb-alert-err" role="alert">
            当前选取片段长达 {clipSec.toFixed(1)}s，超过单段上限 {maxClipSec}s（超出无法进入付费生视频），请将区间缩短至 {maxClipSec}s 以内。
          </div>
        ) : (
          <div className="wb-muted">
            单段复刻时长提示：当前 {clipSec.toFixed(1)}s / 上限 ≤ {maxClipSec}s。
          </div>
        )}
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>2. 复刻新主题 &amp; 人物参考图</span>
          {personImage && <span className="wb-badge wb-badge-ok">已上传 · {personImage.filename}</span>}
        </div>
        <div className="wb-field">
          <label className="wb-label" htmlFor="step1-topic">
            改编新主题 / 产品卖点（将由 MaaS LLM 自动生成等字数卡点新文案）
          </label>
          <input
            id="step1-topic"
            className="wb-input"
            value={draft.topic}
            disabled={isLocked}
            onFocus={() => onFieldFocus('topic')}
            onBlur={() => onFieldBlur('topic')}
            onChange={(e) => setTextField('topic', e.target.value)}
            placeholder="例如：新能源家庭 SUV / 家用全自动咖啡机 / AI 智能眼镜"
          />
        </div>

        <div className="wb-grid-2">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              ref={personRef}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
              disabled={personUploadDisabled}
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('person_image', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className={`wb-upload-box ${personUploadDisabled ? 'disabled' : ''}`}
              disabled={personUploadDisabled}
              onClick={() => personRef.current?.click()}
            >
              <strong>
                {uploading === 'person_image'
                  ? '正在上传...'
                  : personImage
                    ? `人物图：${personImage.filename}`
                    : '上传出镜人物参考图（可选，PNG/JPG/WebP）'}
              </strong>
              <span className="wb-muted">用于生成室内定妆首帧，锁死人物长相与穿搭（不支持 SVG）</span>
            </button>
            {personThumbSrc && (
              <div className="wb-field">
                <span className="wb-label">人物参考图预览</span>
                <img className="wb-thumb-preview" src={personThumbSrc} alt="出镜人物参考图" />
              </div>
            )}
          </div>

          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-anchor-strategy">
              定妆照保真策略
            </label>
            <select
              id="step1-anchor-strategy"
              className="wb-select"
              value={job.anchorStrategy}
              disabled={isLocked}
              onChange={(e) => void commitImmediate({ anchorStrategy: e.target.value as AnchorStrategy })}
            >
              <option value="faithful_bg">高保真换背景（推荐：锁死五官/墨镜/服装）</option>
              <option value="creative">创意重绘（自由适配场景光影与造型）</option>
              <option value="raw_original">直接使用原图作首帧（跳过生图）</option>
            </select>
          </div>
        </div>
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>3. 参考声音上传 &amp; 实时克隆试听</span>
          {refAudio && <span className="wb-badge wb-badge-ok">已上传 · {refAudio.filename}</span>}
        </div>

        <div className="wb-grid-2">
          <div>
            <input
              ref={audioRef}
              type="file"
              accept={AUDIO_ACCEPT}
              disabled={audioUploadDisabled}
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('ref_audio', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className={`wb-upload-box ${audioUploadDisabled ? 'disabled' : ''}`}
              disabled={audioUploadDisabled}
              onClick={() => audioRef.current?.click()}
            >
              <strong>
                {uploading === 'ref_audio'
                  ? '正在上传...'
                  : cloning
                    ? '克隆试听中，暂不可替换干声'
                    : refAudio
                      ? `参考干声：${refAudio.filename}`
                      : '上传 5–15 秒参考人声 (WAV/MP3/M4A/OGG/FLAC/AAC)'}
              </strong>
              <span className="wb-muted">用于零样本声音克隆试听与克隆旁白配音</span>
            </button>
          </div>

          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-voice-mode">
              声音生效模式
            </label>
            <select
              id="step1-voice-mode"
              className="wb-select"
              value={job.voiceMode}
              disabled={isLocked}
              onChange={(e) => void commitImmediate({ voiceMode: e.target.value as VoiceMode })}
            >
              <option value="native_host">真人口播模式（视频模型原生音画同步）</option>
              <option value="clone_narration">克隆旁白模式（全程用克隆声音配音）</option>
            </select>
          </div>
        </div>

        {missingCloneAudio && (
          <div className="wb-alert-warn" role="status">
            已选择「克隆旁白模式」，必须先上传 5–15 秒参考人声文件，才可启动拆解与克隆配音。
          </div>
        )}

        {refAudio && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
            {refAudioSrc && (
              <div className="wb-field">
                <span className="wb-label">已上传参考干声回放</span>
                <audio controls src={refAudioSrc} style={{ width: '100%', height: 36 }} />
              </div>
            )}
            <div className="wb-field">
              <label className="wb-label" htmlFor="step1-ref-audio-text">
                参考干声对应的原话（可选，填写后走 prompt_audio + prompt_text 还原度更高）
              </label>
              <input
                id="step1-ref-audio-text"
                className="wb-input"
                value={draft.refAudioText}
                disabled={isLocked}
                onFocus={() => onFieldFocus('refAudioText')}
                onBlur={() => onFieldBlur('refAudioText')}
                onChange={(e) => setTextField('refAudioText', e.target.value)}
                placeholder="留空则直接用 ref_audio 零样本克隆"
              />
            </div>
            <div className="wb-row">
              <input
                className="wb-input"
                aria-label="克隆试听文本"
                style={{ flex: 1 }}
                value={previewText}
                disabled={isLocked || cloning}
                onChange={(e) => setPreviewText(e.target.value)}
                placeholder="输入试听文本"
              />
              <button
                type="button"
                className="wb-btn wb-btn-primary"
                onClick={() => void handleClonePreview()}
                disabled={cloning || isLocked || uploadBusy || starting}
              >
                {cloning ? '克隆中...' : '试听克隆效果'}
              </button>
            </div>
            {effectiveClonedAudioUrl && (
              <div className="wb-field">
                <span className="wb-label">克隆试听结果</span>
                <audio controls src={effectiveClonedAudioUrl} style={{ width: '100%', height: 36 }} />
              </div>
            )}
          </div>
        )}
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>4. 单任务模型与启动模式</span>
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-model-video">
              视频生成模型
            </label>
            <input
              id="step1-model-video"
              className="wb-input"
              list="step1-video-models"
              value={draft.models.video}
              disabled={isLocked}
              onFocus={() => onFieldFocus('models.video')}
              onBlur={() => onFieldBlur('models.video')}
              onChange={(e) => setModelField('video', e.target.value)}
              placeholder="从模型列表选择或输入视频模型 ID"
            />
            <datalist id="step1-video-models">
              {videoOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-video-resolution">
              视频分辨率
            </label>
            <select
              id="step1-video-resolution"
              className="wb-select"
              value={draft.models.videoResolution}
              disabled={isLocked}
              onChange={(e) =>
                setVideoResolution(e.target.value as JobRecord['models']['videoResolution'])
              }
            >
              <option value="480P">480P（快速低成本）</option>
              <option value="720P">720P（标准高清）</option>
              <option value="1080P">1080P（超清）</option>
            </select>
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-model-llm">
              剧本改编 LLM / VLM 模型
            </label>
            <input
              id="step1-model-llm"
              className="wb-input"
              list="step1-llm-models"
              value={draft.models.llm}
              disabled={isLocked}
              onFocus={() => onFieldFocus('models.llm')}
              onBlur={() => onFieldBlur('models.llm')}
              onChange={(e) => setModelField('llm', e.target.value)}
              placeholder="从模型列表选择或输入 LLM 模型 ID"
            />
            <datalist id="step1-llm-models">
              {llmOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-model-image">
              定妆照生图模型
            </label>
            <input
              id="step1-model-image"
              className="wb-input"
              list="step1-image-models"
              value={draft.models.image}
              disabled={isLocked}
              onFocus={() => onFieldFocus('models.image')}
              onBlur={() => onFieldBlur('models.image')}
              onChange={(e) => setModelField('image', e.target.value)}
              placeholder="从模型列表选择或输入生图模型 ID"
            />
            <datalist id="step1-image-models">
              {imageOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label" htmlFor="step1-model-tts">
              声音克隆 / TTS 模型
            </label>
            <input
              id="step1-model-tts"
              className="wb-input"
              list="step1-tts-models"
              value={draft.models.tts}
              disabled={isLocked}
              onFocus={() => onFieldFocus('models.tts')}
              onBlur={() => onFieldBlur('models.tts')}
              onChange={(e) => setModelField('tts', e.target.value)}
              placeholder="从模型列表选择或输入 TTS / 克隆模型 ID"
            />
            <datalist id="step1-tts-models">
              {ttsOptions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </div>
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
          <label className="wb-row" style={{ cursor: isLocked ? 'not-allowed' : 'pointer' }}>
            <input
              type="checkbox"
              checked={job.autoRun}
              disabled={isLocked}
              onChange={(e) => void commitImmediate({ autoRun: e.target.checked })}
            />
            <span className="wb-label">跳过人工确认，拆解后直接全自动生视频并渲染</span>
          </label>

          <button
            type="button"
            className="wb-btn wb-btn-primary"
            disabled={!refVideo || missingCloneAudio || exceedsMaxClip || isLocked || starting || uploadBusy || cloning}
            title={
              !refVideo
                ? '请先上传参考视频'
                : uploadBusy
                  ? '请等待素材上传完成后再启动'
                  : cloning
                    ? '请等待声音克隆试听完成后再启动'
                    : missingCloneAudio
                      ? '克隆旁白模式需要先上传参考人声文件'
                      : exceedsMaxClip
                        ? `单段上限为 ${maxClipSec}s，超出无法进入生视频，请缩短区间`
                        : undefined
            }
            onClick={() => void handleStartAnalyze()}
          >
            {starting ? '启动中...' : job.autoRun ? '一键全自动复刻' : '开始第一步：拆解与规划'}
          </button>
        </div>
      </div>
    </div>
  );
}
