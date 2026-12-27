import { SCENARIO_PRESETS, type ScenarioPreset } from '../../../shared/recipe.ts';
import './ScenarioLauncher.css';

export type LauncherPresetId = (typeof SCENARIO_PRESETS)[number]['id'];

interface Props {
  /** 'welcome' renders standalone CTA cards on empty home; 'selector' renders choice cards in Step 1. */
  variant: 'welcome' | 'selector';
  activePreset?: ScenarioPreset;
  freeEditActive?: boolean;
  disabled?: boolean;
  onSelect: (preset: LauncherPresetId) => void;
  onFreeEdit?: () => void;
}

const WELCOME_CTA: Record<LauncherPresetId, string> = {
  portrait_swap: '+ 新建一键换人任务',
  product_swap: '+ 新建一键换品任务',
  portrait_and_product: '+ 新建换人+换品任务',
  viral_remake: '+ 新建爆款复刻任务',
  overseas_dub: '+ 新建出海换声任务',
};

const DISPLAY_TITLE: Record<LauncherPresetId, string> = {
  portrait_swap: '一键换人（4–15s）',
  product_swap: '一键换品（4–15s）',
  portrait_and_product: '同片换人 + 换品（4–15s）',
  viral_remake: '按镜头爆款复刻（改脚本/配音/分屏，最长 60s）',
  overseas_dub: '出海翻译换声（保 BGM · 擦字幕）',
};

const SELECTOR_ORDER: readonly LauncherPresetId[] = [
  'viral_remake',
  'portrait_swap',
  'product_swap',
  'portrait_and_product',
  'overseas_dub',
];

const SELECTOR_IDS: Record<LauncherPresetId, string> = {
  viral_remake: 'step1-remake',
  portrait_swap: 'step1-portrait',
  product_swap: 'step1-product-swap',
  portrait_and_product: 'step1-portrait-and-product',
  overseas_dub: 'step1-overseas-dub',
};

export function ScenarioLauncher({
  variant,
  activePreset,
  freeEditActive = false,
  disabled = false,
  onSelect,
  onFreeEdit,
}: Props) {
  const byId = new Map(SCENARIO_PRESETS.map((p) => [p.id, p]));

  if (variant === 'welcome') {
    return (
      <section className="wb-scenario-grid-wrap" aria-label="爆款视频复刻主流程入口">
        <div className="wb-scenario-grid">
          {SCENARIO_PRESETS.map((preset) => {
            const isPrimary = preset.id === 'viral_remake';
            return (
              <article key={preset.id} className={`wb-entry-card${isPrimary ? ' active' : ''}`}>
                <div className="wb-entry-card-head">
                  <strong>{DISPLAY_TITLE[preset.id]}</strong>
                  <span className={`wb-badge ${isPrimary ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
                    {preset.badge}
                  </span>
                </div>
                <p className="wb-muted">{preset.description}</p>
                <button
                  type="button"
                  className={`wb-btn${isPrimary ? ' wb-btn-primary' : ''}`}
                  disabled={disabled}
                  onClick={() => onSelect(preset.id)}
                >
                  {WELCOME_CTA[preset.id]}
                </button>
              </article>
            );
          })}
        </div>
      </section>
    );
  }

  const focusIds = [...SELECTOR_ORDER.map((id) => SELECTOR_IDS[id]), ...(onFreeEdit ? ['step1-source-edit'] : [])];
  const handleRovingKey = (currentId: string, e: React.KeyboardEvent) => {
    const idx = focusIds.indexOf(currentId);
    if (idx < 0) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      document.getElementById(focusIds[(idx + 1) % focusIds.length]!)?.focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      document.getElementById(focusIds[(idx - 1 + focusIds.length) % focusIds.length]!)?.focus();
    }
  };

  return (
    <div className="wb-scenario-grid-wrap" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="wb-scenario-grid" role="group" aria-label="创作模式">
        {SELECTOR_ORDER.map((presetId) => {
          const preset = byId.get(presetId)!;
          const controlId = SELECTOR_IDS[presetId];
          const checked = !freeEditActive && activePreset === presetId;
          if (presetId === 'portrait_swap') {
            return (
              <button
                key={presetId}
                id={controlId}
                type="button"
                aria-pressed={checked}
                className={`wb-entry-card wb-entry-card-btn wb-scenario-card${checked ? ' active' : ''}${disabled ? ' disabled' : ''}`}
                disabled={disabled}
                onKeyDown={(e) => handleRovingKey(controlId, e)}
                onClick={() => onSelect(presetId)}
              >
                <div className="wb-scenario-head">
                  <strong>{DISPLAY_TITLE[presetId]}</strong>
                  <span className={`wb-badge ${checked ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
                    {checked ? '当前模式' : preset.badge}
                  </span>
                </div>
                <p className="wb-scenario-desc">{preset.description}</p>
              </button>
            );
          }
          return (
            <label
              key={presetId}
              className={`wb-entry-card wb-entry-card-btn wb-scenario-card${checked ? ' active' : ''}${disabled ? ' disabled' : ''}`}
            >
              <input
                id={controlId}
                type="radio"
                name="replication-mode"
                className="wb-scenario-radio"
                value={presetId}
                checked={checked}
                disabled={disabled}
                onKeyDown={(e) => handleRovingKey(controlId, e)}
                onChange={() => onSelect(presetId)}
              />
              <div className="wb-scenario-head">
                <strong>{DISPLAY_TITLE[presetId]}</strong>
                <span className={`wb-badge ${checked ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
                  {checked ? '当前模式' : preset.badge}
                </span>
              </div>
              <p className="wb-scenario-desc">{preset.description}</p>
            </label>
          );
        })}
      </div>
      {onFreeEdit && (
        <div className="wb-row" style={{ justifyContent: 'flex-end' }}>
          <label className={`wb-slot-check${freeEditActive ? ' active' : ''}`} htmlFor="step1-source-edit">
            <input
              id="step1-source-edit"
              type="radio"
              name="replication-mode"
              value="source_edit"
              checked={freeEditActive}
              disabled={disabled}
              onKeyDown={(e) => handleRovingKey('step1-source-edit', e)}
              onChange={() => onFreeEdit()}
            />
            <span>原视频自由编辑（专业模式）</span>
          </label>
        </div>
      )}
    </div>
  );
}
