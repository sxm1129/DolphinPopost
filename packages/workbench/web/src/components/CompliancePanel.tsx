import { useEffect, useId, useRef, useState } from 'react';
import {
  AIGC_BADGE_POSITION_OPTIONS,
  DEFAULT_AIGC_BADGE,
  DEFAULT_CONSENT_DECLARATIONS,
  MAX_AIGC_BADGE_LABEL_LEN,
  MAX_CONSENT_LABEL_LEN,
  MAX_CONSENT_NOTE_LEN,
  type AigcBadgeConfig,
  type AigcBadgePosition,
  type ConsentManifest,
  type ConsentManifestEntry,
  type ConsentSubjectKind,
} from '../../../shared/compliance.ts';
import type { ReplicationRecipe } from '../../../shared/recipe.ts';
import type { JobRecord, JobResult } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';

interface BadgeProps {
  recipe: ReplicationRecipe;
  disabled?: boolean;
  onChange: (next: ReplicationRecipe) => void;
}

export function AigcBadgeControl({ recipe, disabled = false, onChange }: BadgeProps) {
  const baseId = useId();
  const badge: AigcBadgeConfig = recipe.aigcBadge ?? { ...DEFAULT_AIGC_BADGE };
  const [labelDraft, setLabelDraft] = useState(badge.label);
  const skipBlurLabelRef = useRef<string | null>(null);

  useEffect(() => {
    skipBlurLabelRef.current = null;
    setLabelDraft(badge.label);
  }, [badge.label]);

  const updateBadge = (patch: Partial<AigcBadgeConfig>) => {
    onChange({
      ...recipe,
      aigcBadge: {
        enabled: badge.enabled,
        label: labelDraft.trim() || DEFAULT_AIGC_BADGE.label,
        position: badge.position,
        ...patch,
      },
    });
  };

  return (
    <section className="wb-card" aria-label="本地 AIGC 显式角标" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="wb-row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <strong>本地 AIGC 显式角标（可选合规提示）</strong>
        <span className={`wb-badge ${badge.enabled ? 'wb-badge-accent' : 'wb-badge-muted'}`}>
          {badge.enabled ? '导出时叠加' : '默认关闭'}
        </span>
      </div>

      <label className={`wb-slot-check${badge.enabled ? ' active' : ''}`} htmlFor={`${baseId}-aigc-enabled`}>
        <input
          id={`${baseId}-aigc-enabled`}
          name="aigcBadgeEnabled"
          type="checkbox"
          checked={badge.enabled}
          disabled={disabled}
          onChange={(e) => updateBadge({ enabled: e.target.checked })}
        />
        <span>在导出成片后处理阶段叠加可见文字角标（不写入隐式元数据或 C2PA 签名；默认可按投放要求开关）</span>
      </label>

      {badge.enabled && (
        <div className="wb-grid-2" style={{ gap: 10 }}>
          <div className="wb-field">
            <label htmlFor={`${baseId}-aigc-label`}>角标文案</label>
            <input
              id={`${baseId}-aigc-label`}
              name="aigcBadgeLabel"
              type="text"
              className="wb-input"
              maxLength={MAX_AIGC_BADGE_LABEL_LEN}
              placeholder="AI 生成"
              value={labelDraft}
              disabled={disabled}
              onChange={(e) => {
                skipBlurLabelRef.current = null;
                setLabelDraft(e.target.value);
              }}
              onBlur={() => {
                const skipped = skipBlurLabelRef.current;
                skipBlurLabelRef.current = null;
                if (skipped === labelDraft) return;
                const next = labelDraft.trim() || DEFAULT_AIGC_BADGE.label;
                setLabelDraft(next);
                if (next !== badge.label) updateBadge({ label: next });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  const next = labelDraft.trim() || DEFAULT_AIGC_BADGE.label;
                  skipBlurLabelRef.current = labelDraft;
                  setLabelDraft(next);
                  if (next !== badge.label) updateBadge({ label: next });
                }
              }}
            />
          </div>
          <div className="wb-field">
            <label htmlFor={`${baseId}-aigc-position`}>角标位置</label>
            <select
              id={`${baseId}-aigc-position`}
              name="aigcBadgePosition"
              className="wb-select"
              value={badge.position}
              disabled={disabled}
              onChange={(e) => updateBadge({ position: e.target.value as AigcBadgePosition })}
            >
              {AIGC_BADGE_POSITION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
    </section>
  );
}

interface ManifestProps {
  job: JobRecord;
  disabled?: boolean;
  onError: (msg: string) => void;
}

export function ConsentManifestCard({ job, disabled = false, onError }: ManifestProps) {
  const baseId = useId();
  const [manifest, setManifest] = useState<ConsentManifest | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [subjectKind, setSubjectKind] = useState<ConsentSubjectKind>('portrait');
  const [subjectLabel, setSubjectLabel] = useState('');
  const [confirmedBy, setConfirmedBy] = useState('');
  const [evidenceNote, setEvidenceNote] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const mountedRef = useRef(true);
  const jobIdRef = useRef(job.id);
  const disabledRef = useRef(disabled);
  const manifestRef = useRef<ConsentManifest | null>(manifest);
  const savingRef = useRef(false);
  const confirmingRemoveRef = useRef(false);
  const confirmSeqRef = useRef(0);
  const confirmDialog = useConfirmDialog();
  jobIdRef.current = job.id;
  disabledRef.current = disabled;
  manifestRef.current = manifest;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      confirmSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    confirmSeqRef.current += 1;
    confirmingRemoveRef.current = false;
    savingRef.current = false;
    setManifest(null);
    setLoading(false);
    setSaving(false);
    setNotice('');
    setSubjectLabel('');
    setConfirmedBy('');
    setEvidenceNote('');
    setAccepted(false);
    setSelectedAssetIds([]);
  }, [job.id]);

  const loadManifest = async () => {
    if (loading || saving) return;
    const startJobId = job.id;
    setLoading(true);
    setNotice('');
    onError('');
    try {
      const res = await api.getConsentManifest(startJobId);
      if (mountedRef.current && jobIdRef.current === startJobId) {
        setManifest(res.manifest);
      }
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        setLoading(false);
      }
    }
  };

  const relevantAssets = (job.assets ?? []).filter((a) =>
    subjectKind === 'portrait'
      ? a.role === 'person_image' || a.role === 'layer_ref_image'
      : a.role === 'ref_audio',
  );

  const toggleAsset = (assetId: string) => {
    setSelectedAssetIds((prev) =>
      prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId],
    );
  };

  const handleAddEntry = async () => {
    if (disabled || saving || savingRef.current || !manifest) return;
    if (!subjectLabel.trim() || !confirmedBy.trim() || !accepted) {
      onError('请填写授权主体名称、确认人，并勾选授权确认声明。');
      return;
    }
    const startJobId = job.id;
    const nextEntry: ConsentManifestEntry = {
      id: `consent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      subjectKind,
      subjectLabel: subjectLabel.trim().slice(0, MAX_CONSENT_LABEL_LEN),
      assetIds: selectedAssetIds.filter((id) => relevantAssets.some((a) => a.id === id)),
      declarationAccepted: true,
      declarationText: DEFAULT_CONSENT_DECLARATIONS[subjectKind],
      confirmedBy: confirmedBy.trim().slice(0, MAX_CONSENT_LABEL_LEN),
      confirmedAt: new Date().toISOString(),
      ...(evidenceNote.trim() ? { evidenceNote: evidenceNote.trim().slice(0, MAX_CONSENT_NOTE_LEN) } : {}),
    };
    savingRef.current = true;
    setSaving(true);
    setNotice('');
    onError('');
    try {
      const res = await api.saveConsentManifest(startJobId, [...manifest.entries, nextEntry]);
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      setManifest(res.manifest);
      setSubjectLabel('');
      setEvidenceNote('');
      setAccepted(false);
      setSelectedAssetIds([]);
      setNotice('已保存至本地 consent-manifest.json（仅元数据，不含生物特征或原始图片）。');
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (jobIdRef.current === startJobId) {
        savingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === startJobId) {
        setSaving(false);
      }
    }
  };

  const handleRemoveEntry = async (entryId: string) => {
    if (disabled || saving || savingRef.current || confirmingRemoveRef.current || !manifest) return;
    const entry = manifest.entries.find((e) => e.id === entryId);
    if (!entry) return;
    const startJobId = job.id;
    const confirmSeq = ++confirmSeqRef.current;
    const kindLabel = entry.subjectKind === 'portrait' ? '肖像授权' : '声音授权';
    confirmingRemoveRef.current = true;
    let ok = false;
    try {
      ok = await confirmDialog({
        title: `确认移除${kindLabel}记录？`,
        message: `确定移除「${entry.subjectLabel}」的${kindLabel}声明记录（确认人：${entry.confirmedBy}）吗？移除后将从本地 consent-manifest.json 中删除该条记录。`,
        confirmLabel: '确认移除',
        cancelLabel: '取消',
        danger: true,
      });
    } finally {
      if (confirmSeqRef.current === confirmSeq) {
        confirmingRemoveRef.current = false;
      }
    }
    if (
      !ok ||
      confirmSeqRef.current !== confirmSeq ||
      !mountedRef.current ||
      jobIdRef.current !== startJobId ||
      disabledRef.current ||
      savingRef.current
    ) {
      return;
    }
    const latestManifest = manifestRef.current;
    if (!latestManifest || !latestManifest.entries.some((e) => e.id === entryId)) return;
    savingRef.current = true;
    setSaving(true);
    setNotice('');
    onError('');
    try {
      const res = await api.saveConsentManifest(
        startJobId,
        latestManifest.entries.filter((e) => e.id !== entryId),
      );
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      setManifest(res.manifest);
      setNotice('已更新本地授权清单。');
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (jobIdRef.current === startJobId && confirmSeqRef.current === confirmSeq) {
        savingRef.current = false;
      }
      if (mountedRef.current && jobIdRef.current === startJobId && confirmSeqRef.current === confirmSeq) {
        setSaving(false);
      }
    }
  };

  const badgeReport: JobResult['aigcBadgeApplied'] | undefined = job.result?.aigcBadgeApplied;

  return (
    <section className="wb-card" aria-label="本地合规与授权清单" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="wb-card-title" style={{ marginBottom: 0 }}>
        <span>本地合规记录与授权清单（consent-manifest.json）</span>
        <div className="wb-row" style={{ gap: 6 }}>
          {badgeReport && (
            <span className={`wb-badge ${badgeReport.enabled && badgeReport.method !== 'none' ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
              {badgeReport.enabled
                ? badgeReport.method !== 'none'
                  ? `AIGC 角标已叠加：${badgeReport.label}`
                  : 'AIGC 角标未叠加（环境回退）'
                : 'AIGC 角标未启用'}
            </span>
          )}
          {manifest && manifest.entries.length > 0 && (
            <a
              className="wb-btn wb-btn-sm"
              href={`/api/jobs/${encodeURIComponent(job.id)}/files/consent-manifest.json?download=1`}
              download="consent-manifest.json"
              style={{ textDecoration: 'none' }}
            >
              下载授权清单 JSON
            </a>
          )}
        </div>
      </div>

      <span className="wb-muted" style={{ fontSize: 12 }}>
        仅记录肖像/声音授权确认声明元数据（主体标识、确认人、时间与单号备注）；严禁存储人脸向量、声纹特征或原始生物特征图片。
      </span>

      {notice && (
        <div className="wb-badge wb-badge-ok" role="status" style={{ alignSelf: 'flex-start', padding: '4px 8px' }}>
          {notice}
        </div>
      )}

      {!manifest ? (
        <div className="wb-row" style={{ gap: 8 }}>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            disabled={loading}
            onClick={() => void loadManifest()}
          >
            {loading ? '正在读取本地授权清单…' : '读取 / 管理授权清单'}
          </button>
        </div>
      ) : (
        <>
          {manifest && manifest.entries.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {manifest.entries.map((entry) => (
                <div key={entry.id} className="wb-row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', padding: '6px 8px', borderRadius: 6, background: 'rgba(255,255,255,0.03)' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <strong>
                      {entry.subjectKind === 'portrait' ? '肖像授权' : '声音授权'} · {entry.subjectLabel}
                    </strong>
                    <span className="wb-muted" style={{ fontSize: 11 }}>
                      确认人：{entry.confirmedBy} · 时间：{new Date(entry.confirmedAt).toLocaleString()}
                      {entry.evidenceNote ? ` · 备注：${entry.evidenceNote}` : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    disabled={disabled || saving}
                    onClick={() => void handleRemoveEntry(entry.id)}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="wb-grid-2" style={{ gap: 8 }}>
            <div className="wb-field">
              <label htmlFor={`${baseId}-kind`}>授权类型</label>
              <select
                id={`${baseId}-kind`}
                name="consentSubjectKind"
                className="wb-select"
                value={subjectKind}
                disabled={disabled || saving}
                onChange={(e) => {
                  setSubjectKind(e.target.value as ConsentSubjectKind);
                  setSelectedAssetIds([]);
                }}
              >
                <option value="portrait">肖像授权声明</option>
                <option value="voice">声音授权声明</option>
              </select>
            </div>
            <div className="wb-field">
              <label htmlFor={`${baseId}-subject`}>主体标识（非生物特征）</label>
              <input
                id={`${baseId}-subject`}
                name="consentSubjectLabel"
                type="text"
                className="wb-input"
                maxLength={MAX_CONSENT_LABEL_LEN}
                placeholder={subjectKind === 'portrait' ? '例如：品牌签约达人 A' : '例如：自有配音员 B'}
                value={subjectLabel}
                disabled={disabled || saving}
                onChange={(e) => setSubjectLabel(e.target.value)}
              />
            </div>
            <div className="wb-field">
              <label htmlFor={`${baseId}-by`}>确认人 / 团队</label>
              <input
                id={`${baseId}-by`}
                name="consentConfirmedBy"
                type="text"
                className="wb-input"
                maxLength={MAX_CONSENT_LABEL_LEN}
                placeholder="例如：内容运营-张三"
                value={confirmedBy}
                disabled={disabled || saving}
                onChange={(e) => setConfirmedBy(e.target.value)}
              />
            </div>
            <div className="wb-field">
              <label htmlFor={`${baseId}-note`}>授权凭证编号（可选）</label>
              <input
                id={`${baseId}-note`}
                name="consentEvidenceNote"
                type="text"
                className="wb-input"
                maxLength={MAX_CONSENT_NOTE_LEN}
                placeholder="例如：合同编号 / 邮件归档号"
                value={evidenceNote}
                disabled={disabled || saving}
                onChange={(e) => setEvidenceNote(e.target.value)}
              />
            </div>
          </div>

          {relevantAssets.length > 0 && (
            <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
              <span className="wb-muted">关联素材：</span>
              {relevantAssets.map((a) => (
                <label key={a.id} className="wb-row" style={{ gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={selectedAssetIds.includes(a.id)}
                    disabled={disabled || saving}
                    onChange={() => toggleAsset(a.id)}
                  />
                  <span>{a.filename}</span>
                </label>
              ))}
            </div>
          )}

          <label className={`wb-slot-check${accepted ? ' active' : ''}`} htmlFor={`${baseId}-accept`}>
            <input
              id={`${baseId}-accept`}
              name="consentDeclarationAccepted"
              type="checkbox"
              checked={accepted}
              disabled={disabled || saving}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            <span>{DEFAULT_CONSENT_DECLARATIONS[subjectKind]}</span>
          </label>

          <div className="wb-row">
            <button
              type="button"
              className="wb-btn wb-btn-sm wb-btn-primary"
              disabled={disabled || saving || !subjectLabel.trim() || !confirmedBy.trim() || !accepted}
              onClick={() => void handleAddEntry()}
            >
              {saving ? '保存中…' : '登记授权声明并写入本地清单'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
