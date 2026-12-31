import { useRef, useState } from 'react';
import type { ScenarioPreset } from '../../../shared/recipe.ts';
import type { JobRecord, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import {
  EDIT_RESET_WARNING,
  hasJobAnchorAsset,
  hasJobDeliverables,
  type useJobDraft,
} from '../hooks/useJobDraft.ts';
import {
  type Step1TrimBounds,
  type Step1UploadRole,
  VIDEO_ACCEPT,
} from './step1-helpers.ts';
import { Step1LinkImportBox } from './Step1LinkImportBox.tsx';
import type { Step1UploadDropHandlers } from './useStep1Uploads.ts';

type JobDraftResult = ReturnType<typeof useJobDraft>;
type JobAsset = NonNullable<JobRecord['assets']>[number];

export interface Step1SourceCardProps {
  job: JobRecord;
  activeScenarioPreset: ScenarioPreset | undefined;
  sourceEdit: boolean;
  refVideo: JobAsset | undefined;
  savingDraft: boolean;
  isDirty: boolean;
  trimPendingConfirm: boolean;
  uploading: string | null;
  uploadProgress: number;
  dragOverRole: Step1UploadRole | null;
  videoUploadDisabled: boolean;
  controlsDisabled: boolean;
  trimBounds: Step1TrimBounds;
  maxClipSec: number;
  maxTotalSec: number;
  editRangeInvalid: boolean;
  editError: string | null;
  exceedsMaxClip: boolean;
  willAutoSegment: boolean;
  config: WorkbenchPublicConfig | null;
  onUpload: (role: Step1UploadRole, file: File | undefined) => Promise<void>;
  onCancelUpload: () => void;
  uploadDropHandlers: (role: Step1UploadRole, disabled: boolean) => Step1UploadDropHandlers;
  onFieldFocus: JobDraftResult['onFieldFocus'];
  onFieldBlur: JobDraftResult['onFieldBlur'];
  setTrimRange: JobDraftResult['setTrimRange'];
  beginTrimDrag: JobDraftResult['beginTrimDrag'];
  endTrimDrag: JobDraftResult['endTrimDrag'];
  onResetTrim: () => void;
  onConfirmApplyTrim: () => Promise<void>;
  onJobUpdated?: (job: JobRecord) => void;
  onBeforeVideoImport?: () => Promise<boolean>;
  onVideoImported?: (job: JobRecord) => void;
  onLinkBusyChange?: (busy: boolean) => void;
  onApplyReferenceText?: (text: string) => void;
  onError: (msg: string) => void;
}

export function Step1SourceCard({
  job,
  activeScenarioPreset,
  sourceEdit,
  refVideo,
  savingDraft,
  isDirty,
  trimPendingConfirm,
  uploading,
  uploadProgress,
  dragOverRole,
  videoUploadDisabled,
  controlsDisabled,
  trimBounds,
  maxClipSec,
  maxTotalSec,
  editRangeInvalid,
  editError,
  exceedsMaxClip,
  willAutoSegment,
  config,
  onUpload,
  onCancelUpload,
  uploadDropHandlers,
  onFieldFocus,
  onFieldBlur,
  setTrimRange,
  beginTrimDrag,
  endTrimDrag,
  onResetTrim,
  onConfirmApplyTrim,
  onJobUpdated,
  onBeforeVideoImport,
  onVideoImported,
  onLinkBusyChange,
  onApplyReferenceText,
  onError,
}: Step1SourceCardProps) {
  const videoRef = useRef<HTMLInputElement>(null);
  const trimPlayer = useRef<HTMLVideoElement>(null);
  const [trimNumDrafts, setTrimNumDrafts] = useState<{ start?: string; end?: string }>({});

  const { maxDur, isShortVideo, minGap, startMax, clampedStart, endMin, clampedEnd, clipSec } =
    trimBounds;

  const setStartFromPlayer = () => {
    const t = trimPlayer.current?.currentTime;
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    const start = Math.max(0, Math.min(Number(t.toFixed(1)), startMax));
    const end = Math.min(maxDur, Math.max(Number((start + minGap).toFixed(1)), clampedEnd));
    setTrimRange(start, end);
  };
  const setEndFromPlayer = () => {
    const t = trimPlayer.current?.currentTime;
    if (typeof t !== 'number' || !Number.isFinite(t)) return;
    const end = Math.max(endMin, Math.min(Number(t.toFixed(1)), maxDur));
    setTrimRange(clampedStart, end);
  };
  const seekTrim = (time: number) => {
    const player = trimPlayer.current;
    if (!player) return;
    player.pause();
    player.currentTime = time;
  };

  return (
    <div className="wb-card">
      <div className="wb-card-title">
        <span>
          {activeScenarioPreset === 'overseas_dub'
            ? '1. 上传原视频 & 选择翻译换声区间'
            : sourceEdit
              ? '1. 上传原视频，选择编辑区间'
              : '1. 上传爆款参考视频 & 选择复刻区间'}
        </span>
        <div className="wb-row">
          {(savingDraft || isDirty) && (
            <span className="wb-badge wb-badge-muted">
              {savingDraft ? '保存中...' : trimPendingConfirm ? '裁切待确认' : '草稿待同步'}
            </span>
          )}
          {refVideo && <span className="wb-badge wb-badge-ok">已上传 · {refVideo.filename}</span>}
        </div>
      </div>
      {config && (!config.hasApiKey || !config.baseUrl) && (
        <span className="wb-muted">可先本地拆解。生成前请在右上角配置模型与密钥。</span>
      )}
      <input
        id="step1-upload-video"
        name="refVideoFile"
        ref={videoRef}
        type="file"
        accept={VIDEO_ACCEPT}
        disabled={videoUploadDisabled}
        style={{ display: 'none' }}
        onChange={(e) => {
          void onUpload('ref_video', e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        className={`wb-upload-box${videoUploadDisabled ? ' disabled' : ''}${dragOverRole === 'ref_video' ? ' wb-upload-dragover' : ''}`}
        disabled={videoUploadDisabled}
        {...uploadDropHandlers('ref_video', videoUploadDisabled)}
        onClick={() => videoRef.current?.click()}
      >
        <strong>
          {uploading === 'ref_video'
            ? `正在上传参考视频 (${uploadProgress}%)...`
            : refVideo
              ? `点击替换：${refVideo.filename}`
              : sourceEdit
                ? '点击或拖拽选择要编辑的原视频 (MP4/MOV/WebM/MKV/M4V，≤ 500 MB)'
                : '点击或拖拽选择本地爆款参考视频 (MP4/MOV/WebM/MKV/M4V，≤ 500 MB)'}
        </strong>
        <span className="wb-muted">
          {job.refVideoDurationSec
            ? `视频总长 ${job.refVideoDurationSec.toFixed(1)} 秒，单段 ≤ ${maxClipSec} 秒，成片上限 ${maxTotalSec} 秒`
            : sourceEdit
              ? job.recipe
                ? '支持 4–60 秒原视频编辑（超过 15 秒在步骤②自动分段），保留原声与背景，本地预分析免费'
                : '支持 4–15 秒原视频整段直编，保留原声与背景，本地预分析免费'
              : '支持本地拆解与字幕/口播识别，全在本地免费完成，确认方案与费用后再生成'}
        </span>
      </button>

      {uploading && (
        <div className="wb-row" style={{ gap: 10 }}>
          <div className="wb-progress-track" style={{ flex: 1 }} aria-label="上传进度">
            <div className="wb-progress-fill" style={{ width: `${uploadProgress}%` }} />
          </div>
          <span
            className="wb-muted"
            style={{ fontFamily: 'var(--font-mono)', minWidth: 38, textAlign: 'right' }}
          >
            {uploading === 'ref_video' && uploadProgress === 100
              ? '校验视频中…'
              : uploadProgress + '%'}
          </span>
          <button type="button" className="wb-btn wb-btn-sm wb-btn-danger" onClick={onCancelUpload}>
            取消上传
          </button>
        </div>
      )}

      {!sourceEdit && (
        <Step1LinkImportBox
          jobId={job.id}
          popostLink={config?.popostLink}
          disabled={videoUploadDisabled}
          onJobUpdated={onJobUpdated}
          onBeforeVideoImport={onBeforeVideoImport}
          onVideoImported={onVideoImported}
          onBusyChange={onLinkBusyChange}
          onApplyReferenceText={onApplyReferenceText}
          onError={onError}
        />
      )}

      {refVideo && (
        <>
          <div className="wb-trim-player">
            <video
              key={refVideo.id}
              ref={trimPlayer}
              controls
              playsInline
              preload="metadata"
              aria-label="裁切区间预览"
              src={withCacheBuster(refVideo.url, refVideo.createdAt)}
              onLoadedMetadata={(e) => {
                e.currentTarget.currentTime = clampedStart;
              }}
              onPlay={(e) => {
                const player = e.currentTarget;
                if (player.currentTime < clampedStart || player.currentTime >= clampedEnd) {
                  player.currentTime = clampedStart;
                }
              }}
              onTimeUpdate={(e) => {
                const player = e.currentTarget;
                if (!player.paused && player.currentTime >= clampedEnd) player.pause();
              }}
            />
            <div className="wb-row">
              <strong>
                {clampedStart.toFixed(1)} – {clampedEnd.toFixed(1)} 秒
              </strong>
              <span className="wb-muted">
                原片 {job.refVideoDurationSec?.toFixed(1) ?? '未知'} 秒
              </span>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => {
                  seekTrim(clampedStart);
                  void trimPlayer.current
                    ?.play()
                    .catch(() => onError('浏览器无法播放该片段，请使用兼容的 MP4 文件。'));
                }}
              >
                预览选段
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={controlsDisabled}
                onClick={setStartFromPlayer}
              >
                设为起点
              </button>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={controlsDisabled}
                onClick={setEndFromPlayer}
              >
                设为终点
              </button>
              {!!job.refVideoDurationSec && maxDur <= maxTotalSec && (
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  disabled={controlsDisabled}
                  onClick={() => {
                    setTrimRange(0, maxDur);
                    seekTrim(0);
                  }}
                >
                  选择整段
                </button>
              )}
            </div>
          </div>
          <div className="wb-grid-2">
            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                <label className="wb-label" htmlFor="step1-trim-start">
                  起始时间（秒）
                </label>
                <input
                  id="step1-trim-start-num"
                  name="trimStartSecNum"
                  type="number"
                  className="wb-input wb-trim-num"
                  aria-label="起始时间数值"
                  min={0}
                  max={startMax}
                  step={0.1}
                  value={trimNumDrafts.start ?? String(Number(clampedStart.toFixed(1)))}
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('trimStartSec')}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setTrimNumDrafts((prev) => ({ ...prev, start: raw }));
                  }}
                  onBlur={(e) => {
                    const hadDraft = trimNumDrafts.start !== undefined;
                    const raw = e.target.value;
                    setTrimNumDrafts((prev) => ({ ...prev, start: undefined }));
                    if (hadDraft && raw.trim() !== '') {
                      const val = Number(raw);
                      if (Number.isFinite(val)) {
                        const start = Math.max(0, Math.min(val, startMax));
                        const end = Math.min(
                          maxDur,
                          Math.max(Number((start + minGap).toFixed(1)), clampedEnd),
                        );
                        if (
                          Math.abs(start - clampedStart) > 0.001 ||
                          Math.abs(end - clampedEnd) > 0.001
                        ) {
                          setTrimRange(start, end);
                        }
                      }
                    }
                    onFieldBlur('trimStartSec');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
              <input
                id="step1-trim-start"
                name="trimStartSec"
                type="range"
                min={0}
                max={maxDur}
                step={0.1}
                value={clampedStart}
                disabled={controlsDisabled}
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
                  const end = Math.min(
                    maxDur,
                    Math.max(Number((start + minGap).toFixed(1)), clampedEnd),
                  );
                  setTrimRange(start, end);
                  seekTrim(start);
                }}
              />
            </div>
            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                <label className="wb-label" htmlFor="step1-trim-end">
                  结束时间（秒 · 片段 {clipSec.toFixed(1)}s）
                </label>
                <input
                  id="step1-trim-end-num"
                  name="trimEndSecNum"
                  type="number"
                  className="wb-input wb-trim-num"
                  aria-label="结束时间数值"
                  min={endMin}
                  max={maxDur}
                  step={0.1}
                  value={trimNumDrafts.end ?? String(Number(clampedEnd.toFixed(1)))}
                  disabled={controlsDisabled}
                  onFocus={() => onFieldFocus('trimEndSec')}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setTrimNumDrafts((prev) => ({ ...prev, end: raw }));
                  }}
                  onBlur={(e) => {
                    const hadDraft = trimNumDrafts.end !== undefined;
                    const raw = e.target.value;
                    setTrimNumDrafts((prev) => ({ ...prev, end: undefined }));
                    if (hadDraft && raw.trim() !== '') {
                      const val = Number(raw);
                      if (Number.isFinite(val)) {
                        const end = Math.max(endMin, Math.min(val, maxDur));
                        if (Math.abs(end - clampedEnd) > 0.001) {
                          setTrimRange(clampedStart, end);
                        }
                      }
                    }
                    onFieldBlur('trimEndSec');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
              <input
                id="step1-trim-end"
                name="trimEndSec"
                type="range"
                min={0}
                max={maxDur}
                step={0.1}
                value={clampedEnd}
                disabled={controlsDisabled}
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
                  seekTrim(Math.max(clampedStart, end - 0.04));
                }}
              />
            </div>
          </div>
        </>
      )}
      {!sourceEdit && isShortVideo && (
        <div className="wb-alert-warn" role="status">
          当前视频时长 {job.refVideoDurationSec!.toFixed(1)}s，最小裁切长度 3.0s，后端将自动扩展。
        </div>
      )}

      {trimPendingConfirm && (
        <div className="wb-alert-warn wb-alert-dismissible" role="status">
          <div style={{ flex: 1, minWidth: 220 }}>
            <span>
              {sourceEdit
                ? '修改裁切区间' + EDIT_RESET_WARNING
                : hasJobDeliverables(job)
                  ? '当前任务已有成片或 Studio 导出，修改裁切区间将关闭 Studio、清空方案与预估费用，并永久删除定妆照、成片及工程文件，任务回退至草稿并需重新拆解。'
                  : `当前任务已有拆解方案${hasJobAnchorAsset(job) ? '与定妆照' : ''}，修改裁切区间将关闭 Studio、清空方案与预估费用，并永久删除已有工程文件，任务回退至草稿并需重新拆解。`}
            </span>
            {!sourceEdit && (
              <details className="wb-tech-details">
                <summary>技术详情</summary>
                <code>
                  {hasJobDeliverables(job)
                    ? '清理范围：final.mp4、project/.studio/exports、project/out.mp4、project/（含 ref/、template/、generated/）及 inputs/ref-clip.*'
                    : '清理范围：project/（含定妆照、ref/、template/、generated/）及 inputs/ref-clip.*'}
                </code>
              </details>
            )}
          </div>
          <div className="wb-row">
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              disabled={controlsDisabled}
              onClick={onResetTrim}
            >
              恢复原区间
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              disabled={controlsDisabled}
              onClick={() => void onConfirmApplyTrim()}
            >
              确认应用新区间
            </button>
          </div>
        </div>
      )}

      {!refVideo ? null : sourceEdit ? (
        <div className={editRangeInvalid ? 'wb-alert-err' : 'wb-muted'} role="status">
          已选 {clipSec.toFixed(1)}s。
          {editRangeInvalid
            ? editError
            : job.recipe
              ? '支持 4–60 秒（超过 15 秒在步骤②按切点自动分段混合编排）。独立分层时每层各发一次请求。'
              : '支持 4–15 秒，按整段编辑。独立分层时每层各发一次请求。'}
        </div>
      ) : exceedsMaxClip ? (
        <div className="wb-alert-err" role="alert">
          当前选取片段长达 {clipSec.toFixed(1)}s，超过成片时长上限 {maxTotalSec}s，请缩短区间。
        </div>
      ) : willAutoSegment ? (
        <div className="wb-alert-warn" role="status">
          当前选取片段 {clipSec.toFixed(1)}s，将拆为多段素材（每段 ≤ {maxClipSec}s）。生成前请在步骤②核对各段费用。
          {job.voiceMode === 'native_host' && ' 提示：长视频建议优先使用克隆旁白模式以保持音色一致。'}
        </div>
      ) : (
        <div className="wb-muted">
          当前 {clipSec.toFixed(1)}s。识别到多个镜头时将逐镜生成，素材请求时长之和可能超过成片时长。
        </div>
      )}
    </div>
  );
}
