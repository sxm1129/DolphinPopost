import type { PreviewState } from '../../protocol';
import { textStyle } from '../../../presets/text-styles';
import { getStageBridge } from '../stage-bridge';
import { isObj, type EditOp } from './source';

/** Measure with the loaded project font inside the isolated /page iframe, then persist the fitted size in the same undo step. */
export const fitTextEdit = async (state: PreviewState | null, op: EditOp): Promise<EditOp> => {
  if (!state?.resolved || op.op !== 'set' || op.path[0] !== 'tracks' || op.path[2] !== 'text' || typeof op.value !== 'string') return op;
  const source = isObj(state.source) ? state.source : {};
  const track = Array.isArray(source.tracks) ? source.tracks[Number(op.path[1])] : undefined;
  if (!isObj(track) || track.type !== 'text') return op;
  const item = state.resolved.items.find((it) => it.id === track.id);
  const bridge = getStageBridge(document.querySelector<HTMLIFrameElement>('#page'));
  if (!bridge || !item?.style) return op;
  const fittedRatio = await bridge.requestFitText({
    trackId: String(track.id),
    text: op.value,
    width: item.box[2] * state.resolved.canvas.width,
    height: item.box[3] * state.resolved.canvas.height,
    maxFontSize: item.style.size * state.resolved.canvas.height,
    letterSpacing: item.style.letterSpacing ?? 0,
  });
  if (fittedRatio === null) return op;
  const { font: _font, ...preset } = textStyle(typeof track.style === 'string' ? track.style as Parameters<typeof textStyle>[0] : undefined);
  const style = isObj(track.style) ? track.style : preset;
  return { op: 'set', path: ['tracks', Number(op.path[1])], value: { ...track, text: op.value,
    style: { ...style, size: fittedRatio } } };
};
