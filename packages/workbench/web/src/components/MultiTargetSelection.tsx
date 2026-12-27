import { useEffect, useId, useRef, useState } from 'react';
import {
  isPersonLayerKind,
  LAYER_COLORS,
  type ReplacementLayerSpec,
} from '../../../shared/recipe.ts';
import { editMarks, type EditBox, type JobAsset } from '../../../shared/types.ts';
import { EditSelection } from './EditSelection.tsx';
import './ScenarioLauncher.css';

interface Props {
  jobId: string;
  asset: JobAsset;
  layers: ReplacementLayerSpec[];
  start: number;
  end: number;
  disabled?: boolean;
  isLocked?: boolean;
  trimDirty?: boolean;
  rangeInvalid?: boolean;
  onSaveLayerBox: (layerId: string, box: EditBox | null) => Promise<boolean | undefined>;
}

export function MultiTargetSelection({
  jobId,
  asset,
  layers,
  start,
  end,
  disabled = false,
  isLocked = false,
  trimDirty = false,
  rangeInvalid = false,
  onSaveLayerBox,
}: Props) {
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeLayerId, setActiveLayerId] = useState<string>(layers[0]?.id ?? '');

  useEffect(() => {
    if (!layers.some((l) => l.id === activeLayerId)) {
      setActiveLayerId(layers[0]?.id ?? '');
    }
  }, [layers, activeLayerId]);

  const activeIndex = Math.max(
    0,
    layers.findIndex((l) => l.id === activeLayerId),
  );
  const activeLayer = layers[activeIndex];
  if (!activeLayer) return null;

  const panelId = `${baseId}-panel-${activeLayer.id}`;
  const activeTabId = `${baseId}-tab-${activeLayer.id}`;

  const handleTabKeyDown = (idx: number, e: React.KeyboardEvent) => {
    if (layers.length <= 1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % layers.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + layers.length) % layers.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = layers.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      const targetLayer = layers[nextIdx];
      if (targetLayer) {
        setActiveLayerId(targetLayer.id);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  return (
    <section className="wb-card" aria-label="多主体分色框选">
      <div className="wb-card-title">
        <span>多主体框选（为每个替换图层独立框选目标）</span>
        <span className="wb-badge wb-badge-muted">
          已框 {layers.filter((l) => Boolean(l.editBox)).length}/{layers.length} 个图层
        </span>
      </div>
      <div className="wb-multi-target-tabs" role="tablist" aria-label="切换框选图层">
        {layers.map((layer, idx) => {
          const color = LAYER_COLORS[idx % LAYER_COLORS.length]!;
          const markCount = editMarks(layer.editBox).length;
          const active = layer.id === activeLayer.id;
          return (
            <button
              key={layer.id}
              id={`${baseId}-tab-${layer.id}`}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`${baseId}-panel-${layer.id}`}
              tabIndex={active ? 0 : -1}
              className={`wb-layer-pill${active ? ' active' : ''}`}
              style={{ ['--layer-color' as string]: color }}
              disabled={disabled}
              onKeyDown={(e) => handleTabKeyDown(idx, e)}
              onClick={() => setActiveLayerId(layer.id)}
            >
              <span className="wb-layer-dot">#{idx + 1}</span>
              <span>{layer.label}</span>
              <span className="wb-muted">
                {markCount > 0 ? `已框 ${markCount} 帧` : '待框选'}
              </span>
            </button>
          );
        })}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={activeTabId}>
        <EditSelection
          key={JSON.stringify([jobId, asset.id, activeLayer.id, start, end, activeLayer.editBox, isLocked])}
          asset={asset}
          target={isPersonLayerKind(activeLayer.kind) ? 'person' : 'object'}
          start={start}
          end={end}
          saved={activeLayer.editBox}
          disabled={disabled}
          trimDirty={trimDirty}
          rangeInvalid={rangeInvalid}
          onSave={(box) => onSaveLayerBox(activeLayer.id, box)}
        />
      </div>
    </section>
  );
}
