import { assessDirectEdit, rankPortraitModels } from '../../../shared/portrait-model.ts';
import type { GroupedModels, JobModels } from '../../../shared/types.ts';

type Resolution = JobModels['videoResolution'];

export function portraitChoice(models: GroupedModels, selected: string, resolution: Resolution, seconds: number,
  aspect?: string) {
  const meta = models.meta?.[selected];
  const current = assessDirectEdit(meta, resolution, seconds);
  const ranked = rankPortraitModels(models, selected, resolution, seconds, assessDirectEdit);
  const matches = models.editHistory?.filter(item => item.seconds === seconds &&
    item.resolution.toUpperCase() === resolution && (!aspect || item.aspect === aspect));
  const candidates = ranked.filter(row => row.status === 'edit' || row.status === 'candidate' || row.direct ||
      (row.status === 'unknown' && models.video.includes(row.id) && matches?.some(item => item.model === row.id)))
    .map(row => ({ ...row, success: matches?.find(item => item.model === row.id) }))
    .sort((a, b) => Number(!!b.success) - Number(!!a.success) ||
      Number(b.success?.model === selected) - Number(a.success?.model === selected));
  const proven = candidates.find(row => row.success);
  // Advertised tiers are a guide to detail, never a measure of model quality.
  const options = ranked.map(row => {
    const cap = models.meta?.[row.id];
    const size = (['1080P', '720P', '480P'] as const).find(value =>
      (cap?.supportedResolutions ?? cap?.resolutions)?.some(t => t.toUpperCase() === value) &&
      assessDirectEdit(cap, value, seconds).status !== 'blocked');
    return { id: row.id, size: size ?? resolution,
      status: size ? assessDirectEdit(cap, size, seconds).status : row.status };
  }).filter(row => row.status === 'edit' || row.status === 'candidate');
  options.sort((a,b) => a.status === b.status ? parseInt(b.size) - parseInt(a.size)
    : a.status === 'edit' ? -1 : 1);
  const top = proven ? { id: proven.id, size: resolution } : current.direct ? undefined : options[0];
  const suggestion = top && (selected !== top.id || resolution !== top.size) ? top : null;
  const unknown = [
    current.status !== 'blocked' && !meta?.supportsVideoEdit && '未声明整段编辑',
    current.status !== 'blocked' && !meta?.maxDurationSec && '未声明时长上限',
  ].filter(Boolean).join('、');
  return { current, selected, resolution, candidates, suggestion, unknown, seconds, success: proven?.success,
    noLibrary: meta?.supportsRealPersonAssets === false };
}

type Choice = ReturnType<typeof portraitChoice>;

export function PortraitModel({ choice, disabled, onApply }: {
  choice: Choice;
  disabled?: boolean;
  onApply?: (id: string, size: Resolution) => void;
}) {
  const { current, selected, resolution, suggestion, unknown, seconds, success, noLibrary } = choice;
  const blocked = current.status === 'blocked';
  return <div className="wb-field" role="status" style={{ overflowWrap: 'anywhere' }}>
    <div className="wb-row">
      <strong className="wb-label">一键换人 · {selected || '未选择模型'} · {resolution}</strong>
      <span className={'wb-badge ' + (blocked ? 'wb-badge-warn' : 'wb-badge-muted')}>
        {blocked ? current.reason : current.direct ? '需直传预检' : current.status === 'edit' ? '已声明原视频编辑' :
          current.status === 'candidate' ? '支持真人、图像与视频输入' : '能力信息不完整'}
      </span>
    </div>
    {current.direct ? <span className="wb-muted">{current.reason}。</span>
      : blocked ? <span className="wb-muted">
        {noLibrary && '未开放真人资产库。'}{!onApply && '仍可检查本地缓存。若需重新生成，'}请在步骤①更换模型或调整视频参数。
      </span>
      : (unknown || current.status === 'unknown') && <span className="wb-muted">
        {unknown && 'MaaS ' + unknown + '，'}请确认模型支持真人素材且可按头像编辑 {seconds} 秒原片。
      </span>}
    {success && (onApply || success.model === selected) && <span className="wb-muted">
      本机曾用 {success.model} 换人成功（{success.seconds} 秒 · {success.resolution} · {success.aspect}）。
    </span>}
    {onApply && suggestion && <div className="wb-row">
      <button type="button" className="wb-btn wb-btn-sm" disabled={disabled}
        style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
        onClick={() => onApply(suggestion.id, suggestion.size)}>
        应用 {suggestion.id} · {suggestion.size}
      </button>
      <span className="wb-muted">{!success && '按编辑能力和分辨率筛选，'}切换可能增加费用。仅修改本任务。</span>
    </div>}
  </div>;
}
