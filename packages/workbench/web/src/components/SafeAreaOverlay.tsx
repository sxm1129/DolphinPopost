import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  getSafeAreaPresetMeta,
  resolveSafeArea,
  SAFE_AREA_OPTIONS,
  type SafeAreaPresetId,
} from '../../../shared/safe-area.ts';

interface ToolbarProps {
  value: SafeAreaPresetId;
  onChange: (next: SafeAreaPresetId) => void;
  compact?: boolean;
  label?: string;
}

export function SafeAreaToolbar({
  value,
  onChange,
  compact = false,
  label = '安全区遮罩',
}: ToolbarProps) {
  const id = useId();
  const meta = getSafeAreaPresetMeta(value);
  return (
    <div className={`wb-safe-toolbar${compact ? ' wb-safe-toolbar-compact' : ''}`}>
      <label className="wb-safe-toolbar-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        name="safeAreaPreset"
        className="wb-select wb-safe-select"
        value={value}
        title={meta?.description ?? '显示各短视频平台 UI 遮挡区域安全框'}
        onChange={(e) => onChange(e.target.value as SafeAreaPresetId)}
      >
        {SAFE_AREA_OPTIONS.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
}

interface ContainedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function computeContainedMediaRect(
  containerW: number,
  containerH: number,
  mediaW: number,
  mediaH: number,
): ContainedRect | null {
  if (
    !Number.isFinite(containerW) ||
    !Number.isFinite(containerH) ||
    !Number.isFinite(mediaW) ||
    !Number.isFinite(mediaH) ||
    containerW <= 0 ||
    containerH <= 0 ||
    mediaW <= 0 ||
    mediaH <= 0
  ) {
    return null;
  }
  const scale = Math.min(containerW / mediaW, containerH / mediaH);
  const width = mediaW * scale;
  const height = mediaH * scale;
  return {
    left: (containerW - width) / 2,
    top: (containerH - height) / 2,
    width,
    height,
  };
}

interface FrameProps {
  preset: SafeAreaPresetId;
  canvas: { width: number; height: number };
  children: ReactNode;
  className?: string;
}

export function SafeAreaFrame({ preset, canvas, children, className }: FrameProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [measuredMedia, setMeasuredMedia] = useState<{ width: number; height: number } | null>(null);
  const [overlayRect, setOverlayRect] = useState<ContainedRect | null>(null);

  useEffect(() => {
    if (preset === 'off') {
      setOverlayRect(null);
      return;
    }
    const container = frameRef.current;
    if (!container) return;
    const media = container.querySelector<HTMLVideoElement | HTMLImageElement>('video, img');
    let lastMediaW = -1;
    let lastMediaH = -1;
    let lastOverlay: ContainedRect | null | undefined;
    const measure = () => {
      const target = media ?? container;
      const boxW = target.clientWidth || container.clientWidth;
      const boxH = target.clientHeight || container.clientHeight;
      let mediaW = canvas.width;
      let mediaH = canvas.height;
      let nextMeasured: { width: number; height: number } | null = null;
      if (media instanceof HTMLVideoElement && media.videoWidth > 0 && media.videoHeight > 0) {
        mediaW = media.videoWidth;
        mediaH = media.videoHeight;
        nextMeasured = { width: mediaW, height: mediaH };
      } else if (media instanceof HTMLImageElement && media.naturalWidth > 0 && media.naturalHeight > 0) {
        mediaW = media.naturalWidth;
        mediaH = media.naturalHeight;
        nextMeasured = { width: mediaW, height: mediaH };
      }
      const nextW = nextMeasured?.width ?? 0;
      const nextH = nextMeasured?.height ?? 0;
      if (nextW !== lastMediaW || nextH !== lastMediaH) {
        lastMediaW = nextW;
        lastMediaH = nextH;
        setMeasuredMedia((prev) => {
          if (nextMeasured === null) return prev === null ? prev : null;
          return prev && prev.width === nextMeasured.width && prev.height === nextMeasured.height
            ? prev
            : nextMeasured;
        });
      }
      const next = computeContainedMediaRect(boxW, boxH, mediaW, mediaH);
      const overlayUnchanged =
        lastOverlay !== undefined &&
        (lastOverlay === null && next === null
          ? true
          : Boolean(
              lastOverlay &&
                next &&
                lastOverlay.left === next.left &&
                lastOverlay.top === next.top &&
                lastOverlay.width === next.width &&
                lastOverlay.height === next.height,
            ));
      if (!overlayUnchanged) {
        lastOverlay = next;
        setOverlayRect((prev) => {
          if (!prev && !next) return prev;
          if (
            prev &&
            next &&
            prev.left === next.left &&
            prev.top === next.top &&
            prev.width === next.width &&
            prev.height === next.height
          ) {
            return prev;
          }
          return next;
        });
      }
    };
    measure();
    if (media) {
      media.addEventListener('loadedmetadata', measure);
      media.addEventListener('load', measure);
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(container);
    if (media && ro) ro.observe(media);
    return () => {
      if (media) {
        media.removeEventListener('loadedmetadata', measure);
        media.removeEventListener('load', measure);
      }
      ro?.disconnect();
    };
  }, [preset, canvas.width, canvas.height]);

  const effectiveCanvas = measuredMedia ?? canvas;
  const box = resolveSafeArea(effectiveCanvas, preset);
  const meta = getSafeAreaPresetMeta(preset);
  if (!box || !meta) {
    return <>{children}</>;
  }
  const [x, y, w, h] = box;
  const orientation = effectiveCanvas.height > effectiveCanvas.width ? '竖屏' : '横/方屏';
  const overlayStyle = overlayRect
    ? {
        left: `${overlayRect.left.toFixed(1)}px`,
        top: `${overlayRect.top.toFixed(1)}px`,
        width: `${overlayRect.width.toFixed(1)}px`,
        height: `${overlayRect.height.toFixed(1)}px`,
        right: 'auto',
        bottom: 'auto',
      }
    : undefined;
  return (
    <div ref={frameRef} className={`wb-safe-frame${className ? ` ${className}` : ''}`} data-safe-area-preset={preset}>
      {children}
      <div className="wb-safe-overlay" style={overlayStyle} aria-hidden="true">
        <div
          className="wb-safe-box"
          style={{
            left: `${(x * 100).toFixed(2)}%`,
            top: `${(y * 100).toFixed(2)}%`,
            width: `${(w * 100).toFixed(2)}%`,
            height: `${(h * 100).toFixed(2)}%`,
            boxShadow:
              'inset 0 0 0 1px rgba(255, 255, 255, 0.42), 0 0 0 1px rgba(15, 23, 42, 0.5), 0 0 0 9999px rgba(0, 0, 0, 0.34)',
          }}
        >
          <span className="wb-safe-label">
            {meta.label} 安全区 · {orientation}
          </span>
        </div>
      </div>
    </div>
  );
}
