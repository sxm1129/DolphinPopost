import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { EditorController } from '../contracts';
import type { CropRequest } from './PageDesign';
import { frameElement } from './frame-dom';
import { useT } from './i18n';
import { useDismissable } from './dismiss';

export async function preservedBackground(
  node: HTMLElement | null,
  size: { width: number; height: number },
  target: { width: number; height: number },
  offset: { x: number; y: number },
): Promise<Record<string, string>> {
  const style = node?.ownerDocument.defaultView?.getComputedStyle(node);
  const match = /^url\(["']?(.*?)["']?\)$/.exec(style?.backgroundImage ?? '');
  if (!style || !match?.[1]) return {};
  if (!['cover', 'contain'].includes(style.backgroundSize)) {
    if (!/^[-.\d]+px$/.test(style.backgroundPositionX) || !/^[-.\d]+px$/.test(style.backgroundPositionY)) return {};
    return { 'background-position': `${parseFloat(style.backgroundPositionX) - offset.x}px ${parseFloat(style.backgroundPositionY) - offset.y}px` };
  }
  const image = new Image();
  image.src = match[1];
  try { await image.decode(); } catch { return {}; }
  const { naturalWidth, naturalHeight } = image;
  if (!naturalWidth || !naturalHeight) return {};
  const isCover = style.backgroundSize === 'cover';
  const ratio = isCover
    ? Math.max(size.width / naturalWidth, size.height / naturalHeight, target.width / naturalWidth, target.height / naturalHeight)
    : Math.min(size.width / naturalWidth, size.height / naturalHeight);
  const width = naturalWidth * ratio;
  const height = naturalHeight * ratio;
  const position = (value: string, space: number) => value.endsWith('%') ? space * parseFloat(value) / 100 : parseFloat(value) || 0;
  const spaceW = (isCover ? Math.max(size.width, target.width) : size.width) - width;
  const spaceH = (isCover ? Math.max(size.height, target.height) : size.height) - height;
  const rawX = position(style.backgroundPositionX, spaceW) - offset.x;
  const rawY = position(style.backgroundPositionY, spaceH) - offset.y;
  const posX = isCover ? Math.min(0, Math.max(target.width - width, rawX)) : rawX;
  const posY = isCover ? Math.min(0, Math.max(target.height - height, rawY)) : rawY;
  return {
    'background-size': `${width}px ${height}px`,
    'background-position': `${posX}px ${posY}px`,
  };
}

export function PageResize({ request, controller, scale, onClose }: {
  request: CropRequest; controller: EditorController; scale: number; onClose(): void;
}) {
  const t = useT();
  const current = controller.pageSize();
  const maxX = Math.max(0, current.width - request.width);
  const maxY = Math.max(0, current.height - request.height);
  const [offset, setOffset] = useState({ x: Math.round(maxX / 2), y: Math.round(maxY / 2) });
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const genRef = useRef(0);
  const applyingRef = useRef(false);
  const [applying, setApplying] = useState(false);
  useEffect(() => () => {
    genRef.current += 1;
    applyingRef.current = false;
  }, [request.pageId, request.width, request.height]);
  const cancel = () => {
    genRef.current += 1;
    applyingRef.current = false;
    setApplying(false);
    onClose();
  };
  useDismissable(true, cancel);
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !drag.current) return;
    const start = drag.current;
    setOffset({
      x: Math.round(Math.max(0, Math.min(maxX, start.left + (event.clientX - start.x) / scale))),
      y: Math.round(Math.max(0, Math.min(maxY, start.top + (event.clientY - start.y) / scale))),
    });
  };
  const apply = async () => {
    if (applyingRef.current) return;
    const gen = ++genRef.current;
    applyingRef.current = true;
    setApplying(true);
    try {
      const { pageId, width, height } = request;
      const children = controller.index().elements.get(pageId)?.children ?? [];
      const shifts = offset.x === 0 && offset.y === 0 ? [] : children.flatMap((id) => {
        const node = frameElement(id);
        const css = node?.ownerDocument.defaultView?.getComputedStyle(node);
        if (!css || css.display === 'none' || node?.tagName === 'STYLE') return [];
        const transform = css.transform === 'none' ? '' : ` ${css.transform}`;
        return [{ kind: 'setStyle' as const, id, props: { transform: `translate(${-offset.x}px, ${-offset.y}px)${transform}` } }];
      });
      const background = await preservedBackground(frameElement(pageId), current, { width, height }, offset);
      if (genRef.current !== gen) return;
      if (controller.getSnapshot().currentPageId !== pageId) {
        genRef.current += 1;
        applyingRef.current = false;
        onClose();
        return;
      }
      controller.applyBatch([
        { kind: 'setAttr', id: pageId, name: 'data-popost-width', value: String(width) },
        { kind: 'setAttr', id: pageId, name: 'data-popost-height', value: String(height) },
        { kind: 'setStyle', id: pageId, props: { width: `${width}px`, height: `${height}px`, overflow: 'hidden', ...background } },
        ...shifts,
      ], 'resize page');
      genRef.current += 1;
      applyingRef.current = false;
      onClose();
    } finally {
      if (genRef.current === gen) {
        applyingRef.current = false;
        setApplying(false);
      }
    }
  };
  return (
    <div className="page-resize-layer">
      <div className="page-resize-actions">
        <button type="button" className="btn" onClick={cancel}>{t('design.cancel')}</button>
        <button type="button" className="btn primary" disabled={applying} onClick={() => void apply()}>{t('design.apply')}</button>
        <span>{request.width} × {request.height} px</span>
      </div>
      <div className="page-resize-hit" onPointerDown={(event) => {
        drag.current = { x: event.clientX, y: event.clientY, left: offset.x, top: offset.y };
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={move}>
        <div className="page-resize-frame" style={{ width: request.width * scale, height: request.height * scale, left: offset.x * scale, top: offset.y * scale }} />
      </div>
    </div>
  );
}
