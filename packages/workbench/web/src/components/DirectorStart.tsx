import { useEffect, useState, type ReactNode } from 'react';
import { directorChoices, directorFallbackChoices, nearestAspectRatio, visionModels } from '../../../shared/director-models.ts';
import type { GroupedModels, JobModels, JobRecord, VisionConsent } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import './Director.css';

export interface Direction {
  video?: Pick<JobModels, 'video' | 'videoResolution'>;
  vision?: Omit<VisionConsent,'updatedAt'>;
}

type Role = 'ref_video' | 'person_image';
interface Props {
  job: JobRecord;
  models: GroupedModels;
  blocked: boolean;
  errors: string[];
  uploading: string | null;
  progress: number;
  starting: boolean;
  trimControls?: ReactNode;
  trimPending?: boolean;
  onCancel: () => void;
  onUpload: (role: Role, file?: File) => void;
  onStart: (direction: Direction) => void;
  onAdvanced: () => void;
  children?: ReactNode;
}

export function DirectorStart({ job, models, blocked, errors, uploading, progress, starting, trimControls, trimPending, onCancel,
  onUpload, onAdvanced, onStart, children }: Props) {
  const [video, setVideo] = useState('');
  const [vision, setVision] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [dragOverRole, setDragOverRole] = useState<Role | null>(null);
  useEffect(() => {
    setEnabled(false);
  }, [job.trimStartSec, job.trimEndSec]);
  const clip = job.assets?.find(a => a.role === 'ref_video');
  const image = job.assets?.find(a => a.role === 'person_image');
  const duration = Number(Math.max(0, job.trimEndSec - job.trimStartSec).toFixed(6));
  const [aspect, setAspect] = useState(job.plan?.aspect);
  const strictChoices = directorChoices(models, Math.ceil(duration), aspect, job.models);
  const choices = strictChoices.length > 0 ? strictChoices : directorFallbackChoices(models, Math.ceil(duration), job.models);
  const selected = choices.find(c => c.id === video) ?? choices[0];
  const llms = visionModels(models, job.models.llm);
  const analyzer = llms.includes(vision) ? vision : llms[0];
  const scope = models.directorScope;
  const ready = Boolean(clip && image && !blocked && !trimPending && errors.length === 0);
  const disabledReason = !clip
    ? '请先上传原视频'
    : !image
      ? '请先上传新人物头像'
      : trimPending
        ? '选段已调整，请先保存或确认应用新区间'
        : errors[0] || (blocked ? '当前操作进行中，请稍候' : undefined);
  const upload = (role: Role, label: string, hint: string) => {
    const asset = role === 'ref_video' ? clip : image;
    const url = asset && withCacheBuster(asset.url, asset.id);
    return <label
      className={'dir-file' + (asset ? ' dir-loaded' : '') + (dragOverRole === role ? ' wb-upload-dragover' : '')}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        if (!blocked && dragOverRole !== role) setDragOverRole(role);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        if (dragOverRole === role) setDragOverRole(null);
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        setDragOverRole(null);
        if (blocked) return;
        const file = e.dataTransfer?.files?.[0];
        if (file) onUpload(role, file);
      }}
    >
      {url ? role === 'ref_video' ? <video muted playsInline preload="metadata" src={url}
        onLoadedMetadata={({currentTarget:v}) => { if (v.videoWidth && v.videoHeight) setAspect(nearestAspectRatio(v.videoWidth,v.videoHeight)); }} />
        : <img alt="目标头像" src={url} /> : <span className="dir-add" aria-hidden>＋</span>}
      <strong>{label}</strong>
      <span className="wb-muted">{uploading === role ? '正在上传 ' + progress + '%' : asset?.filename || hint}</span>
      <input id={`director-upload-${role}`} name={`director_${role}`} aria-label={label} type="file" disabled={blocked}
        accept={role === 'ref_video' ? '.mp4,.mov,.webm,.mkv,.m4v' : '.png,.jpg,.jpeg,.webp'}
        onChange={e => { onUpload(role, e.target.files?.[0]); e.target.value = ''; }} />
    </label>;
  };
  return <section className="wb-card dir-start" aria-label="AI 导演">
    <div className="wb-card-title"><span>AI 导演 · 一键换人</span>
      <button type="button" disabled={blocked} className="wb-btn wb-btn-sm" onClick={onAdvanced}>专业模式</button>
    </div>
    <div>自动找出主角，保留原声、衣服、动作和背景。下一步可逐镜确认。</div>
    <div className="dir-assets">
      {upload('ref_video', '原视频', '建议 4–15 秒')}
      {upload('person_image', '新人物头像', '清晰的单人正脸')}
    </div>
    {uploading && <button type="button" className="wb-btn" onClick={onCancel}>取消上传</button>}
    {clip && <span className="wb-muted">选段 {job.trimStartSec}–{job.trimEndSec} 秒
      {job.refVideoDurationSec && job.refVideoDurationSec > job.trimEndSec
        ? trimControls ? ' · 仅处理所选片段，可在下方或专业模式调整' : ' · 仅处理所选片段，可在专业模式调整'
        : ''}</span>}
    {trimControls}
    {trimPending && (
      <span className="wb-muted">选段已调整，请先等待自动保存或点击「确认应用新区间」后再启动分析。</span>
    )}
    {children}
    {clip && selected && <div className="dir-option">
      <label htmlFor="director-video">{video ? '生成模型' : '推荐生成模型'}</label>
      <select className="wb-select" id="director-video" name="directorVideo" disabled={blocked} value={selected.id}
        onChange={e => setVideo(e.target.value)}>
        {choices.map(c => <option value={c.id} key={c.id}>{c.id} · {c.size}</option>)}
      </select>
      <span className="wb-muted">{selected.reason.replace('仅可预检直传图片与视频，未开放真人资产库，出片以服务商审核为准', '使用原片和头像直接编辑，生成前将检查兼容性和费用')}</span>
    </div>}
    {clip && !selected && <div className="wb-alert-warn">暂无可推荐的生成模型。可先在本机分析，再到专业模式配置生成模型。</div>}
    {clip && analyzer && scope && <div className="dir-option">
      <label className="wb-row"><input id="director-vision" name="directorVision" type="checkbox" disabled={blocked || trimPending}
        checked={enabled && !trimPending} onChange={e => setEnabled(e.target.checked)} />用视觉大模型解读动作与情节</label>
      {enabled && !trimPending && <>
        <select id="director-vision-model" name="directorVisionModel" aria-label="视觉导演模型" className="wb-select" value={analyzer} disabled={blocked}
          onChange={e => setVision(e.target.value)}>
          {llms.map(id => <option key={id}>{id}</option>)}
        </select>
        <div className="wb-alert-warn">生成方案时向当前 MaaS 发送最多 8 张原片关键帧和位置描述，不含原声与头像。分析单独计费，按平台实际用量结算。</div>
      </>}
    </div>}
    {errors.map(error => <div key={error} className="wb-alert-err">{error}</div>)}
    <button className="wb-btn wb-btn-primary dir-start-btn" disabled={!ready} title={!ready ? disabledReason : undefined} type="button"
      onClick={() => ready && onStart({
        video: selected && { video:selected.id, videoResolution:selected.size },
        vision: clip && enabled && !trimPending && analyzer && scope ? { model: analyzer, scope, asset:clip.id,
          start:job.trimStartSec, end:job.trimEndSec } : undefined,
      })}>
      {starting ? '正在启动…' : enabled && !trimPending && analyzer && scope ? '同意付费分析并生成复刻方案' : '本地生成复刻方案'}
    </button>
    <span className="wb-muted">先核对人物和预算，再决定是否生成视频。换商品、改文案或调整裁切请进入专业模式。</span>
  </section>;
}
