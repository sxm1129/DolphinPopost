/**
 * Safe-area ratio model aligned with skills/popost/src/video/preview/shell/model.ts:90-94.
 * Generic portrait leaves 6% left, 8% top, 12% right (button column) and 20% bottom (captions);
 * landscape and square use the 5% broadcast title-safe margin.
 */
export type SafeAreaPresetId = 'off' | 'generic' | 'tiktok' | 'reels' | 'douyin' | 'shorts';

/** Normalized [x, y, w, h] box inside the frame (0..1). */
export type SafeAreaBox = readonly [x: number, y: number, w: number, h: number];

export interface SafeAreaPresetMeta {
  id: Exclude<SafeAreaPresetId, 'off'>;
  label: string;
  description: string;
  portrait: SafeAreaBox;
  landscape: SafeAreaBox;
}

export const SAFE_AREA_PRESETS: readonly SafeAreaPresetMeta[] = [
  {
    id: 'generic',
    label: '通用竖屏',
    description: '对齐 Studio safeArea：顶 8% / 底 20% / 左 6% / 右 12%（横屏/方屏四边 5%）',
    portrait: [0.06, 0.08, 0.82, 0.72],
    landscape: [0.05, 0.05, 0.9, 0.9],
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    description: '避让顶栏 10%、右侧互动栏 18% 与底部文案/配乐区 25%',
    portrait: [0.06, 0.1, 0.76, 0.65],
    landscape: [0.05, 0.05, 0.9, 0.9],
  },
  {
    id: 'reels',
    label: 'Reels',
    description: '避让顶部标题 12%、右侧图标列 16% 与底部按钮文案区 24%',
    portrait: [0.06, 0.12, 0.78, 0.64],
    landscape: [0.05, 0.05, 0.9, 0.9],
  },
  {
    id: 'douyin',
    label: '抖音',
    description: '避让顶部搜索栏 11%、右侧头像点赞列 17% 与底部描述/小黄车区 26%',
    portrait: [0.06, 0.11, 0.77, 0.63],
    landscape: [0.05, 0.05, 0.9, 0.9],
  },
  {
    id: 'shorts',
    label: 'Shorts',
    description: '避让顶部操作栏 10%、右侧互动按钮 16% 与底部频道订阅区 22%',
    portrait: [0.05, 0.1, 0.79, 0.68],
    landscape: [0.05, 0.05, 0.9, 0.9],
  },
] as const;

export const SAFE_AREA_OPTIONS: ReadonlyArray<{ id: SafeAreaPresetId; label: string }> = [
  { id: 'off', label: '关闭遮罩' },
  ...SAFE_AREA_PRESETS.map((p) => ({ id: p.id, label: p.label })),
];

export function resolveSafeArea(
  canvas: { width: number; height: number },
  preset: SafeAreaPresetId = 'generic',
): SafeAreaBox | null {
  if (preset === 'off') return null;
  const meta = SAFE_AREA_PRESETS.find((p) => p.id === preset) ?? SAFE_AREA_PRESETS[0]!;
  return canvas.height > canvas.width ? meta.portrait : meta.landscape;
}

export function getSafeAreaPresetMeta(preset: SafeAreaPresetId): SafeAreaPresetMeta | null {
  if (preset === 'off') return null;
  return SAFE_AREA_PRESETS.find((p) => p.id === preset) ?? null;
}

export function parseAspectCanvas(aspect?: string | null): { width: number; height: number } | null {
  if (!aspect) return null;
  const m = /^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/i.exec(aspect.trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

export function inferCanvasSize(
  plan?: { canvasWidth?: number; canvasHeight?: number; aspect?: string } | null,
  measured?: { width: number; height: number } | null,
): { width: number; height: number } {
  if (
    measured &&
    Number.isFinite(measured.width) &&
    Number.isFinite(measured.height) &&
    measured.width > 0 &&
    measured.height > 0
  ) {
    return { width: measured.width, height: measured.height };
  }
  if (
    plan &&
    typeof plan.canvasWidth === 'number' &&
    typeof plan.canvasHeight === 'number' &&
    plan.canvasWidth > 0 &&
    plan.canvasHeight > 0
  ) {
    return { width: plan.canvasWidth, height: plan.canvasHeight };
  }
  return parseAspectCanvas(plan?.aspect) ?? { width: 9, height: 16 };
}
