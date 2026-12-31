import { useState } from 'react';
import { inferCanvasSize, type SafeAreaPresetId } from '../../../shared/safe-area.ts';
import type { CostEstimate, JobAsset, JobPlan, JobRecord, PlannedShot, QualityReport } from '../../../shared/types.ts';
import { formatEstimatePrice, withCacheBuster } from '../api.ts';
import { isPersonLayerKind } from '../../../shared/recipe.ts';
import { EDIT_LABEL, sourceEditLayers, sourceEditPrompt } from '../../../shared/types.ts';
import { SafeAreaFrame, SafeAreaToolbar } from './SafeAreaOverlay.tsx';

export function isActiveClip(plan: JobPlan, clip: PlannedShot): boolean {
  return clip.kind !== 'broll' || plan.hasSplitScreen || clip.mode !== undefined;
}

const seconds = (n: number) => `${Number(n.toFixed(2))}s`;

function usedDuration(plan: JobPlan, clip: PlannedShot): number | undefined {
  const host = clip.kind === 'host_talk';
  const start = host ? clip.timelineStartSec : clip.splitStartSec ?? plan.splitStartSec;
  const end = host ? clip.timelineEndSec : clip.splitEndSec ?? plan.splitEndSec;
  return start !== undefined && end !== undefined ? end - start : undefined;
}

export function ClipReference({ plan, clip, quality, disabled, maxLength, onEdit }: {
  plan: JobPlan;
  clip: PlannedShot;
  quality?: QualityReport;
  disabled: boolean;
  maxLength: number;
  onEdit: (prompt: string) => void;
}) {
  const shots = plan.referenceShots?.filter((s) => s.clipIds.includes(clip.id)) ?? [];
  for (const issue of quality?.issues ?? []) {
    if (!issue.repairs || !Object.hasOwn(issue.repairs, clip.id) || shots.some(s => s.shot === issue.shot)) continue;
    shots.push({ shot: issue.shot, fromSec: issue.fromSec, toSec: issue.toSec, cue: '', clipIds: [clip.id] });
  }
  if (!shots.length) return null;
  return (
    <div className="wb-field">
      {shots.map((shot) => {
        const issues = quality?.issues.filter((issue) => issue.shot === shot.shot &&
          (!issue.repairs || !Object.keys(issue.repairs).length || Object.hasOwn(issue.repairs, clip.id))) ?? [];
        const repairs = [...new Set(issues.flatMap(({ repairs }) => {
          const suggestion = repairs?.[clip.id];
          return typeof suggestion === 'string' && suggestion.trim() ? [suggestion.trim()] : [];
        }))];
        const additions = repairs.filter((text) => !clip.prompt.includes(text));
        const next = clip.prompt + (clip.prompt && !clip.prompt.endsWith('\n') ? '\n' : '') + additions.join('\n');
        const overLimit = next.length > maxLength;
        return (
          <div key={shot.shot} className="wb-field">
            <div className="wb-row">
              <strong>参考镜头 {shot.shot}</strong>
              <span className="wb-label">{seconds(shot.fromSec)} – {seconds(shot.toSec)}</span>
              {shot.clipIds.length > 1 && (
                <span className="wb-badge wb-badge-accent">
                  第 {shot.clipIds.indexOf(clip.id) + 1}/{shot.clipIds.length} 段
                </span>
              )}
            </div>
            {shot.cue && <span className="wb-label">{shot.cue}</span>}
            {issues.length > 0 && (
              <div className="wb-alert-warn wb-field">
                {issues.map((issue, index) => (
                  <strong key={index}>上次质检{issue.atSec !== undefined && ` · ${seconds(issue.atSec)}`} · {issue.reason}</strong>
                ))}
                {repairs.length > 0 && (
                  <div className="wb-row">
                    {additions.length ? (
                      <>
                        <span className="wb-label">{additions.join(' ')}</span>
                        <button type="button" className="wb-btn wb-btn-sm"
                          disabled={disabled || overLimit} onClick={() => onEdit(next)}>
                          应用修复建议
                        </button>
                        <span role="status">{overLimit ? `追加后超过 ${maxLength} 字，请先精简提示词。` : '仅追加到本段提示词'}</span>
                      </>
                    ) : <span role="status">已应用修复建议，可继续编辑提示词。</span>}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function LayerInstructions({ job, plan }: { job: JobRecord; plan: JobPlan }) {
  return (
    <div className="wb-field">
      <strong>分层编辑指令（只读）</strong>
      <span className="wb-muted">如需修改，请返回步骤①，在对应图层填写「该图层替换说明」后重新分析。</span>
      {job.recipe?.layers.map((layer) => {
        const prompt = plan.layerPrompts?.[layer.id];
        const target = isPersonLayerKind(layer.kind) ? 'person' : 'object';
        return (
          <div key={layer.id}>
            <strong>{layer.label}</strong>
            <div className="wb-prompt-pre">
              {prompt == null ? '未找到图层指令，请重新分析。' : sourceEditPrompt(target, prompt, plan.layerTracks?.[layer.id])}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Mirrors server resolveEditTargetAssets so the preview shows only assets sent to MaaS. */
function resolveEditTargetAssets(job: Pick<JobRecord, 'assets' | 'recipe'>): JobAsset[] {
  const byId = new Map<string, JobAsset>((job.assets ?? []).map((a) => [a.id, a]));
  const seen = new Set<string>();
  const out: JobAsset[] = [];
  if (job.recipe && job.recipe.layers.length > 0) {
    for (const layer of job.recipe.layers) {
      for (const id of layer.refAssetIds) {
        const asset = byId.get(id);
        if (asset && !seen.has(asset.id)) {
          seen.add(asset.id);
          out.push(asset);
        }
      }
    }
  }
  if (out.length === 0) {
    const legacy = job.assets?.find((a) => a.role === 'person_image');
    if (legacy) out.push(legacy);
  }
  return out;
}

export function SourceEditCostReview({ job, plan, model, resolution }: { job: JobRecord; plan: JobPlan; model: string; resolution?: JobRecord['models']['videoResolution'] }) {
  const [safeAreaPreset, setSafeAreaPreset] = useState<SafeAreaPresetId>('off');
  const source = job.assets?.find(a => a.role === 'ref_clip');
  const canvas = inferCanvasSize(plan);
  const targets = resolveEditTargetAssets(job);
  const layers = job.recipe?.layers ?? [];
  const labelForTarget = (asset: JobAsset) => {
    const matched = layers.filter(l => l.refAssetIds.includes(asset.id)).map(l => l.label).filter(Boolean);
    if (matched.length) return `目标图（${matched.join('、')}）`;
    return asset.role === 'layer_ref_image' ? '图层目标图' : '目标图';
  };
  const { estimate } = job;
  const layerCount = sourceEditLayers(plan, job.recipe).length;
  const complete = !layerCount && typeof estimate?.totalCny === 'number';
  const items = estimate?.items.filter(i => i.clipId === 'source-edit') ?? [];
  const narration = estimate?.items.find(i => !i.clipId);
  const output = items.length === (layerCount || 1) && items.every(i => typeof i.estimatedCny === 'number')
    ? items.reduce((sum, item) => sum + item.estimatedCny!, 0) : null;
  return (
    <div className="wb-field" style={{ overflowWrap: 'anywhere' }}>
      <strong>向 MaaS 视频模型 {model} 发送以下素材和编辑指令</strong>
      <div className="wb-grid-2">
        <div className="wb-field">
          {plan.editReference && <strong>发送适配版 {plan.editReference.width}×{plan.editReference.height}，下方预览为本地原片</strong>}
          <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span>裁切原片（含原声） · {source?.filename}</span>
            <SafeAreaToolbar value={safeAreaPreset} onChange={setSafeAreaPreset} compact />
          </div>
          <SafeAreaFrame preset={safeAreaPreset} canvas={canvas}>
            <video className="wb-thumb-preview" controls preload="metadata"
              src={withCacheBuster(source?.url ?? job.result?.refClipMp4Url, source?.createdAt)} />
          </SafeAreaFrame>
          <span className="wb-muted">{seconds(job.trimStartSec)} – {seconds(job.trimEndSec)}</span>
        </div>
        <div className="wb-field">
          {targets.length === 0 ? (
            <>
              <span>目标图 · 未上传</span>
              <span className="wb-muted">暂无目标参考图预览</span>
            </>
          ) : (
            <>
              {targets.length > 1 && <span>目标参考图（共 {targets.length} 张）</span>}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {targets.map((asset) => {
                  const label = labelForTarget(asset);
                  const src = withCacheBuster(asset.url, asset.createdAt);
                  return (
                    <div key={asset.id} className="wb-field" style={{ flex: '1 1 120px', minWidth: 0 }}>
                      <span>{label} · {asset.filename}</span>
                      {src
                        ? <img className="wb-thumb-preview" alt={`${label} · ${asset.filename}`} src={src} />
                        : <span className="wb-muted">暂无预览</span>}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
      <strong>替换对象 · {EDIT_LABEL[job.editTarget ?? 'auto']}</strong>
      {plan.editTrack && <span className="wb-label">模型仍会收到整段裁切原片。本地合成仅采用{plan.portraitEdit ? '头部及轮廓过渡区' : plan.editTrack.segmentation ? '目标可见轮廓内' : '目标框内'}的生成画面，
        保护其他检测到的主体。跟踪丢失时保留原画面。</span>}
      <details className="wb-modal-details">
        <summary>查看发送给模型的完整指令与坐标</summary>
        {plan.layerStrategyResolved === 'layered_mux' ? <LayerInstructions job={job} plan={plan} /> :
          <div className="wb-prompt-pre">{sourceEditPrompt(job.editTarget, plan.shots[0]?.prompt ?? '', plan.editTrack)}</div>}
      </details>
      <div className="wb-row wb-price-num" style={{ justifyContent: 'space-between' }}>
        <strong>{layerCount ? `分层编辑 ${layerCount} 层` : '整段编辑 1 次'} · {seconds(plan.shots[0]!.seconds)} · {resolution ?? job.models.videoResolution}</strong>
        <span>{layerCount ? '全案视频输出预估' : complete ? '单次预估' : '单次视频输出预估'} · <strong>{formatEstimatePrice(
          complete ? estimate.totalCny : output, estimate?.currency, '暂无报价',
        )}</strong></span>
      </div>
      {job.voiceMode === 'clone_narration' && <strong>声音克隆旁白 · {narration?.model} · {formatEstimatePrice(
        narration?.estimatedCny ?? null, estimate?.currency, '暂无报价',
      )}（单独计费）</strong>}
      {layerCount > 0 && <span className="wb-label">按全部图层计算，未含原视频输入费用，未扣除缓存复用。本次新增请求以预检为准。</span>}
      {!layerCount && estimate?.omittedCosts?.length ? <span className="wb-label">未计入项 · {estimate.omittedCosts.join('、')}</span> : null}
      {!complete && <div className="wb-alert-warn" role="status">报价不完整，实际费用以平台账单为准。</div>}
    </div>
  );
}

export function ClipCostReview({ plan, activeClips, estimate, redoClipIds }: {
  plan: JobPlan;
  activeClips: PlannedShot[];
  estimate: CostEstimate | null;
  redoClipIds: string[];
}) {
  const redo = redoClipIds.length > 0;
  const clips = redo ? activeClips.filter((clip) => redoClipIds.includes(clip.id)) : activeClips;
  const prices = clips.map((clip) => estimate?.items.find((item) => item.clipId === clip.id)?.estimatedCny);
  const subtotal = prices.every((p) => typeof p === 'number') ? prices.reduce<number>((a, b) => a + (b ?? 0), 0) : null;
  const total = redo ? subtotal : estimate?.totalCny;
  return (
    <>
      <div className="wb-row">
        <strong>{clips.length} 段 · 请求 {seconds(clips.reduce((acc, clip) => acc + clip.seconds, 0))}</strong>
        <span className="wb-muted">成片目标 {seconds(plan.referenceDurationSec)}</span>
      </div>
      <div className="wb-muted">
        {redo
          ? '仅付费重做下列视频。其余素材如缺少缓存或参数不一致，会停止提交。配音等费用可能另计。'
          : '按请求时长预估，合成时按时间轴裁切。最多同时生成 2 段，已缓存且参数一致的素材会复用。'}
      </div>
      {clips.map((clip, i) => {
        const used = usedDuration(plan, clip);
        return (
          <div key={clip.id} className="wb-row wb-label" style={{ justifyContent: 'space-between' }}>
            <span>{clip.id} · 请求 {seconds(clip.seconds)}{used !== undefined && ` · 使用 ${seconds(used)}`} · {clip.aspect}</span>
            <span>{formatEstimatePrice(prices[i] ?? null, estimate?.currency, '按平台账单计费')}</span>
          </div>
        );
      })}
      {!redo && estimate?.items.filter((item) => !item.clipId).map((item, i) => (
        <div key={i} className="wb-row wb-label" style={{ justifyContent: 'space-between' }}>
          <span>{item.label} · {item.detail}</span>
          <span>{formatEstimatePrice(item.estimatedCny, estimate.currency, '未计价')}</span>
        </div>
      ))}
      {typeof total === 'number' ? (
        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <strong>{redo ? '所选视频预估小计' : '全案预估合计'}</strong>
          <strong>{formatEstimatePrice(total, estimate?.currency)}</strong>
        </div>
      ) : (
        <div className="wb-alert-warn" role="status">报价不完整，实际费用以平台账单为准。</div>
      )}
      {!redo && estimate?.omittedCosts?.length ? (
        <div className="wb-muted">未计入项 · {estimate.omittedCosts.join('、')}</div>
      ) : null}
    </>
  );
}
