import type { Dispatch, SetStateAction } from 'react';
import {
  MAX_PLANNED_CLIPS,
  type JobRecord,
  type PlannedShot,
  type ShotCompositionMode,
} from '../../../shared/types.ts';
import type { PlanWithMeta } from '../api.ts';
import { ClipReference, isActiveClip } from './ClipReview.tsx';
import {
  computeSecondaryShotDuration,
  extractCaptionHighlightChips,
  getBeatCapacityStatus,
  MAX_ANCHOR_PROMPT_LEN,
  MAX_HOST_SEGMENTS,
  MAX_TOTAL_DURATION_SEC,
  type ConfirmBlockersResult,
} from './step2-validation.ts';

export interface Step2BeatsEditorProps {
  job: JobRecord;
  plan: PlanWithMeta;
  gate: ConfirmBlockersResult;
  maxClipSec: number;
  hostShots: PlannedShot[];
  hostShot: PlannedShot | undefined;
  activeClips: PlannedShot[];
  editableShots: PlannedShot[];
  canRedo: boolean;
  redoClipIds: string[];
  isDirty: boolean;
  metaDirty: boolean;
  saving: boolean;
  regenLoading: boolean;
  producing: boolean;
  isLocked: boolean;
  editDisabled: boolean;
  secondaryTimeDrafts: Record<string, string>;
  setSecondaryTimeDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  setRedoSelection: Dispatch<SetStateAction<string[]>>;
  onSavePlan: () => void;
  onUpdateBeat: (idx: number, newText: string) => void;
  onUpdateShotPrompt: (shotId: string, prompt: string) => void;
  onUpdateShotPatch: (shotId: string, patch: Partial<PlannedShot>) => void;
}

export function Step2BeatsEditor({
  job,
  plan,
  gate,
  maxClipSec,
  hostShots,
  hostShot,
  activeClips,
  editableShots,
  canRedo,
  redoClipIds,
  isDirty,
  metaDirty,
  saving,
  regenLoading,
  producing,
  isLocked,
  editDisabled,
  secondaryTimeDrafts,
  setSecondaryTimeDrafts,
  setRedoSelection,
  onSavePlan,
  onUpdateBeat,
  onUpdateShotPrompt,
  onUpdateShotPatch,
}: Step2BeatsEditorProps) {
  return (
    <>
      <div className="wb-card">
        <div className="wb-card-title">
          <div className="wb-row">
            <span>逐句卡点新文案（共 {plan.beats.length} 句 · {plan.shotCount} 镜头）</span>
            {plan.canvasWidth && plan.canvasHeight && (
              <span className="wb-badge wb-badge-muted">
                {plan.canvasWidth}×{plan.canvasHeight}
                {plan.aspect ? ` (${plan.aspect})` : ''}
              </span>
            )}
            {plan.detectedLanguage && (
              <span className="wb-badge wb-badge-muted">检测语言: {plan.detectedLanguage}</span>
            )}
            {plan.captionShowAll && (
              <span className="wb-badge wb-badge-accent">全量字幕显示（含 ASR 无烧录句）</span>
            )}
            {(isDirty || metaDirty) && <span className="wb-badge wb-badge-warn">未保存</span>}
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={onSavePlan}
            disabled={saving || regenLoading || producing || isLocked}
          >
            {saving ? '保存中...' : '保存修改'}
          </button>
        </div>

        <div className="wb-muted" style={{ fontSize: 11 }}>
          容量说明：成对包裹的 <code>*重点词*</code> 仅用于高亮、不计入可见字数；中/日/韩及全角符号按「中文上限」计，英文/数字/半角符号按「拉丁上限」计。
        </div>

        {gate.overLimitBeats.length > 0 && (
          <div className="wb-alert-err" role="alert">
            有 {gate.overLimitBeats.length} 句新文案超出单句字数上限，服务端将拦截付费生视频，请先精简标红句子。
          </div>
        )}
        {gate.missingHostShot && (
          <div className="wb-alert-err" role="alert">
            <div>计划中缺少主口播分镜，请返回「① 素材与克隆试听」重新拆解。</div>
            <details className="wb-tech-details">
              <summary>技术详情</summary>
              <code>缺失分镜类型枚举：host_talk</code>
            </details>
          </div>
        )}
        {gate.planExceedsMaxClip && (
          <div className="wb-alert-err" role="alert">
            当前方案分镜时长或段数超出上限（单段 ≤ {maxClipSec}s，最多 {plan.referenceShots?.length ? MAX_PLANNED_CLIPS : MAX_HOST_SEGMENTS} 段，成片 ≤ {MAX_TOTAL_DURATION_SEC}s，当前参考 {plan.referenceDurationSec.toFixed(1)}s / 首段 {hostShot?.seconds.toFixed(1) ?? '0.0'}s），请返回「① 素材与克隆试听」缩短裁切区间后重新拆解。
          </div>
        )}
        {gate.emptyCloneBeats && (
          <div className="wb-alert-err" role="alert">
            克隆旁白模式至少需要 1 条非空字幕台词，请补充文案后再提交生成。
          </div>
        )}

        <div className="wb-beat-table">
          {plan.beats.length === 0 ? (
            <div className="wb-alert-warn" role="status">
              未识别到字幕或台词（可能是纯音乐/无口播视频，或本地 OCR/ASR 未检出文字）。若需配音或字幕，可先在步骤①检查工具健康度后重新拆解。
            </div>
          ) : (
            plan.beats.map((b) => {
              const capStatus = getBeatCapacityStatus(b);
              const isOver = capStatus.isOver;
              const highlightChips = extractCaptionHighlightChips(b.newText);

              return (
                <div className="wb-beat-row" key={b.index}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="wb-muted" style={{ fontFamily: 'var(--font-mono)' }}>
                      {b.startSec.toFixed(1)}-{b.endSec.toFixed(1)}s
                    </span>
                    {b.shown === false && (
                      <span className="wb-badge wb-badge-warn" style={{ alignSelf: 'flex-start' }}>
                        无原烧录字幕 (ASR)
                      </span>
                    )}
                  </div>
                  <span className="wb-muted" title={b.originalText}>
                    {b.originalText}
                  </span>
                  <div className="wb-beat-edit-col" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <textarea
                      id={`step2-beat-${b.index}`}
                      name={`beat_${b.index}`}
                      className={`wb-textarea wb-beat-textarea ${isOver ? 'wb-input-err' : ''}`}
                      aria-label={`第 ${b.index + 1} 句新文案（${b.startSec.toFixed(1)}-${b.endSec.toFixed(1)}s）`}
                      rows={2}
                      value={b.newText}
                      disabled={editDisabled}
                      onChange={(e) => onUpdateBeat(b.index, e.target.value)}
                    />
                    {highlightChips.length > 0 && (
                      <div className="wb-highlight-chips" role="group" aria-label={`第 ${b.index + 1} 句高亮重点词预览`}>
                        <span className="wb-muted" style={{ fontSize: 11 }}>高亮预览</span>
                        {highlightChips.map((chip, chipIdx) => (
                          <span key={`${chipIdx}-${chip}`} className="wb-badge wb-badge-accent wb-highlight-chip">
                            {chip}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="wb-char-meta">
                      <span className={isOver ? 'wb-char-over' : 'wb-muted'}>{capStatus.summary}</span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {editableShots.length > 0 && (
        <div className="wb-card">
          <div className="wb-card-title">
            <span>分镜画面提示词 · {activeClips.length} 段素材</span>
            {plan.referenceShots?.length ? (
              <span className="wb-badge wb-badge-accent">逐镜复刻 · {plan.referenceShots.length} 个参考镜头</span>
            ) : null}
          </div>
          {plan.mappingWarning && <div className="wb-alert-warn" role="status">{plan.mappingWarning}</div>}
          {canRedo && (
            <div className="wb-muted">
              勾选要重做的素材，其他素材沿用缓存。未勾选时仅生成缺失或参数变化的素材。
            </div>
          )}
          {editableShots.map((shot) => {
            const isSecondary = shot.kind === 'broll' || shot.kind === 'split_screen';
            const isActiveSecondary = isSecondary && isActiveClip(plan, shot);
            const shotMode: ShotCompositionMode =
              shot.mode === 'overlay' || shot.mode === 'cutaway' || shot.mode === 'split_screen'
                ? shot.mode
                : 'split_screen';
            const shotLabel =
              shot.kind === 'host_talk'
                ? hostShots.length > 1 && typeof shot.segmentIndex === 'number'
                  ? `主视频第 ${shot.segmentIndex + 1} 段`
                  : '主视频镜头'
                : !isActiveSecondary
                  ? 'B-roll 占位（未启用）'
                  : shotMode === 'cutaway'
                    ? '全屏切镜'
                    : shotMode === 'overlay'
                      ? '画中画 B-roll'
                      : '分屏镜头';
            const timelineRange =
              shot.kind === 'host_talk' &&
              typeof shot.timelineStartSec === 'number' &&
              typeof shot.timelineEndSec === 'number'
                ? ` · 时间轴 ${shot.timelineStartSec.toFixed(1)}-${shot.timelineEndSec.toFixed(1)}s`
                : '';
            const splitRange =
              isSecondary &&
              typeof shot.splitStartSec === 'number' &&
              Number.isFinite(shot.splitStartSec) &&
              typeof shot.splitEndSec === 'number' &&
              Number.isFinite(shot.splitEndSec)
                ? ` · 窗口 ${shot.splitStartSec.toFixed(1)}-${shot.splitEndSec.toFixed(1)}s`
                : '';
            const inputId = `step2-shot-${shot.id}`;
            return (
              <div className="wb-field" key={shot.id} style={{ gap: 6 }}>
                <ClipReference plan={plan} clip={shot} quality={job.result?.quality}
                  disabled={editDisabled} maxLength={MAX_ANCHOR_PROMPT_LEN}
                  onEdit={(prompt) => onUpdateShotPrompt(shot.id, prompt)} />
                <label className="wb-label" htmlFor={inputId}>
                  {shot.id} · {shotLabel} · 请求 {shot.seconds.toFixed(1)}s · {shot.aspect}
                  {timelineRange}
                  {splitRange}
                </label>
                {canRedo && (!isSecondary || isActiveSecondary) && (
                  <label className="wb-row wb-label">
                    <input
                      id={`step2-redo-${shot.id}`}
                      name={`redo_${shot.id}`}
                      type="checkbox" aria-label={`重做 ${shot.id}`}
                      disabled={editDisabled}
                      checked={redoClipIds.includes(shot.id)}
                      onChange={(e) => {
                        const selected = e.target.checked;
                        setRedoSelection((ids) => selected ? [...ids, shot.id] : ids.filter((id) => id !== shot.id));
                      }}
                    />
                    付费重做本段
                  </label>
                )}
                {isSecondary && (
                  <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <select
                      id={`step2-mode-${shot.id}`}
                      name={`mode_${shot.id}`}
                      className="wb-select"
                      aria-label={`${shot.id} 合成模式`}
                      style={{ width: 'auto' }}
                      value={isActiveSecondary ? shotMode : ''}
                      disabled={editDisabled}
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (!raw) return;
                        const nextMode = raw as ShotCompositionMode;
                        onUpdateShotPatch(shot.id, {
                          mode: nextMode,
                          kind: nextMode === 'split_screen' ? 'split_screen' : 'broll',
                        });
                      }}
                    >
                      {!isActiveSecondary && <option value="">未启用（选择模式以启用）</option>}
                      <option value="split_screen">分屏</option>
                      <option value="overlay">画中画</option>
                      <option value="cutaway">全屏切镜</option>
                    </select>
                    <label className="wb-muted" style={{ fontSize: 12 }}>
                      开始(s)
                      <input
                        id={`step2-start-${shot.id}`}
                        name={`splitStart_${shot.id}`}
                        type="number"
                        step="0.1"
                        min={0}
                        max={MAX_TOTAL_DURATION_SEC}
                        aria-label={`${shot.id} 开始时间（秒）`}
                        className="wb-input wb-price-num"
                        style={{ width: 76, marginLeft: 4 }}
                        value={secondaryTimeDrafts[`${shot.id}:start`] ?? String(shot.splitStartSec ?? plan.splitStartSec ?? 1.5)}
                        disabled={editDisabled}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setSecondaryTimeDrafts((prev) => ({ ...prev, [`${shot.id}:start`]: raw }));
                          if (raw.trim() === '') return;
                          const v = Number(raw);
                          if (!Number.isFinite(v)) return;
                          const endVal = shot.splitEndSec ?? plan.splitEndSec ?? 5.2;
                          onUpdateShotPatch(shot.id, {
                            splitStartSec: v,
                            seconds: computeSecondaryShotDuration(v, endVal, maxClipSec),
                          });
                        }}
                        onBlur={() => {
                          setSecondaryTimeDrafts((prev) => {
                            if (!(`${shot.id}:start` in prev)) return prev;
                            const next = { ...prev };
                            delete next[`${shot.id}:start`];
                            return next;
                          });
                        }}
                      />
                    </label>
                    <label className="wb-muted" style={{ fontSize: 12 }}>
                      结束(s)
                      <input
                        id={`step2-end-${shot.id}`}
                        name={`splitEnd_${shot.id}`}
                        type="number"
                        step="0.1"
                        min={0.1}
                        max={MAX_TOTAL_DURATION_SEC}
                        aria-label={`${shot.id} 结束时间（秒）`}
                        className="wb-input wb-price-num"
                        style={{ width: 76, marginLeft: 4 }}
                        value={secondaryTimeDrafts[`${shot.id}:end`] ?? String(shot.splitEndSec ?? plan.splitEndSec ?? 5.2)}
                        disabled={editDisabled}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setSecondaryTimeDrafts((prev) => ({ ...prev, [`${shot.id}:end`]: raw }));
                          if (raw.trim() === '') return;
                          const v = Number(raw);
                          if (!Number.isFinite(v)) return;
                          const startVal = shot.splitStartSec ?? plan.splitStartSec ?? 1.5;
                          onUpdateShotPatch(shot.id, {
                            splitEndSec: v,
                            seconds: computeSecondaryShotDuration(startVal, v, maxClipSec),
                          });
                        }}
                        onBlur={() => {
                          setSecondaryTimeDrafts((prev) => {
                            if (!(`${shot.id}:end` in prev)) return prev;
                            const next = { ...prev };
                            delete next[`${shot.id}:end`];
                            return next;
                          });
                        }}
                      />
                    </label>
                  </div>
                )}
                {isSecondary && (
                  <details className="wb-tech-details">
                    <summary>技术详情</summary>
                    <code>当前合成模式枚举：{isActiveSecondary ? shotMode : '未启用'}（split_screen / overlay / cutaway）</code>
                  </details>
                )}
                <textarea
                  id={inputId}
                  name={inputId}
                  className="wb-textarea"
                  value={shot.prompt}
                  maxLength={MAX_ANCHOR_PROMPT_LEN}
                  disabled={editDisabled}
                  onChange={(e) => onUpdateShotPrompt(shot.id, e.target.value)}
                  placeholder={`编辑该${shotLabel}的画面生成提示词`}
                />
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
