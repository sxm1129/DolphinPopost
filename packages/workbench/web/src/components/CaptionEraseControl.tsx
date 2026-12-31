import { useEffect, useId, useRef, useState } from 'react';
import type { ReplicationRecipe } from '../../../shared/recipe.ts';
import type { JobAsset, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { withCacheBuster } from '../api.ts';
import './ScenarioLauncher.css';

interface Props {
  recipe: ReplicationRecipe;
  assets?: JobAsset[];
  config: WorkbenchPublicConfig | null;
  disabled?: boolean;
  uploadingCtaImage?: boolean;
  onChange: (next: ReplicationRecipe) => void;
  onUploadCtaImage?: (file: File) => void;
  onDeleteAsset?: (assetId: string) => void;
}

const ROLE_LABELS: Record<string, string> = {
  caption: '字幕',
  title: '标题',
  label: '角标',
  watermark: '水印',
  'in-picture': '画面内原字',
};

export function CaptionEraseControl({
  recipe,
  assets = [],
  config,
  disabled = false,
  uploadingCtaImage = false,
  onChange,
  onUploadCtaImage,
  onDeleteAsset,
}: Props) {
  const baseId = useId();
  const { captionErase } = recipe;
  const cta = captionErase.endCardCta ?? { enabled: false, title: '', subtitle: '', durationSec: 2 };
  const ctaFileRef = useRef<HTMLInputElement>(null);
  const ctaImageAsset = cta.imageAssetId ? assets.find((a) => a.id === cta.imageAssetId) : undefined;
  const ctaImageSrc = ctaImageAsset ? withCacheBuster(ctaImageAsset.url, ctaImageAsset.createdAt) : undefined;
  const [titleDraft, setTitleDraft] = useState(cta.title);
  const [subDraft, setSubDraft] = useState(cta.subtitle);
  const skipBlurTitleRef = useRef<string | null>(null);
  const skipBlurSubRef = useRef<string | null>(null);

  useEffect(() => {
    skipBlurTitleRef.current = null;
    setTitleDraft(cta.title);
  }, [cta.title]);

  useEffect(() => {
    skipBlurSubRef.current = null;
    setSubDraft(cta.subtitle);
  }, [cta.subtitle]);

  const hasVision = config?.tools.vision;
  const hasLama = Boolean(config?.tools.lama);
  const badgeLabel =
    config === null
      ? '检测中…'
      : hasVision === false
        ? '视觉环境未就绪（跳过擦除）'
        : hasLama
          ? '本地 LaMa 关键帧可用'
          : 'OpenCV 修复回退';
  const updateCaption = (patch: Partial<ReplicationRecipe['captionErase']>) => {
    const nextCta =
      patch.endCardCta !== undefined
        ? patch.endCardCta
        : recipe.captionErase.endCardCta || titleDraft || subDraft
          ? {
              enabled: cta.enabled,
              title: titleDraft,
              subtitle: subDraft,
              durationSec: cta.durationSec,
              ...(cta.imageAssetId ? { imageAssetId: cta.imageAssetId } : {}),
            }
          : undefined;
    onChange({
      ...recipe,
      captionErase: {
        ...recipe.captionErase,
        ...patch,
        ...(nextCta ? { endCardCta: nextCta } : {}),
      },
    });
  };

  const updateCta = (patch: Partial<NonNullable<ReplicationRecipe['captionErase']['endCardCta']>>) => {
    updateCaption({
      endCardCta: {
        enabled: cta.enabled,
        title: titleDraft,
        subtitle: subDraft,
        durationSec: cta.durationSec,
        ...(cta.imageAssetId ? { imageAssetId: cta.imageAssetId } : {}),
        ...patch,
      },
    });
  };

  const toggleBox = (boxId: string, erase: boolean) => {
    updateCaption({
      boxes: captionErase.boxes.map((b) => (b.id === boxId ? { ...b, erase } : b)),
    });
  };

  const activeEraseCount = captionErase.boxes.filter((b) => b.erase).length;

  return (
    <section className="wb-card" aria-label="硬字幕擦除与片尾 CTA" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong>硬字幕擦除与片尾 CTA</strong>
        <span className={`wb-badge ${hasLama && hasVision !== false ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
          {badgeLabel}
        </span>
      </div>

      <label className={`wb-slot-check${captionErase.enabled ? ' active' : ''}`} htmlFor={`${baseId}-erase-enabled`}>
        <input
          id={`${baseId}-erase-enabled`}
          name="captionEraseEnabled"
          type="checkbox"
          checked={captionErase.enabled}
          disabled={disabled}
          onChange={(e) => updateCaption({ enabled: e.target.checked })}
        />
        <span>擦除原片烧录硬字幕 / 角标（免费本地 ROI 关键帧推理 ≤24 次 / ≤60s，默认保护画面内广告/包装字）</span>
      </label>

      {captionErase.enabled && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {captionErase.boxes.length === 0 ? (
            <div className="wb-muted" style={{ margin: 0, fontSize: 12 }}>
              <div>拆解分析后将自动识别画面中的文字框与类型（字幕 / 标题 / 角标 / 水印 / 画面内原字），届时可在此逐框微调。</div>
              <details className="wb-tech-details">
                <summary>技术详情</summary>
                <code>数据源：ref/text.json · 角色枚举：caption / title / label / watermark / in-picture</code>
              </details>
            </div>
          ) : (
            <>
              <div className="wb-muted" style={{ fontSize: 12 }}>
                已识别 {captionErase.boxes.length} 条文字框，当前勾选擦除 {activeEraseCount} 条：
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                {captionErase.boxes.map((box) => {
                  const cid = `${baseId}-box-${box.id}`;
                  return (
                    <label key={box.id} htmlFor={cid} className="wb-row" style={{ gap: 8, alignItems: 'center', fontSize: 13 }}>
                      <input
                        id={cid}
                        name={`eraseBox-${box.id}`}
                        type="checkbox"
                        checked={box.erase}
                        disabled={disabled}
                        onChange={(e) => toggleBox(box.id, e.target.checked)}
                      />
                      <span className={`wb-badge ${box.role === 'in-picture' ? 'wb-badge-muted' : 'wb-badge-accent'}`}>
                        {ROLE_LABELS[box.role] ?? box.role}
                      </span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {box.text || `帧 ${box.startFrame}–${box.endFrame}`}
                      </span>
                      <span className="wb-muted" style={{ fontSize: 11 }}>
                        {box.startFrame}–{box.endFrame}
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      <hr style={{ border: 0, borderTop: '1px solid var(--border)', margin: '2px 0' }} />

      <label className={`wb-slot-check${cta.enabled ? ' active' : ''}`} htmlFor={`${baseId}-cta-enabled`}>
        <input
          id={`${baseId}-cta-enabled`}
          name="endCardCtaEnabled"
          type="checkbox"
          checked={cta.enabled}
          disabled={disabled}
          onChange={(e) => updateCta({ enabled: e.target.checked })}
        />
        <span>在主片质检通过后编码拼接品牌尾帧 CTA 卡片（不干扰原片切点与时长质检）</span>
      </label>

      {cta.enabled && (
        <div className="wb-grid-2" style={{ gap: 10 }}>
          <div className="wb-field">
            <label htmlFor={`${baseId}-cta-title`}>CTA 主标题</label>
            <input
              id={`${baseId}-cta-title`}
              name="endCardCtaTitle"
              type="text"
              className="wb-input"
              maxLength={60}
              placeholder="例如：限时体验 · 点击下方链接"
              value={titleDraft}
              disabled={disabled}
              onChange={(e) => {
                skipBlurTitleRef.current = null;
                setTitleDraft(e.target.value);
              }}
              onBlur={() => {
                const skipped = skipBlurTitleRef.current;
                skipBlurTitleRef.current = null;
                if (skipped === titleDraft) return;
                if (titleDraft !== cta.title) updateCta({ title: titleDraft });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && titleDraft !== cta.title) {
                  skipBlurTitleRef.current = titleDraft;
                  updateCta({ title: titleDraft });
                }
              }}
            />
          </div>

          <div className="wb-field">
            <label htmlFor={`${baseId}-cta-sub`}>CTA 副标题</label>
            <input
              id={`${baseId}-cta-sub`}
              name="endCardCtaSubtitle"
              type="text"
              className="wb-input"
              maxLength={120}
              placeholder="例如：官方正品保障 · 顺丰直发"
              value={subDraft}
              disabled={disabled}
              onChange={(e) => {
                skipBlurSubRef.current = null;
                setSubDraft(e.target.value);
              }}
              onBlur={() => {
                const skipped = skipBlurSubRef.current;
                skipBlurSubRef.current = null;
                if (skipped === subDraft) return;
                if (subDraft !== cta.subtitle) updateCta({ subtitle: subDraft });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && subDraft !== cta.subtitle) {
                  skipBlurSubRef.current = subDraft;
                  updateCta({ subtitle: subDraft });
                }
              }}
            />
          </div>

          <div className="wb-field">
            <label htmlFor={`${baseId}-cta-dur`}>尾帧时长：{cta.durationSec} 秒</label>
            <input
              id={`${baseId}-cta-dur`}
              name="endCardCtaDurationSec"
              type="range"
              min={1}
              max={5}
              step={0.5}
              value={cta.durationSec}
              disabled={disabled}
              onChange={(e) => updateCta({ durationSec: Number(e.target.value) })}
            />
          </div>

          <div className="wb-field" style={{ gridColumn: '1 / -1' }}>
            <span className="wb-label">CTA 品牌 / 商品配图（可选，PNG/JPG/WebP）</span>
            <input
              id={`${baseId}-cta-image`}
              name="endCardCtaImageFile"
              ref={ctaFileRef}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
              disabled={disabled || uploadingCtaImage || !onUploadCtaImage}
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file && onUploadCtaImage) onUploadCtaImage(file);
                e.target.value = '';
              }}
            />
            <div className="wb-cta-image-row">
              {ctaImageAsset && ctaImageSrc && (
                <img
                  src={ctaImageSrc}
                  alt={ctaImageAsset.filename}
                  className="wb-cta-image-thumb"
                />
              )}
              <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {onUploadCtaImage && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    disabled={disabled || uploadingCtaImage}
                    onClick={() => ctaFileRef.current?.click()}
                  >
                    {uploadingCtaImage
                      ? '上传中…'
                      : ctaImageAsset
                        ? '更换 CTA 配图'
                        : '上传 CTA 配图'}
                  </button>
                )}
                {ctaImageAsset && (
                  <span className="wb-muted" style={{ fontSize: 12 }}>
                    {ctaImageAsset.filename}
                  </span>
                )}
                {cta.imageAssetId && !ctaImageAsset && (
                  <span className="wb-badge wb-badge-warn">
                    配图资产已缺失，请重新上传或移除
                  </span>
                )}
                {cta.imageAssetId && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    disabled={disabled || uploadingCtaImage}
                    onClick={() => {
                      if (ctaImageAsset && ctaImageAsset.role === 'cta_image' && onDeleteAsset) {
                        onDeleteAsset(ctaImageAsset.id);
                      } else {
                        const nextCta = {
                          enabled: cta.enabled,
                          title: titleDraft,
                          subtitle: subDraft,
                          durationSec: cta.durationSec,
                        };
                        updateCaption({ endCardCta: nextCta });
                      }
                    }}
                  >
                    移除配图
                  </button>
                )}
              </div>
            </div>
          </div>
          {!titleDraft.trim() && (
            <span className="wb-muted" style={{ fontSize: 12, gridColumn: '1 / -1' }}>
              主标题留空时渲染将默认使用「了解更多」，建议填写简短行动号召文案。
            </span>
          )}
        </div>
      )}
    </section>
  );
}
