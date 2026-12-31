import { FIDELITY_LIMITS, MOTION_LABELS, SCENE_LIMITS, VISUAL_LIMITS, formatVisualMetric, type EventCounts, type QualityReport, type ShotQuality, type VisualCheck } from '../../../shared/types.ts';

export function qualityBadge(report?: Pick<QualityReport, 'status' | 'manual'>) {
  if (report?.status === 'accepted') {
    return { label: report.manual ? '人工验收通过' : '质检通过', cls: 'wb-badge-ok' };
  }
  if (report?.status === 'needs_iteration') return { label: '需修改', cls: 'wb-badge-err' };
  return { label: '待复核', cls: 'wb-badge-warn' };
}

const dimensions = {
  structure: '结构', transitions: '转场', camera: '运镜', motion: '运动事件',
  rhythm: '节奏', colour: '色彩', picture: '画面',
} satisfies Record<keyof NonNullable<QualityReport['dimensions']>, string>;

const pct = (score: number) => `${Number((score * 100).toFixed(2))}%`;
const seconds = (at: number) => `${Number(at.toFixed(2))}s`;
type SeekPair = (atSec: number, outputAtSec?: number) => void;
function seekLabel(reference: number, output?: number) {
  return output === undefined || seconds(reference) === seconds(output)
    ? seconds(reference) : `原片 ${seconds(reference)} · 成片 ${seconds(output)}`;
}
const shotMetrics = ['picture', 'colour', 'motion', 'camera', 'transition'] as const;
const priority = { needs_iteration: 0, needs_review: 1, accepted: 2 };

function scoreClass(key: keyof typeof FIDELITY_LIMITS | keyof typeof VISUAL_LIMITS, value: number) {
  const [minimum, automatic] = key === 'subject' || key === 'semantic' ? VISUAL_LIMITS[key] : FIDELITY_LIMITS[key];
  return value < minimum ? 'wb-quality-low' : value < automatic ? 'wb-quality-borderline' : undefined;
}

function motionSummary({ reference, other, matched }: EventCounts) {
  if (!reference && !other) return '两片均未检测到运动事件';
  const matches = reference ? `运动事件命中 ${matched}/${reference}` : '参考片无运动事件';
  return `${matches} · 成片 ${other} 个`;
}

function EditDiagnosis({ check }: { check: VisualCheck }) {
  const { regions, editTarget } = check;
  if (!editTarget) return null;
  if (editTarget === 'unknown') return <span>替换对象待确认</span>;
  const person = editTarget === 'person';
  if (check.instance) {
    const m = check.instance;
    const local = m.localProtection;
    return <>
      <strong>框选{person ? '人物' : '物品'} · 跟踪 {m.tracked}/{m.total} 点</strong>
      {m.segmentation && <span>按可见轮廓核验 · {m.segmentation === 'sam2' ? 'SAM 2' : 'GrabCut'}
        {!!m.reidentified && ` · 跨镜重识别 ${m.reidentified} 次`}</span>}
      <span>{m.targetFound && m.samples ? `框内匹配 ${pct(m.before)} → ${pct(m.after)}（${m.samples} 次采样）` : '框内目标待确认'}</span>
      <span>{m.outside === null || !m.tracked ? '框外变化待复核' : `框外变化峰值 ${pct(m.outside)}`} · {!m.tracked ? '保护范围待复核'
        : m.others ? `同时保护最多 ${m.others} 个主体，${m.collateral === null ? (m.enclosed == null ? '区域变化待复核' : '无独立可见区域') : '区域变化峰值 ' + pct(m.collateral)}` : '未检测到其他主体'}</span>
      {m.portrait && <span>{!m.portrait.available ? '人脸核验不可用，请检查头像和本地 YuNet、SFace 模型'
        : !m.portrait.comparable ? '没有可比人脸，请复核背身或遮挡镜头'
        : `人脸余弦相似度中位数（原片 → 成片） ${m.portrait.before.toFixed(3)} → ${m.portrait.after.toFixed(3)} · 匹配 ${m.portrait.matched}/${m.portrait.comparable} 个可比帧，冲突 ${m.portrait.conflicts} 帧`}</span>}
      {m.portrait?.firstConflictSec !== undefined && <span>首个冲突帧在成片 {m.portrait.firstConflictSec.toFixed(2)} 秒，请核对该处人脸</span>}
      {m.identity && !m.portrait && <span>目标图纹理 · {{matched:'匹配',mismatch:'明显不符',uncertain:'需复核'}[m.identity.status]}
        {' · '}匹配 {m.identity.matched}/{m.samples} 帧，重复冲突 {m.identity.repeated} 帧，可比 {m.identity.usable} 帧</span>}
      {!!m.recovered && <span>遮挡后重新关联 {m.recovered} 点，请确认主体身份</span>}
      {!!m.attributed && <span>经时序和目标图核对，{m.attributed} 处重叠区域与目标一致</span>}
      {local && <span>极小保护区 · {local.at.toFixed(3)} 秒 · {local.pixels ? `采样变化 ${local.changed}/${local.pixels} 像素` : '其他采样帧补查'}，
        原分辨率 {local.nativeChanged}/{local.nativePixels} 像素{local.pixels > 0 && `，前后帧确认完好 ${local.neighbors}/2`}
        {local.cleared > 0 && `，排除缩放混色 ${local.cleared}/${local.checked} 次`}
        {local.cleared < local.checked && '，仍需复核'}</span>}
      {m.enclosed != null && <span>目标框内保护区{m.attributed ? '未解释的' : ''}变化峰值 {pct(m.enclosed)}{m.enclosed > .08 && '，请核对重叠主体'}</span>}
    </>;
  }
  const target = person ? regions?.person : regions?.object;
  const keep = person ? regions?.masked : regions?.person;
  const clock = regions?.clock;
  return <>
    <strong>替换{person ? '人物' : '物品'}</strong>
    {target?.before !== undefined && target.after !== undefined &&
      <span>目标区域匹配 {pct(target.before)} → {pct(target.after)}</span>}
    {keep && <span>原{person ? '物品' : '人物'}保留相似度 {pct(keep.retention)}（最低 {pct(keep.floor)}）</span>}
    {!person && regions?.appearanceSamples && regions.masked.improved !== undefined &&
      <span>排除人物遮挡后，物品匹配提升超过 1 个百分点的采样 {Math.round(regions.masked.improved * regions.appearanceSamples)}/{regions.appearanceSamples}</span>}
    {regions && <span>轨迹采样 {regions.samples}/5 · 位置偏差 {pct(regions.displacement)}</span>}
    {regions && <span>{clock ? clock.lag === 0 ? clock.interrupted ? '局部跟拍偏移' : '跟拍同步' :
      `跟拍${clock.lag > 0 ? '滞后' : '提前'} ${Math.round(Math.abs(clock.lag)*1000)} 毫秒` : '跟拍偏差待核实'}</span>}
  </>;
}

function ShotDiagnosis({ shot, issues, onSeek }: {
  shot: ShotQuality;
  issues: QualityReport['issues'];
  onSeek: SeekPair;
}) {
  const badge = shot.status === 'accepted' ? { cls: 'wb-badge-muted', label: shot.continuousEdit ? '替换达标' : '单镜达标' } : qualityBadge(shot);
  const { atSec: at, outputAtSec: outputAt } = shot;
  const weak = shotMetrics.flatMap((key) => {
    if (shot.continuousEdit && key === 'motion' && (shot.scores?.motion ?? 0) >= FIDELITY_LIMITS.motion[0]) return [];
    const metric = key === 'transition' ? 'transitions' : key;
    const score = shot.scores?.[key];
    if (score === undefined || score >= FIDELITY_LIMITS[metric][1]) return [];
    const label = metric === 'motion' ? '镜内运动' : dimensions[metric];
    return <span key={key} className={scoreClass(metric, score)}>{label} {pct(score)}</span>;
  });
  return (
    <li className="wb-quality-shot">
      <div className="wb-row">
        <button type="button" className="wb-btn wb-btn-sm" title="对照原片与成片的对应时刻" onClick={() => onSeek(at, outputAt)}>
          定位镜头 {shot.shot} · {seekLabel(at, outputAt)}
        </button>
        <strong className={scoreClass('shot', shot.score)}>{pct(shot.score)}</strong>
        <span className={`wb-badge ${badge.cls}`}>{badge.label}</span>
        {shot.cutIssue && <strong className="wb-quality-low">整片切点未对齐</strong>}
        {weak.length > 0 && <span className="wb-row wb-label">弱项 {weak}</span>}
      </div>
      <div className="wb-row wb-label">
        <span>{seconds(shot.fromSec)} – {seconds(shot.toSec)}</span>
        {shot.motionRatio !== undefined && <span>运动量为参考片的 {Number(shot.motionRatio.toFixed(2))} 倍</span>}
        {shot.motionEvents && <span>{motionSummary(shot.motionEvents)}</span>}
      </div>
      {shot.visual?.map((check, index) => (
        <div className="wb-row wb-label" key={index}>
          <button type="button" className="wb-btn wb-btn-sm"
            onClick={() => onSeek(check.atSec, check.outputAtSec)}>
            定位片段 {index + 1} · {seekLabel(check.atSec, check.outputAtSec)}
          </button>
          <EditDiagnosis check={check} />
          <span className={check.regions || check.instance ? undefined : scoreClass('subject', check.subject)}>
            {check.regions || check.instance ? '整体前景参考值' : '主体外观'} {formatVisualMetric(check.subject, VISUAL_LIMITS.subject)}（{check.target === 'anchor' ? check.clipId === 'source-edit' ? '目标图' : '指定人物图' : '参考片'}）
          </span>
          {check.editMatch && <span>
            目标图平均匹配度 {pct(check.editMatch.before)} → {pct(check.editMatch.after)}
            （原片 → 成片，变化 {Number(((check.editMatch.after - check.editMatch.before) * 100).toFixed(2))} 个百分点）
          </span>}
          <span className={scoreClass('semantic', check.semantic)}>
            {check.scopedScene ? '原片场景语义' : '场景语义'} {formatVisualMetric(check.semantic, VISUAL_LIMITS.semantic)}
          </span>
          {check.scopedScene && <>
            <span className={scoreClass('semantic', check.scopedScene.expected)}>预期替换场景 {formatVisualMetric(check.scopedScene.expected, VISUAL_LIMITS.semantic)}</span>
            <span className={scoreClass('semantic', check.scopedScene.background)}>目标外背景 {formatVisualMetric(check.scopedScene.background, VISUAL_LIMITS.semantic)}</span>
            <span className="wb-label">{check.scopedScene.samples} 帧对照 · 背景最少可见 {formatVisualMetric(check.scopedScene.coverage, [SCENE_LIMITS.minCoverage])}
              {' · '}目标外变化峰值 {formatVisualMetric(check.scopedScene.outside, [SCENE_LIMITS.maxOutside])}
              {' · '}最大平均色差 {formatVisualMetric(check.scopedScene.error, [SCENE_LIMITS.maxError], '/255')}</span>
          </>}
          {check.reversed && <strong className="wb-quality-low">起止顺序相反</strong>}
          {check.temporal === 'frozen' && <strong className="wb-quality-low">成片定格</strong>}
          {check.temporal === 'mirrored' && <strong className="wb-quality-low">左右镜像</strong>}
          {check.temporal === 'aligned' && <span>运动时序一致</span>}
          {check.continuity !== undefined && <span className={scoreClass('subject', check.continuity)}>跨段主体 {pct(check.continuity)}</span>}
          <span className={check.direction !== check.otherDirection ? 'wb-quality-borderline' : undefined}>
            动作方向 {MOTION_LABELS[check.direction]} → {MOTION_LABELS[check.otherDirection]}
          </span>
          {(check.action || check.otherAction) && <span>动作 {check.action ?? '未识别'} → {check.otherAction ?? '未识别'}</span>}
        </div>
      ))}
      {shot.visual && !shot.visual.length && <div className="wb-label">主体、动作方向和语义待验证</div>}
      {issues.length > 0 && (
        <details className="wb-label">
          <summary>判定依据</summary>
          {issues.map((issue, i) => (
            <div key={i}>
              {issue.layerLabel ? `[${issue.layerLabel}] ` : ''}
              {issue.reason}
            </div>
          ))}
        </details>
      )}
    </li>
  );
}

interface Props {
  report?: QualityReport;
  sourceEdit?: boolean;
  hideFooterActions?: boolean;
  disabled: boolean;
  pending: 'recheck' | 'approve' | null;
  onCheck: (action: 'recheck' | 'approve') => void;
  onSeek: SeekPair;
  onEdit?: () => void;
}

export function QualityReview({ report, sourceEdit, hideFooterActions = false, disabled, pending, onCheck, onSeek, onEdit }: Props) {
  const badge = qualityBadge(report);
  const cuts = report?.cuts;
  const events = report?.motionEvents;
  const shots = [...(report?.shots ?? [])].sort((a, b) => priority[a.status] - priority[b.status]);
  const flagged = shots.filter((shot) => shot.status !== 'accepted').length;
  const standalone = report?.issues.filter((issue) => !shots.some((s) => s.shot === issue.shot)) ?? [];
  const metrics = (Object.keys(dimensions) as (keyof typeof dimensions)[]).flatMap((key) => {
    const score = report?.dimensions?.[key];
    if (score === undefined || (key === 'motion' && events && !events.reference && !events.other)) return [];
    return { key, score };
  });
  const plainSummary = !report
    ? '尚未执行本地质检。点击右上角「重新质检（本地）」即可免费对比原片与成片。'
    : report.status === 'accepted'
      ? report.manual
        ? '已由人工确认验收通过，可放心下载交付或前往 Studio 精修。'
        : '画面、切点与节奏均达到自动通过线，可直接下载成片交付。'
      : report.status === 'needs_iteration'
        ? `检测到 ${flagged > 0 ? `${flagged} 个镜头` : standalone.length > 0 ? `${standalone.length} 处问题` : '关键项'}存在明显偏差，建议对照原片定位后返回步骤②调整重做。`
        : !report.canApprove
          ? '自动质检尚未完成或缺少必要证据，暂不可人工验收，请查看下方原因并重新质检。'
          : flagged > 0
            ? `整体已接近原片，但有 ${flagged} 个镜头建议人工快速复核后再决定是否验收交付。`
            : standalone.length > 0
              ? `整体已生成完成，请核对下方 ${standalone.length} 处待定位差异后再确认验收。`
              : '整体已生成完成，请播放整片核对人物、口型与声音后确认验收。';
  const hasTechDetails = metrics.length > 0 || shots.length > 0;
  return (
    <section className="wb-card wb-quality" aria-label="成片质检" aria-busy={Boolean(pending)}>
      <div className="wb-card-title">
        <div className="wb-row" role="status">
          <span>成片质检</span>
          <span className={`wb-badge ${badge.cls}`}>{badge.label}</span>
          {report && <time className="wb-muted" dateTime={report.checkedAt}>{new Date(report.checkedAt).toLocaleString()}</time>}
        </div>
        <button type="button" className="wb-btn wb-btn-sm" disabled={disabled}
          onClick={() => onCheck('recheck')}>
          {pending === 'recheck' ? '质检中…' : '重新质检（本地）'}
        </button>
      </div>
      <div className="wb-quality-summary">
        <div className="wb-quality-summary-text">
          <strong>{plainSummary}</strong>
          {report && shots.some(s => s.continuousEdit) && (
            <span className="wb-label">替换达标仅表示局部编辑可用，整片仍按综合分和切点验收。</span>
          )}
        </div>
        {report && (
          <div className="wb-quality-summary-stats">
            {typeof report.composite === 'number' && (
              <div className="wb-quality-stat">
                <span className="wb-label">综合相似度 </span>
                <strong className={scoreClass('composite', report.composite)}>{pct(report.composite)}</strong>
                <span className="wb-label">自动通过线 {pct(FIDELITY_LIMITS.composite[1])}</span>
              </div>
            )}
            {cuts && (
              <div className="wb-quality-stat">
                <span className="wb-label">切点对齐 </span>
                <strong>{cuts.reference ? `${cuts.matched}/${cuts.reference}` : `${cuts.actual} 个`}</strong>
                <span className="wb-label">{cuts.reference ? `成片 ${cuts.actual} 个切点` : '参考片无切点'}</span>
              </div>
            )}
            {shots.length > 0 && (
              <div className="wb-quality-stat">
                <span className="wb-label">待复核镜头 </span>
                <strong className={flagged > 0 ? 'wb-quality-borderline' : undefined}>{flagged}/{shots.length}</strong>
                <span className="wb-label">{flagged > 0 ? '建议核对' : '全部达标'}</span>
              </div>
            )}
          </div>
        )}
      </div>
      {report && events && (
        <div className="wb-label">{motionSummary(events)}</div>
      )}
      {report && (
        <>
          {report.reasons.length > 0 && (
            <ul className="wb-quality-reasons">
              {report.reasons.map((reason, i) => <li key={i}>{reason}</li>)}
            </ul>
          )}
          {standalone.length > 0 && (
            <div className="wb-quality-issues">
              {standalone.map((issue, i) => (
                <div key={i} className="wb-row">
                  <button type="button" className="wb-btn wb-btn-sm" onClick={() => onSeek(issue.atSec ?? issue.fromSec, issue.outputAtSec)}>
                    定位镜头 {issue.shot} · {issue.atSec !== undefined ? seekLabel(issue.atSec, issue.outputAtSec) : `${seconds(issue.fromSec)}–${seconds(issue.toSec)}`}
                  </button>
                  <span>
                    {issue.layerLabel ? `[${issue.layerLabel}] ` : ''}
                    {issue.reason}
                    {typeof issue.score === 'number' && ` · ${pct(issue.score)}`}
                  </span>
                </div>
              ))}
            </div>
          )}
          {report.status === 'needs_review' && flagged > 0 && (
            <div className="wb-row wb-quality-flagged-jumps" style={{ gap: 6, flexWrap: 'wrap' }}>
              <span className="wb-label">快速定位待复核镜头：</span>
              {shots
                .filter((shot) => shot.status !== 'accepted')
                .map((shot) => (
                  <button
                    key={shot.shot}
                    type="button"
                    className="wb-btn wb-btn-sm"
                    onClick={() => onSeek(shot.atSec, shot.outputAtSec)}
                  >
                    定位镜头 {shot.shot} · {seekLabel(shot.atSec, shot.outputAtSec)}
                  </button>
                ))}
            </div>
          )}
          {hasTechDetails && (
            <details
              className="wb-quality-tech"
              open={report.status === 'needs_iteration'}
            >
              <summary>
                技术指标与分镜诊断{shots.length > 0 ? `（${shots.length} 镜${flagged > 0 ? ` · ${flagged} 镜需检查` : ''}）` : ''}
              </summary>
              {metrics.length > 0 && (
                <div className="wb-quality-metrics" style={{ marginTop: 8 }}>
                  {metrics.map(({ key, score }) => (
                    <div key={key} className="wb-field">
                      <span className="wb-label">{dimensions[key]}</span>
                      <strong className={scoreClass(key, score)}>{pct(score)}</strong>
                      <span className="wb-label" title="自动通过线">≥ {pct(FIDELITY_LIMITS[key][1])}</span>
                    </div>
                  ))}
                </div>
              )}
              {shots.length > 0 && (
                <details className="wb-quality-shots" key={report.checkedAt} open={flagged > 0} style={{ marginTop: 8 }}>
                  <summary>
                    分镜诊断 · {shots.length} 镜{flagged > 0 && ` · ${flagged} 镜需检查`}
                    <span className="wb-label">单镜自动通过线 {pct(FIDELITY_LIMITS.shot[1])}</span>
                  </summary>
                  {shots.some(s => s.visual?.length) && (
                    <p className="wb-label">本地视觉对比（参考 → 成片） · {shots.some(s => s.visual?.some(v => v.instance || v.regions))
                      ? '局部替换按目标与保护区域验收，整体前景仅供参考' : `主体外观 ≥ ${pct(VISUAL_LIMITS.subject[1])}`} · 场景语义 ≥ {pct(VISUAL_LIMITS.semantic[1])} · 分数为抽帧相似度，人物身份和复杂情节请结合画面核实。</p>
                  )}
                  {shots.some(s => s.visual?.some(v => v.scopedScene)) && (
                    <p className="wb-label">框选替换通过身份、轨迹和保护检查后，原片场景语义须 ≥ {pct(VISUAL_LIMITS.semantic[0])}，
                      预期替换场景和目标外背景均须 ≥ {pct(VISUAL_LIMITS.semantic[1])}。背景至少可见 {pct(SCENE_LIMITS.minCoverage)}，
                      目标外变化不超过 {pct(SCENE_LIMITS.maxOutside)}，平均色差不超过 {SCENE_LIMITS.maxError}/255。</p>
                  )}
                  <ol>
                    {shots.map((shot) => <ShotDiagnosis key={shot.shot} shot={shot}
                      issues={report.issues.filter((issue) => issue.shot === shot.shot)} onSeek={onSeek} />)}
                  </ol>
                </details>
              )}
            </details>
          )}
        </>
      )}
      {!hideFooterActions && (onEdit || (report?.status === 'needs_review' && report.canApprove && report.artifactHash)) && (
        <div className="wb-row">
          {onEdit && <button type="button" className="wb-btn wb-btn-sm" disabled={disabled} onClick={onEdit}>
            {sourceEdit ? '返回②修改整段编辑指令' : '返回②修改分镜或指定重做'}
          </button>}
          {report?.status === 'needs_review' && report.canApprove && report.artifactHash && (
            <button type="button" className="wb-btn wb-btn-sm wb-btn-primary" disabled={disabled}
              onClick={() => onCheck('approve')}>
              {pending === 'approve' ? '提交中…' : '人工验收通过'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
