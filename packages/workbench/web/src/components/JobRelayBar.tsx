import { useEffect, useId, useRef, useState } from 'react';
import type { ScenarioPreset } from '../../../shared/recipe.ts';
import type { HookVariantSummary, JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  jobId: string;
  disabled?: boolean;
  onDerivedJob: (job: JobRecord) => void;
  onDerivedVariants?: (jobs: JobRecord[]) => void;
  onError: (msg: string) => void;
}

interface DraftHookRow {
  id: number;
  label: string;
  hookText: string;
  hookPrompt: string;
}

const MAX_HOOK_ROWS = 8;

const makeInitialHookRows = (): DraftHookRow[] => [
  { id: 1, label: '钩子 A', hookText: '', hookPrompt: '' },
  { id: 2, label: '钩子 B', hookText: '', hookPrompt: '' },
  { id: 3, label: '钩子 C', hookText: '', hookPrompt: '' },
];

const RELAY_PRESETS: ReadonlyArray<{ value: Exclude<ScenarioPreset, 'custom'>; label: string }> = [
  { value: 'product_swap', label: '继续换品（基于当前成片）' },
  { value: 'overseas_dub', label: '继续出海换声 / 擦字幕' },
  { value: 'portrait_swap', label: '继续换人' },
  { value: 'portrait_and_product', label: '继续换人 + 换品' },
  { value: 'viral_remake', label: '继续二创重拍' },
];

export function JobRelayBar({ jobId, disabled = false, onDerivedJob, onDerivedVariants, onError }: Props) {
  const selectId = useId();
  const hookEndId = useId();
  const hookPolicyId = useId();
  const [preset, setPreset] = useState<Exclude<ScenarioPreset, 'custom'>>('product_swap');
  const [busy, setBusy] = useState(false);
  const [hookPanelOpen, setHookPanelOpen] = useState(false);
  const [hookEndSec, setHookEndSec] = useState(3);
  const [hookEndSecDraft, setHookEndSecDraft] = useState<string | undefined>(undefined);
  const [hookPolicy, setHookPolicy] = useState<'ai_reshoot' | 'local_edit'>('ai_reshoot');
  const [hookRows, setHookRows] = useState<DraftHookRow[]>(makeInitialHookRows);
  const [hookBusy, setHookBusy] = useState(false);
  const [createdVariants, setCreatedVariants] = useState<HookVariantSummary[]>([]);
  const nextRowIdRef = useRef(4);
  const mountedRef = useRef(true);
  const jobIdRef = useRef(jobId);
  const reqSeqRef = useRef(0);
  jobIdRef.current = jobId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    setBusy(false);
    setHookBusy(false);
    setHookPanelOpen(false);
    setHookEndSec(3);
    setHookEndSecDraft(undefined);
    setHookPolicy('ai_reshoot');
    setPreset('product_swap');
    setHookRows(makeInitialHookRows());
    setCreatedVariants([]);
  }, [jobId]);

  const handleDerive = async () => {
    if (disabled || busy || hookBusy) return;
    const startJobId = jobIdRef.current;
    const seq = ++reqSeqRef.current;
    setBusy(true);
    onError('');
    try {
      const { job } = await api.deriveJob(startJobId, { preset });
      if (!mountedRef.current || jobIdRef.current !== startJobId || reqSeqRef.current !== seq) return;
      onDerivedJob(job);
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        setBusy(false);
      }
    }
  };

  const clampHookEndSec = (value: number) => Number(Math.max(1, Math.min(6, value)).toFixed(1));

  const parseHookEndSecDraft = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const v = Number(raw);
    return Number.isFinite(v) ? clampHookEndSec(v) : fallback;
  };

  const validHookRows = hookRows.filter((r) => r.hookPrompt.trim() || r.hookText.trim());

  const handleDeriveHooks = async () => {
    if (disabled || busy || hookBusy) return;
    if (validHookRows.length === 0) {
      onError('请至少填写一条前 3s 钩子提示词或开场台词。');
      return;
    }
    const startJobId = jobIdRef.current;
    const seq = ++reqSeqRef.current;
    setHookBusy(true);
    onError('');
    try {
      const clampedEnd = parseHookEndSecDraft(hookEndSecDraft, hookEndSec);
      setHookEndSec(clampedEnd);
      setHookEndSecDraft(undefined);
      const res = await api.deriveHookVariants(startJobId, {
        hookEndSec: clampedEnd,
        hookPolicy,
        variants: validHookRows.map((r) => ({
          label: r.label.trim() || undefined,
          hookPrompt: r.hookPrompt.trim() || r.hookText.trim(),
          ...(r.hookText.trim() ? { hookText: r.hookText.trim() } : {}),
        })),
      });
      if (!mountedRef.current || jobIdRef.current !== startJobId || reqSeqRef.current !== seq) return;
      setCreatedVariants(res.variants);
      const jobs = res.variants.map((v) => v.job);
      if (onDerivedVariants) {
        onDerivedVariants(jobs);
      } else if (jobs[0]) {
        onDerivedJob(jobs[0]);
      }
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId && reqSeqRef.current === seq) {
        setHookBusy(false);
      }
    }
  };

  const updateRow = (id: number, patch: Partial<Omit<DraftHookRow, 'id'>>) => {
    setHookRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const addRow = () => {
    setHookRows((prev) => {
      if (prev.length >= MAX_HOOK_ROWS) return prev;
      const id = nextRowIdRef.current++;
      return [...prev, { id, label: `钩子 ${String.fromCharCode(65 + (prev.length % 26))}`, hookText: '', hookPrompt: '' }];
    });
  };

  const removeRow = (id: number) => {
    setHookRows((prev) => (prev.length <= 1 ? prev : prev.filter((r) => r.id !== id)));
  };

  return (
    <section
      className="wb-card"
      aria-label="基于成片继续接力"
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      <div className="wb-card-title" style={{ marginBottom: 0 }}>
        <span>一键接力派生任务（保留当前成片不受影响）</span>
      </div>
      <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="wb-label" htmlFor={selectId} style={{ margin: 0 }}>
          下一步动作
        </label>
        <select
          id={selectId}
          name="relayPreset"
          className="wb-select"
          style={{ width: 'auto', minWidth: 220, maxWidth: '100%', flex: '0 1 auto' }}
          value={preset}
          disabled={disabled || busy || hookBusy}
          onChange={(e) => setPreset(e.target.value as Exclude<ScenarioPreset, 'custom'>)}
        >
          {RELAY_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="wb-btn wb-btn-primary wb-btn-sm"
          disabled={disabled || busy || hookBusy}
          onClick={() => void handleDerive()}
        >
          {busy ? '创建派生任务中…' : '创建接力任务'}
        </button>
        <button
          type="button"
          className="wb-btn wb-btn-sm"
          disabled={disabled || busy || hookBusy}
          aria-expanded={hookPanelOpen}
          onClick={() => setHookPanelOpen((v) => !v)}
        >
          {hookPanelOpen ? '收起钩子批量裂变' : '1 母版 × N 前 3s 钩子裂变'}
        </button>
      </div>
      <span className="wb-muted" style={{ fontSize: 12 }}>
        将当前 final.mp4 作为新任务原片拷贝至独立目录，原任务成果与质检报告保持只读不破坏。
      </span>

      {hookPanelOpen && (
        <div
          aria-label="前 3s 钩子批量 A/B 裂变"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--border)',
            background: 'var(--bg-2)',
          }}
        >
          <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <strong style={{ fontSize: 13 }}>1 母版 × N 前 {hookEndSec.toFixed(1)}s 钩子批量 A/B 裂变</strong>
            <span className="wb-badge wb-badge-ok">
              固定 {hookEndSec.toFixed(1)}s 后核心演示段（缓存复用或保留原片段 · 0 额外扣费）
            </span>
          </div>
          <div className="wb-row" style={{ gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <label className="wb-row" htmlFor={hookEndId} style={{ gap: 6, fontSize: 12 }}>
              <span>首镜钩子时长（秒）</span>
              <input
                id={hookEndId}
                name="hookEndSec"
                type="number"
                className="wb-input wb-trim-num"
                style={{ width: 72 }}
                min={1}
                max={6}
                step={0.5}
                value={hookEndSecDraft ?? String(hookEndSec)}
                disabled={disabled || hookBusy}
                onChange={(e) => {
                  setHookEndSecDraft(e.target.value);
                }}
                onBlur={(e) => {
                  const hadDraft = hookEndSecDraft !== undefined;
                  const raw = e.target.value;
                  setHookEndSecDraft(undefined);
                  if (hadDraft && raw.trim() !== '') {
                    const next = parseHookEndSecDraft(raw, hookEndSec);
                    setHookEndSec(next);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </label>
            <label className="wb-row" htmlFor={hookPolicyId} style={{ gap: 6, fontSize: 12 }}>
              <span>首镜策略</span>
              <select
                id={hookPolicyId}
                name="hookPolicy"
                className="wb-select"
                style={{ width: 'auto' }}
                value={hookPolicy}
                disabled={disabled || hookBusy}
                onChange={(e) => setHookPolicy(e.target.value as 'ai_reshoot' | 'local_edit')}
              >
                <option value="ai_reshoot">AI 重拍首镜钩子</option>
                <option value="local_edit">局部替换首镜钩子</option>
              </select>
            </label>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {hookRows.map((row) => (
              <div
                key={row.id}
                className="wb-row"
                style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}
              >
                <input
                  type="text"
                  name={`hookLabel-${row.id}`}
                  aria-label={`变体标签 ${row.id}`}
                  className="wb-input"
                  style={{ width: 92 }}
                  placeholder="钩子 A"
                  value={row.label}
                  disabled={disabled || hookBusy}
                  onChange={(e) => updateRow(row.id, { label: e.target.value })}
                />
                <input
                  type="text"
                  name={`hookText-${row.id}`}
                  aria-label={`开场台词 ${row.id}`}
                  className="wb-input"
                  style={{ flex: '1 1 160px', minWidth: 140 }}
                  placeholder="开场 3s 口播台词（可选）"
                  value={row.hookText}
                  disabled={disabled || hookBusy}
                  onChange={(e) => updateRow(row.id, { hookText: e.target.value })}
                />
                <input
                  type="text"
                  name={`hookPrompt-${row.id}`}
                  aria-label={`画面提示 ${row.id}`}
                  className="wb-input"
                  style={{ flex: '1.4 1 200px', minWidth: 160 }}
                  placeholder="首镜画面 / 钩子提示词"
                  value={row.hookPrompt}
                  disabled={disabled || hookBusy}
                  onChange={(e) => updateRow(row.id, { hookPrompt: e.target.value })}
                />
                {hookRows.length > 1 && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-sm"
                    aria-label={`移除 ${row.label || `变体 ${row.id}`}`}
                    disabled={disabled || hookBusy}
                    onClick={() => removeRow(row.id)}
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {hookRows.length < MAX_HOOK_ROWS && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                disabled={disabled || hookBusy}
                onClick={addRow}
              >
                + 新增钩子变体
              </button>
            )}
            <button
              type="button"
              className="wb-btn wb-btn-primary wb-btn-sm"
              disabled={disabled || hookBusy || validHookRows.length === 0}
              onClick={() => void handleDeriveHooks()}
            >
              {hookBusy
                ? '批量派生中…'
                : `批量创建钩子变体（${validHookRows.length} 条）`}
            </button>
          </div>
          {createdVariants.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="wb-muted" style={{ fontSize: 12 }}>
                已创建 {createdVariants.length} 条 A/B 钩子变体任务（点击可切换查看）：
              </span>
              <div className="wb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                {createdVariants.map((v) => (
                  <button
                    key={v.job.id}
                    type="button"
                    className="wb-btn wb-btn-sm"
                    onClick={() => onDerivedJob(v.job)}
                  >
                    {v.label} · {v.tailMode === 'cached_hybrid' ? `命中后段缓存 ${v.cachedTailUnits} 段` : '后段保留原片段（0 费）'}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
