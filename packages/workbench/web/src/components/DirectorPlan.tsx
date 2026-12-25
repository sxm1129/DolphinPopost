import { useState } from 'react';
import { trackAt, type DirectorPlan, type EditTrack, type JobAsset } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import './Director.css';

const reasons = { anchor:'主角', motion:'局部快动', recovery:'重新出现', coverage:'补帧' };

export function DirectorReview({ plan, clip, track }: { plan: DirectorPlan; clip?: JobAsset; track?: EditTrack }) {
  const [all, setAll] = useState(false);
  const [selected, setSelected] = useState<Record<number,number>>({});
  const sampled = all ? plan.scenes : plan.scenes.slice(0, 6);
  return <section className="dir-plan" aria-label="导演分镜">
    <div className="wb-card-title"><strong>核对主角与分镜</strong>
      <span className="wb-badge wb-badge-accent">{plan.mode === 'vision' ? plan.model : '本地轨迹分析'}</span>
    </div>
    <p>{plan.summary}</p>
    {plan.warning && <p className="wb-alert-warn">{plan.warning}</p>}
    <p className="wb-muted">绿色框标出要替换的人物。选错时，请回到第一步框选。下方为原片抽帧，仍需核对遮挡。</p>
    {sampled.map((scene, i) => {
      const frames = scene.keyframes ?? [];
      const at = frames.find(f => f.atSec === selected[i])?.atSec ?? scene.sampleSec;
      const box = track && trackAt(track, at)?.box;
      return <article key={i} className="dir-shot">
        {clip && <div className="dir-shot-frame">
          <video key={clip.id + ':' + at} aria-label={'第 ' + (i+1) + ' 镜目标预览'}
            muted playsInline preload="auto" src={withCacheBuster(clip.url, clip.id)}
            onLoadedMetadata={e => { e.currentTarget.currentTime = at; }} />
          {box && <i style={{ left:box[0]*100+'%', top:box[1]*100+'%', width:box[2]*100+'%', height:box[3]*100+'%' }} />}
        </div>}
        <div><small>镜头 {i+1} · {scene.startSec}–{scene.endSec} 秒</small>
          <p><strong>{scene.action}</strong></p>
          <p className="wb-muted">{scene.preserve}</p>
          <p className="wb-muted">{scene.risk}</p>
          {clip && frames.length > 0 && <div className="dir-keyframes" role="group" aria-label={'第 ' + (i+1) + ' 镜采样预览'}>
            {frames.map(frame => <button key={frame.atSec} type="button"
              className="wb-btn wb-btn-sm" aria-pressed={at === frame.atSec}
              onClick={() => setSelected(prev => ({ ...prev, [i]: frame.atSec }))}>
              {reasons[frame.reason]} · {frame.atSec.toFixed(2)} 秒
            </button>)}
          </div>}
        </div>
      </article>;
    })}
    {plan.scenes.length > 6 && <button type="button" className="wb-btn wb-btn-sm" onClick={() => setAll(!all)}>
      {all ? '收起更多镜头' : '展开其余 ' + (plan.scenes.length - 6) + ' 镜'}</button>}
  </section>;
}
