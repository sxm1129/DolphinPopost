import { useRef, useState } from 'react';
import type { AnchorStrategy, GroupedModels, JobRecord, VoiceMode } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  job: JobRecord;
  models: GroupedModels;
  onJobUpdated: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

export function Step1Inputs({ job, models, onJobUpdated, onError }: Props) {
  const videoRef = useRef<HTMLInputElement>(null);
  const personRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLInputElement>(null);

  const [uploading, setUploading] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [previewText, setPreviewText] = useState('最近大家发现了吗，咱身边换新能源家庭SUV的，好像是越来越多了！');
  const [clonedAudioUrl, setClonedAudioUrl] = useState<string | null>(job.result?.clonedWavUrl ?? null);

  const refVideo = job.assets?.find((a) => a.role === 'ref_video');
  const personImage = job.assets?.find((a) => a.role === 'person_image');
  const refAudio = job.assets?.find((a) => a.role === 'ref_audio');

  const isLocked = ['queued', 'analyzing', 'generating', 'rendering'].includes(job.status);

  const handleUpload = async (role: 'ref_video' | 'person_image' | 'ref_audio', file: File | undefined) => {
    if (!file) return;
    setUploading(role);
    onError('');
    try {
      const res = await api.uploadAsset(job.id, role, file);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(null);
    }
  };

  const patchField = async (patch: Parameters<typeof api.updateJob>[1]) => {
    try {
      const res = await api.updateJob(job.id, patch);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleClonePreview = async () => {
    setCloning(true);
    onError('');
    try {
      const res = await api.previewVoiceClone(job.id, {
        previewText,
        refAudioText: job.refAudioText,
        ttsModel: job.models.tts,
      });
      setClonedAudioUrl(res.url);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setCloning(false);
    }
  };

  const handleStartAnalyze = async () => {
    setStarting(true);
    onError('');
    try {
      const res = await api.startAnalyze(job.id);
      if (res.job) onJobUpdated(res.job);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const maxDur = job.refVideoDurationSec ?? 60;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="wb-card">
        <div className="wb-card-title">
          <span>1. 上传爆款参考视频 &amp; 选择复刻区间</span>
          {refVideo && <span className="wb-badge wb-badge-ok">已上传 · {refVideo.filename}</span>}
        </div>
        <input
          ref={videoRef}
          type="file"
          accept="video/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            void handleUpload('ref_video', e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <div className="wb-upload-box" onClick={() => !isLocked && videoRef.current?.click()}>
          <strong>{uploading === 'ref_video' ? '正在上传并探测时长...' : refVideo ? `点击替换：${refVideo.filename}` : '点击选择本地爆款参考视频 (MP4/MOV)'}</strong>
          <span className="wb-muted">
            {job.refVideoDurationSec
              ? `视频总长 ${job.refVideoDurationSec.toFixed(1)} 秒，建议先截取前 10–15 秒 Hook 段快速验证`
              : '支持任意抖音/小红书/TikTok 本地 MP4 视频，拆解与 OCR/ASR 全在本地免费完成'}
          </span>
        </div>

        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label">起始时间（秒）：{job.trimStartSec.toFixed(1)}s</label>
            <input
              type="range"
              min={0}
              max={Math.max(0, maxDur - 3)}
              step={0.5}
              value={job.trimStartSec}
              disabled={isLocked}
              onChange={(e) => {
                const start = Number(e.target.value);
                const end = Math.max(start + 3, job.trimEndSec);
                void patchField({ trimStartSec: start, trimEndSec: end });
              }}
            />
          </div>
          <div className="wb-field">
            <label className="wb-label">结束时间（秒）：{job.trimEndSec.toFixed(1)}s（片段长 {(job.trimEndSec - job.trimStartSec).toFixed(1)}s）</label>
            <input
              type="range"
              min={Math.min(maxDur, job.trimStartSec + 3)}
              max={maxDur}
              step={0.5}
              value={Math.min(job.trimEndSec, maxDur)}
              disabled={isLocked}
              onChange={(e) => void patchField({ trimEndSec: Number(e.target.value) })}
            />
          </div>
        </div>
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>2. 复刻新主题 &amp; 人物参考图</span>
          {personImage && <span className="wb-badge wb-badge-ok">已上传 · {personImage.filename}</span>}
        </div>
        <div className="wb-field">
          <label className="wb-label">改编新主题 / 产品卖点（将由 MaaS LLM 自动生成等字数卡点新文案）</label>
          <input
            className="wb-input"
            value={job.topic}
            disabled={isLocked}
            onChange={(e) => onJobUpdated({ ...job, topic: e.target.value })}
            onBlur={(e) => void patchField({ topic: e.target.value, title: e.target.value || job.title })}
            placeholder="例如：新能源家庭 SUV / 家用全自动咖啡机 / AI 智能眼镜"
          />
        </div>

        <div className="wb-grid-2">
          <div>
            <input
              ref={personRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('person_image', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <div className="wb-upload-box" onClick={() => !isLocked && personRef.current?.click()}>
              <strong>{uploading === 'person_image' ? '正在上传...' : personImage ? `人物图：${personImage.filename}` : '上传出镜人物参考图（可选）'}</strong>
              <span className="wb-muted">用于生成室内定妆首帧，锁死人物长相与穿搭</span>
            </div>
          </div>

          <div className="wb-field">
            <label className="wb-label">定妆照保真策略</label>
            <select
              className="wb-select"
              value={job.anchorStrategy}
              disabled={isLocked}
              onChange={(e) => void patchField({ anchorStrategy: e.target.value as AnchorStrategy })}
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
              accept="audio/*"
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleUpload('ref_audio', e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <div className="wb-upload-box" onClick={() => !isLocked && audioRef.current?.click()}>
              <strong>{uploading === 'ref_audio' ? '正在上传...' : refAudio ? `参考干声：${refAudio.filename}` : '上传 5–15 秒参考人声 (WAV/MP3)'}</strong>
              <span className="wb-muted">用于零样本声音克隆试听与克隆旁白配音</span>
            </div>
          </div>

          <div className="wb-field">
            <label className="wb-label">声音生效模式</label>
            <select
              className="wb-select"
              value={job.voiceMode}
              disabled={isLocked}
              onChange={(e) => void patchField({ voiceMode: e.target.value as VoiceMode })}
            >
              <option value="native_host">真人口播模式（视频模型原生音画同步）</option>
              <option value="clone_narration">克隆旁白模式（全程用克隆声音配音）</option>
            </select>
          </div>
        </div>

        {refAudio && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
            <div className="wb-field">
              <label className="wb-label">参考干声对应的原话（可选，填写后走 prompt_audio + prompt_text 还原度更高）</label>
              <input
                className="wb-input"
                value={job.refAudioText}
                disabled={isLocked}
                onChange={(e) => onJobUpdated({ ...job, refAudioText: e.target.value })}
                onBlur={(e) => void patchField({ refAudioText: e.target.value })}
                placeholder="留空则直接用 ref_audio 零样本克隆"
              />
            </div>
            <div className="wb-row">
              <input
                className="wb-input"
                style={{ flex: 1 }}
                value={previewText}
                onChange={(e) => setPreviewText(e.target.value)}
                placeholder="输入试听文本"
              />
              <button className="wb-btn wb-btn-primary" onClick={handleClonePreview} disabled={cloning}>
                {cloning ? '克隆中...' : '试听克隆效果'}
              </button>
            </div>
            {clonedAudioUrl && (
              <audio controls src={clonedAudioUrl} style={{ width: '100%', height: 36 }} />
            )}
          </div>
        )}
      </div>

      <div className="wb-card">
        <div className="wb-card-title">
          <span>4. 模型与启动模式</span>
        </div>
        <div className="wb-grid-2">
          <div className="wb-field">
            <label className="wb-label">视频生成模型</label>
            <input
              className="wb-input"
              list="step1-video-models"
              value={job.models.video}
              disabled={isLocked}
              onChange={(e) => onJobUpdated({ ...job, models: { ...job.models, video: e.target.value } })}
              onBlur={(e) => void patchField({ models: { ...job.models, video: e.target.value } })}
              placeholder="从模型列表选择或输入视频模型 ID"
            />
            <datalist id="step1-video-models">
              {models.video.map((m) => <option key={m} value={m} />)}
            </datalist>
          </div>
          <div className="wb-field">
            <label className="wb-label">视频分辨率</label>
            <select
              className="wb-select"
              value={job.models.videoResolution}
              disabled={isLocked}
              onChange={(e) =>
                void patchField({
                  models: { ...job.models, videoResolution: e.target.value as JobRecord['models']['videoResolution'] },
                })
              }
            >
              <option value="480P">480P（快速低成本）</option>
              <option value="720P">720P（标准高清）</option>
              <option value="1080P">1080P（超清）</option>
            </select>
          </div>
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
          <label className="wb-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={job.autoRun}
              disabled={isLocked}
              onChange={(e) => void patchField({ autoRun: e.target.checked })}
            />
            <span className="wb-label">跳过人工确认，拆解后直接全自动生视频并渲染</span>
          </label>

          <button
            className="wb-btn wb-btn-primary"
            disabled={!refVideo || isLocked || starting}
            onClick={handleStartAnalyze}
          >
            {starting ? '启动中...' : job.autoRun ? '一键全自动复刻' : '第一步：拆解视频 & 生成脚本定妆照'}
          </button>
        </div>
      </div>
    </div>
  );
}
