/** Read-only access to the edit frame's DOM (same-origin, SPEC section 6) for facts the controller does not expose. */
import { PP_ID_ATTR } from '../core/preview';
import type { SpecifiedBoxLayout } from './logic/geometry';

export function frameElement(id: string): HTMLElement | null {
  const frame = document.getElementById('frame') as HTMLIFrameElement | null;
  const doc = frame?.contentDocument;
  return doc ? doc.querySelector<HTMLElement>(`[${PP_ID_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`) : null;
}

const PROP_TO_KEY: Readonly<Record<string, keyof SpecifiedBoxLayout>> = {
  left: 'left',
  'inset-inline-start': 'left',
  right: 'right',
  'inset-inline-end': 'right',
  top: 'top',
  'inset-block-start': 'top',
  bottom: 'bottom',
  'inset-block-end': 'bottom',
  width: 'width',
  'inline-size': 'width',
  height: 'height',
  'block-size': 'height',
};

/**
 * Inspect whether `left`/`right`/`top`/`bottom`/`width`/`height` are authored (non-`auto`) in matched stylesheet
 * rules or inline style, distinguishing real inset constraints (`inset: 0`, `right: 40px`) from CSSOM resolved values.
 * Returns null when the edit iframe is unavailable (e.g. unit tests using a mock controller).
 */
export function specifiedBoxLayout(id: string): SpecifiedBoxLayout | null {
  const el = frameElement(id);
  const doc = el?.ownerDocument;
  const win = doc?.defaultView as (Window & typeof globalThis) | null | undefined;
  if (!el || !doc) return null;

  const MediaRule = win?.CSSMediaRule ?? (typeof CSSMediaRule !== 'undefined' ? CSSMediaRule : undefined);
  const SupportsRule = win?.CSSSupportsRule ?? (typeof CSSSupportsRule !== 'undefined' ? CSSSupportsRule : undefined);
  const cssApi = win?.CSS ?? (typeof CSS !== 'undefined' ? CSS : undefined);

  const normal: Partial<Record<keyof SpecifiedBoxLayout, string>> = {};
  const important: Partial<Record<keyof SpecifiedBoxLayout, string>> = {};

  const record = (decl: CSSStyleDeclaration): void => {
    for (let i = 0; i < decl.length; i++) {
      const prop = decl[i];
      if (!prop) continue;
      const key = PROP_TO_KEY[prop.toLowerCase()];
      if (!key) continue;
      const val = decl.getPropertyValue(prop).trim();
      if (!val) continue;
      if (decl.getPropertyPriority(prop) === 'important') {
        important[key] = val;
      } else {
        normal[key] = val;
      }
    }
  };

  const walkRules = (rules: CSSRuleList): void => {
    for (const rule of Array.from(rules)) {
      if ('selectorText' in rule && 'style' in rule) {
        const styleRule = rule as CSSStyleRule;
        try {
          if (el.matches(styleRule.selectorText)) record(styleRule.style);
        } catch {
          // Ignore selectors unsupported by Element.matches (e.g. pseudo-elements).
        }
      } else if ('cssRules' in rule) {
        const group = rule as CSSGroupingRule;
        if ('conditionText' in group) {
          const cond = (group as CSSConditionRule).conditionText;
          if (MediaRule && group instanceof MediaRule) {
            if (win?.matchMedia && !win.matchMedia(cond).matches) continue;
          } else if (SupportsRule && group instanceof SupportsRule) {
            if (cssApi?.supports && !cssApi.supports(cond)) continue;
          }
        }
        walkRules(group.cssRules);
      }
    }
  };

  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      if (sheet.cssRules) walkRules(sheet.cssRules);
    } catch {
      // Cross-origin stylesheet; skip safely.
    }
  }
  record(el.style);

  const isSpecified = (key: keyof SpecifiedBoxLayout): boolean => {
    const val = (important[key] ?? normal[key] ?? '').toLowerCase();
    return Boolean(val && val !== 'auto' && val !== 'initial' && val !== 'unset' && val !== 'revert');
  };

  return {
    left: isSpecified('left'),
    right: isSpecified('right'),
    top: isSpecified('top'),
    bottom: isSpecified('bottom'),
    width: isSpecified('width'),
    height: isSpecified('height'),
  };
}

/** Natural pixel size of an image block as the frame loaded it; null until it has loaded. */
export function naturalSizeOf(id: string): { width: number; height: number } | null {
  const el = frameElement(id);
  if (el?.tagName !== 'IMG') return null;
  const img = el as HTMLImageElement;
  return img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null;
}

/**
 * Resolve once the edit frame has laid out and its pending web fonts have loaded (capped at `maxMs`), so a font
 * choice only counts as done when the new family actually renders. When `family` is given, every declared face of
 * that family (e.g. the bold cut) is loaded too, so toggling weight afterwards does not flash a fallback. Never rejects.
 */
export async function frameFontsSettled(family?: string, maxMs = 8000): Promise<void> {
  const frame = document.getElementById('frame') as HTMLIFrameElement | null;
  const win = frame?.contentWindow;
  const doc = frame?.contentDocument as (Document & { fonts?: FontFaceSet }) | null | undefined;
  if (!win || !doc?.fonts) return;
  const settle = async (): Promise<void> => {
    await new Promise<void>((resolve) => win.requestAnimationFrame(() => resolve()));
    await doc.fonts?.ready;
    if (!family) return;
    const faces = [...(doc.fonts as unknown as Iterable<FontFace>)].filter((f) => f.family.replace(/^["']|["']$/g, '') === family);
    await Promise.all(faces.map((f) => f.load().catch(() => undefined)));
  };
  await Promise.race([settle().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, maxMs))]);
}
