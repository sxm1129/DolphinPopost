import { useEffect, useId, useRef, useState } from 'react';
import type { ScenarioPreset } from '../../../shared/recipe.ts';
import type { JobRecord } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  jobId: string;
  disabled?: boolean;
  onDerivedJob: (job: JobRecord) => void;
  onError: (msg: string) => void;
}

const RELAY_PRESETS: ReadonlyArray<{ value: Exclude<ScenarioPreset, 'custom'>; label: string }> = [
  { value: 'product_swap', label: '继续换品（基于当前成片）' },
  { value: 'overseas_dub', label: '继续出海换声 / 擦字幕' },
  { value: 'portrait_swap', label: '继续换人' },
  { value: 'portrait_and_product', label: '继续换人 + 换品' },
  { value: 'viral_remake', label: '继续二创重拍' },
];

export function JobRelayBar({ jobId, disabled = false, onDerivedJob, onError }: Props) {
  const selectId = useId();
  const [preset, setPreset] = useState<Exclude<ScenarioPreset, 'custom'>>('product_swap');
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const jobIdRef = useRef(jobId);
  jobIdRef.current = jobId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleDerive = async () => {
    if (disabled || busy) return;
    const startJobId = jobIdRef.current;
    setBusy(true);
    onError('');
    try {
      const { job } = await api.deriveJob(startJobId, { preset });
      if (!mountedRef.current || jobIdRef.current !== startJobId) return;
      onDerivedJob(job);
    } catch (err) {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && jobIdRef.current === startJobId) {
        setBusy(false);
      }
    }
  };

  return (
    <section
      className="wb-card"
      aria-label="基于成片继续接力"
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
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
          disabled={disabled || busy}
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
          disabled={disabled || busy}
          onClick={() => void handleDerive()}
        >
          {busy ? '创建派生任务中…' : '创建接力任务'}
        </button>
      </div>
      <span className="wb-muted" style={{ fontSize: 12 }}>
        将当前 final.mp4 作为新任务原片拷贝至独立目录，原任务成果与质检报告保持只读不破坏。
      </span>
    </section>
  );
}
