import { useEffect, useId, useRef, useState } from 'react';
import {
  createLayerSpec,
  DEFAULT_LAYER_Z_ORDER,
  defaultLayerLabel,
  evaluateSlotCompatibility,
  isDefaultLayerLabel,
  isPersonLayerKind,
  LAYER_COLORS,
  LAYER_KIND_LABELS,
  MAX_LAYER_REF_IMAGES,
  MAX_REPLACEMENT_LAYERS,
  type ConflictPolicy,
  type LayerKind,
  type LayerStrategy,
  type ReplacementLayerSpec,
  type ReplicationRecipe,
  type ScenarioPreset,
} from '../../../shared/recipe.ts';
import type { JobAsset } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import './ScenarioLauncher.css';

interface Props {
  recipe: ReplicationRecipe;
  assets: JobAsset[];
  durationSec?: number | null;
  disabled?: boolean;
  saving?: boolean;
  uploadingLayerId?: string | null;
  onChange: (next: ReplicationRecipe | ((latest: ReplicationRecipe) => ReplicationRecipe)) => void;
  onUploadLayerImage: (layerId: string, file: File) => void;
  onDeleteAsset: (assetId: string) => void;
}

const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp';

function derivePresetFromLayers(layers: readonly ReplacementLayerSpec[]): ScenarioPreset {
  if (layers.length === 0) return 'viral_remake';
  if (layers.length === 1) {
    return isPersonLayerKind(layers[0]!.kind) ? 'portrait_swap' : 'product_swap';
  }
  const hasPerson = layers.some((l) => isPersonLayerKind(l.kind));
  const hasNonPerson = layers.some((l) => !isPersonLayerKind(l.kind));
  return hasPerson && hasNonPerson ? 'portrait_and_product' : 'custom';
}

function nextUniqueLayerId(layers: readonly ReplacementLayerSpec[], prefix: string): string {
  let seq = layers.length + 1;
  let id = `layer-${prefix}-${seq}`;
  while (layers.some((l) => l.id === id)) {
    seq += 1;
    id = `layer-${prefix}-${seq}`;
  }
  return id;
}

export function ReplacementSlotChecklist({
  recipe,
  assets,
  durationSec,
  disabled = false,
  saving = false,
  uploadingLayerId = null,
  onChange,
  onUploadLayerImage,
  onDeleteAsset,
}: Props) {
  const baseId = useId();
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const focusedFieldRef = useRef<string | null>(null);
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const [textDrafts, setTextDrafts] = useState<Record<string, { instruction: string; protectNote: string }>>(() => {
    const init: Record<string, { instruction: string; protectNote: string }> = {};
    for (const l of recipe.layers) {
      init[l.id] = { instruction: l.instruction, protectNote: l.protectNote ?? '' };
    }
    return init;
  });

  useEffect(() => {
    const layerIds = new Set(recipe.layers.map((l) => l.id));
    for (const key of [...dirtyFieldsRef.current]) {
      const sep = key.lastIndexOf(':');
      const layerId = sep >= 0 ? key.slice(0, sep) : key;
      if (!layerIds.has(layerId)) dirtyFieldsRef.current.delete(key);
    }
    setTextDrafts((prev) => {
      const next: Record<string, { instruction: string; protectNote: string }> = {};
      for (const l of recipe.layers) {
        const existing = prev[l.id];
        const instKey = `${l.id}:instruction`;
        const protectKey = `${l.id}:protectNote`;
        const savedProtect = l.protectNote ?? '';
        if (existing && existing.instruction.trim() === l.instruction.trim()) {
          dirtyFieldsRef.current.delete(instKey);
        }
        if (existing && existing.protectNote.trim() === savedProtect.trim()) {
          dirtyFieldsRef.current.delete(protectKey);
        }
        next[l.id] = {
          instruction:
            (focusedFieldRef.current === instKey || dirtyFieldsRef.current.has(instKey)) && existing
              ? existing.instruction
              : l.instruction,
          protectNote:
            (focusedFieldRef.current === protectKey || dirtyFieldsRef.current.has(protectKey)) && existing
              ? existing.protectNote
              : savedProtect,
        };
      }
      return next;
    });
  }, [recipe.layers]);

  const assetById = new Map(assets.map((a) => [a.id, a]));
  const hasPerson = recipe.layers.some((l) => isPersonLayerKind(l.kind));
  const hasProduct = recipe.layers.some((l) => l.kind === 'product_handheld' || l.kind === 'product_static');
  const hasScreen = recipe.layers.some((l) => l.kind === 'screen_billboard');
  const compat = evaluateSlotCompatibility(recipe, durationSec);
  const actionDisabled = disabled || saving || Boolean(uploadingLayerId);

  const toggleSlot = (kind: LayerKind, enabled: boolean) => {
    const next = structuredClone(recipe);
    if (enabled) {
      if (next.layers.length >= MAX_REPLACEMENT_LAYERS) return;
      const prefix = isPersonLayerKind(kind) ? 'person' : kind === 'screen_billboard' ? 'screen' : 'product';
      const id = nextUniqueLayerId(next.layers, prefix);
      const count = next.layers.filter((l) => l.kind === kind).length + 1;
      next.layers.push(createLayerSpec(kind, count, id));
    } else {
      next.layers = next.layers.filter((l) => {
        if (isPersonLayerKind(kind)) return !isPersonLayerKind(l.kind);
        if (kind === 'screen_billboard') return l.kind !== 'screen_billboard';
        return l.kind !== 'product_handheld' && l.kind !== 'product_static';
      });
    }
    next.preset = derivePresetFromLayers(next.layers);
    onChange(next);
  };

  const commitLayerText = (layerId: string, field: 'instruction' | 'protectNote') => {
    const draft = textDrafts[layerId];
    const layer = recipe.layers.find((l) => l.id === layerId);
    if (!draft || !layer) return;
    const trimmed = draft[field].trim();
    const saved = (field === 'instruction' ? layer.instruction : (layer.protectNote ?? '')).trim();
    if (trimmed === saved) return;
    onChange((latest) => {
      const next = structuredClone(latest);
      const target = next.layers.find((l) => l.id === layerId);
      if (!target) return latest;
      if (field === 'instruction') {
        target.instruction = trimmed;
      } else if (trimmed) {
        target.protectNote = trimmed;
      } else {
        delete target.protectNote;
      }
      next.preset = derivePresetFromLayers(next.layers);
      return next;
    });
  };

  const removeLayer = (layerId: string) => {
    const next = structuredClone(recipe);
    next.layers = next.layers.filter((l) => l.id !== layerId);
    next.preset = derivePresetFromLayers(next.layers);
    onChange(next);
  };

  const unbindLayerRefAsset = (layerId: string, assetId: string) => {
    const next = structuredClone(recipe);
    const target = next.layers.find((l) => l.id === layerId);
    if (!target) return;
    target.refAssetIds = target.refAssetIds.filter((id) => id !== assetId);
    onChange(next);
  };

  const moveZOrder = (layerId: string, delta: number) => {
    const next = structuredClone(recipe);
    const target = next.layers.find((l) => l.id === layerId);
    if (!target) return;
    target.zOrder = Math.max(0, Math.min(100, target.zOrder + delta));
    onChange(next);
  };

  return (
    <section className="wb-card wb-slot-card" aria-label="替换清单">
      <div className="wb-card-title">
        <span>替换清单（按需勾选叠加替换项）</span>
        <span className="wb-badge wb-badge-muted">
          {recipe.layers.length > 0 ? `已选 ${recipe.layers.length} 个替换主体` : '整片二创'}
        </span>
      </div>

      <fieldset className="wb-slot-toggles" disabled={actionDisabled}>
        <legend>勾选本视频要替换的视觉主体</legend>
        <label className="wb-slot-check" htmlFor={`${baseId}-toggle-person`}>
          <input
            id={`${baseId}-toggle-person`}
            name="slotTogglePerson"
            type="checkbox"
            checked={hasPerson}
            onChange={(e) => toggleSlot('person_head', e.target.checked)}
          />
          <span>替换人物</span>
        </label>
        <label className="wb-slot-check" htmlFor={`${baseId}-toggle-product`}>
          <input
            id={`${baseId}-toggle-product`}
            name="slotToggleProduct"
            type="checkbox"
            checked={hasProduct}
            onChange={(e) => toggleSlot('product_handheld', e.target.checked)}
          />
          <span>替换商品 / 礼盒</span>
        </label>
        <label className="wb-slot-check" htmlFor={`${baseId}-toggle-screen`}>
          <input
            id={`${baseId}-toggle-screen`}
            name="slotToggleScreen"
            type="checkbox"
            checked={hasScreen}
            onChange={(e) => toggleSlot('screen_billboard', e.target.checked)}
          />
          <span>替换大屏 / 广告牌</span>
        </label>
        {recipe.layers.length > 0 && recipe.layers.length < MAX_REPLACEMENT_LAYERS && (
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={actionDisabled}
            onClick={() => {
              const next = structuredClone(recipe);
              const id = nextUniqueLayerId(next.layers, 'extra');
              const idx = next.layers.filter((l) => l.kind === 'product_static').length + 1;
              next.layers.push(createLayerSpec('product_static', idx, id));
              next.preset = derivePresetFromLayers(next.layers);
              onChange(next);
            }}
          >
            + 添加更多主体图层
          </button>
        )}
      </fieldset>

      {recipe.layers.length > 1 && (
        <div className="wb-slot-controls-row">
          <label className="wb-field" htmlFor={`${baseId}-strategy`} style={{ flex: '1 1 220px' }}>
            <span className="wb-label">多主体合成策略</span>
            <select
              id={`${baseId}-strategy`}
              name="multiLayerStrategy"
              className="wb-select"
              value={recipe.multiLayerStrategy}
              disabled={actionDisabled}
              onChange={(e) =>
                onChange({ ...recipe, multiLayerStrategy: e.target.value as LayerStrategy })
              }
            >
              <option value="auto">智能推荐（非重叠自动独立分层）</option>
              <option value="layered_mux">独立分层并行合成（画质最稳 · 支持单层重跑）</option>
              <option value="joint_single_call">单次多图联合编辑（1 份费用 · 需网关支持多图）</option>
            </select>
          </label>
          <label className="wb-field" htmlFor={`${baseId}-conflict`} style={{ flex: '1 1 220px' }}>
            <span className="wb-label">重叠区域遮挡规则</span>
            <select
              id={`${baseId}-conflict`}
              name="conflictPolicy"
              className="wb-select"
              value={recipe.conflictPolicy}
              disabled={actionDisabled}
              onChange={(e) =>
                onChange({ ...recipe, conflictPolicy: e.target.value as ConflictPolicy })
              }
            >
              <option value="z_order">前景 Z-Order 优先（推荐：手持商品 &gt; 人物 &gt; 大屏）</option>
              <option value="source_wins">保守模式（重叠交界处保留原片像素）</option>
            </select>
          </label>
        </div>
      )}

      {recipe.layers.length > 0 && (
        <div className="wb-slot-layer-list">
          {recipe.layers.map((layer, idx) => {
            const color = LAYER_COLORS[idx % LAYER_COLORS.length]!;
            const refs = layer.refAssetIds
              .map((id) => assetById.get(id))
              .filter((a): a is JobAsset => Boolean(a));
            const maxRefs = isPersonLayerKind(layer.kind) ? 1 : MAX_LAYER_REF_IMAGES;
            const overRefCap = refs.length > maxRefs;
            const kindSelectId = `${baseId}-kind-${layer.id}`;
            const instId = `${baseId}-inst-${layer.id}`;
            const protectId = `${baseId}-prot-${layer.id}`;
            const draft = textDrafts[layer.id] ?? {
              instruction: layer.instruction,
              protectNote: layer.protectNote ?? '',
            };
            return (
              <div
                key={layer.id}
                className="wb-slot-layer"
                style={{ ['--layer-color' as string]: color }}
              >
                <div className="wb-slot-layer-head">
                  <div className="wb-slot-layer-title">
                    <span className="wb-layer-dot">#{idx + 1}</span>
                    <span>{layer.label}</span>
                    <span className="wb-badge wb-badge-muted">Z={layer.zOrder}</span>
                  </div>
                  <div className="wb-row">
                    {recipe.layers.length > 1 && (
                      <>
                        <button
                          type="button"
                          className="wb-btn wb-btn-sm"
                          disabled={actionDisabled}
                          title="调高前景层级（遮挡下层）"
                          onClick={() => moveZOrder(layer.id, 5)}
                        >
                          前景 ↑
                        </button>
                        <button
                          type="button"
                          className="wb-btn wb-btn-sm"
                          disabled={actionDisabled}
                          title="调低层级（退至背景）"
                          onClick={() => moveZOrder(layer.id, -5)}
                        >
                          背景 ↓
                        </button>
                      </>
                    )}
                    {recipe.layers.length > 1 && (
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        disabled={actionDisabled}
                        onClick={() => removeLayer(layer.id)}
                      >
                        移除图层
                      </button>
                    )}
                  </div>
                </div>

                <div className="wb-grid-2">
                  <div className="wb-field">
                    <label className="wb-label" htmlFor={kindSelectId}>
                      替换类型与范围
                    </label>
                    <select
                      id={kindSelectId}
                      name={`layerKind_${layer.id}`}
                      className="wb-select"
                      value={layer.kind}
                      disabled={actionDisabled}
                      onChange={(e) => {
                        const nextKind = e.target.value as LayerKind;
                        const crossedCategory = isPersonLayerKind(layer.kind) !== isPersonLayerKind(nextKind);
                        const nextLabel = isDefaultLayerLabel(layer.label)
                          ? defaultLayerLabel(nextKind, idx + 1)
                          : layer.label;
                        const next = structuredClone(recipe);
                        const target = next.layers.find((l) => l.id === layer.id);
                        if (!target) return;
                        target.kind = nextKind;
                        target.zOrder = DEFAULT_LAYER_Z_ORDER[nextKind];
                        target.label = nextLabel;
                        if (crossedCategory) delete target.editBox;
                        next.preset = derivePresetFromLayers(next.layers);
                        onChange(next);
                      }}
                    >
                      {(Object.keys(LAYER_KIND_LABELS) as LayerKind[]).map((k) => (
                        <option key={k} value={k}>
                          {LAYER_KIND_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="wb-field">
                    <span className="wb-label">
                      目标参考图（已传 {refs.length}/{maxRefs} 张）
                    </span>
                    <div className="wb-ref-thumbs">
                      {refs.map((asset) => (
                        <div key={asset.id} className="wb-ref-thumb">
                          <img
                            src={withCacheBuster(asset.url, asset.id)}
                            alt={`${layer.label}参考图 ${asset.filename}`}
                          />
                          <button
                            type="button"
                            className="wb-ref-thumb-del"
                            aria-label={`移除参考图 ${asset.filename}`}
                            disabled={actionDisabled}
                            onClick={() => {
                              if (asset.role === 'layer_ref_image') {
                                onDeleteAsset(asset.id);
                              } else {
                                unbindLayerRefAsset(layer.id, asset.id);
                              }
                            }}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                      {refs.length < maxRefs && (
                        <>
                          <input
                            id={`${baseId}-upload-${layer.id}`}
                            name={`layerRefFile_${layer.id}`}
                            ref={(el) => {
                              fileInputs.current[layer.id] = el;
                            }}
                            type="file"
                            accept={IMAGE_ACCEPT}
                            style={{ display: 'none' }}
                            disabled={actionDisabled}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) onUploadLayerImage(layer.id, file);
                              e.target.value = '';
                            }}
                          />
                          <button
                            type="button"
                            className="wb-btn wb-btn-sm"
                            disabled={actionDisabled}
                            onClick={() => fileInputs.current[layer.id]?.click()}
                          >
                            {uploadingLayerId === layer.id
                              ? '上传中…'
                              : isPersonLayerKind(layer.kind)
                                ? '+ 上传人物头像'
                                : refs.length === 0
                                  ? '+ 上传商品图（1–3 张）'
                                  : '+ 补充角度图'}
                          </button>
                        </>
                      )}
                    </div>
                    {overRefCap && (
                      <span className="wb-alert-warn" role="status" style={{ fontSize: 12 }}>
                        当前类型建议仅保留 {maxRefs} 张参考图，请点击缩略图右上角 × 移除多余图片。
                      </span>
                    )}
                  </div>
                </div>

                <div className="wb-grid-2">
                  <div className="wb-field">
                    <label className="wb-label" htmlFor={instId}>
                      该图层替换说明（可选，失焦或回车保存）
                    </label>
                    <input
                      id={instId}
                      name={`layerInstruction_${layer.id}`}
                      type="text"
                      className="wb-input"
                      disabled={actionDisabled}
                      placeholder={
                        isPersonLayerKind(layer.kind)
                          ? '例如：将前景穿深色外套的男生换成目标头像'
                          : layer.kind === 'screen_billboard'
                            ? '例如：将地铁灯箱广告画面替换为品牌海报'
                            : '例如：将手中橙色礼盒替换为新品包装盒，保持包装文字清晰'
                      }
                      value={draft.instruction}
                      onFocus={() => {
                        focusedFieldRef.current = `${layer.id}:instruction`;
                      }}
                      onChange={(e) => {
                        const val = e.target.value;
                        const fieldKey = `${layer.id}:instruction`;
                        if (val.trim() === layer.instruction.trim()) dirtyFieldsRef.current.delete(fieldKey);
                        else dirtyFieldsRef.current.add(fieldKey);
                        setTextDrafts((prev) => ({
                          ...prev,
                          [layer.id]: { instruction: val, protectNote: prev[layer.id]?.protectNote ?? layer.protectNote ?? '' },
                        }));
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === `${layer.id}:instruction`) focusedFieldRef.current = null;
                        commitLayerText(layer.id, 'instruction');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          commitLayerText(layer.id, 'instruction');
                        }
                      }}
                    />
                  </div>
                  <div className="wb-field">
                    <label className="wb-label" htmlFor={protectId}>
                      显式保护对象（可选，失焦或回车保存）
                    </label>
                    <input
                      id={protectId}
                      name={`layerProtect_${layer.id}`}
                      type="text"
                      className="wb-input"
                      disabled={actionDisabled}
                      placeholder="例如：保留原片广告牌人物、白西装女生与背景不变"
                      value={draft.protectNote}
                      onFocus={() => {
                        focusedFieldRef.current = `${layer.id}:protectNote`;
                      }}
                      onChange={(e) => {
                        const val = e.target.value;
                        const fieldKey = `${layer.id}:protectNote`;
                        if (val.trim() === (layer.protectNote ?? '').trim()) dirtyFieldsRef.current.delete(fieldKey);
                        else dirtyFieldsRef.current.add(fieldKey);
                        setTextDrafts((prev) => ({
                          ...prev,
                          [layer.id]: { instruction: prev[layer.id]?.instruction ?? layer.instruction, protectNote: val },
                        }));
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === `${layer.id}:protectNote`) focusedFieldRef.current = null;
                        commitLayerText(layer.id, 'protectNote');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          commitLayerText(layer.id, 'protectNote');
                        }
                      }}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {compat.errors.map((err) => (
          <div key={err} className="wb-alert-err" role="alert">
            {err}
          </div>
        ))}
        {compat.warnings.map((warn) => (
          <div key={warn} className="wb-alert-warn" role="status">
            {warn}
          </div>
        ))}
        {compat.notices.map((notice) => (
          <div key={notice} className="wb-muted" style={{ fontSize: 12 }}>
            ⓘ {notice}
          </div>
        ))}
      </div>
    </section>
  );
}
