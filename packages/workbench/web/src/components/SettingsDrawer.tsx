import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BudgetSummary, GroupedModels, JobModels, ModelCapabilityMeta, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { defaultGroupModel, defaultVideoModel, pickSupportedVideoResolution } from '../../../shared/portrait-model.ts';
import {
  api,
  buildModelOptions,
  CUSTOM_MODEL_OPTION,
  EMPTY_MODELS,
  extractOrigin,
  normalizeModelPickerState,
  type MaaSConnectionState,
  type OrphanedBudgetItem,
} from '../api.ts';
import { useConfirmDialog } from './ConfirmDialog.tsx';

export interface ModelPickerProps {
  id: string;
  value: string;
  primaryOptions: string[];
  primaryLabel?: string;
  allOptions: string[];
  meta?: Record<string, ModelCapabilityMeta>;
  capabilityKind?: 'llm' | 'image' | 'video' | 'tts';
  disabled?: boolean;
  placeholder?: string;
  customPlaceholder?: string;
  onFocus?: () => void;
  onBlur?: () => void;
  onChange: (nextValue: string) => void;
}

function ModelCapabilityHints({
  modelId,
  meta,
  kind,
}: {
  modelId: string;
  meta?: Record<string, ModelCapabilityMeta>;
  kind?: 'llm' | 'image' | 'video' | 'tts';
}) {
  const trimmed = modelId.trim();
  const cap = trimmed && meta ? meta[trimmed] : undefined;
  if (!cap) return null;
  const pills: Array<{ label: string; tone: string }> = [];
  if (kind === 'llm' && cap.supportsJsonMode !== undefined) {
    pills.push(
      cap.supportsJsonMode
        ? { label: 'JSON', tone: 'wb-badge-ok' }
        : { label: '非原生JSON', tone: 'wb-badge-warn' },
    );
  }
  if (kind === 'video' && cap.supportsRealPersonAssets !== undefined) {
    pills.push(
      cap.supportsRealPersonAssets
        ? { label: '支持真人资产库', tone: 'wb-badge-ok' }
        : { label: '未开放真人资产库', tone: 'wb-badge-muted' },
    );
  }
  const tiers = cap.supportedResolutions?.length ? cap.supportedResolutions : cap.resolutions;
  if (kind === 'video' && tiers && tiers.length > 0) {
    pills.push({ label: `档位: ${tiers.join('/')}`, tone: 'wb-badge-muted' });
  }
  if (cap.pricingUnit) {
    pills.push({ label: `计价: ${cap.pricingUnit}`, tone: 'wb-badge-muted' });
  }
  if (pills.length === 0) return null;
  return (
    <div className="wb-row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
      {pills.map((p) => (
        <span key={p.label} className={`wb-badge ${p.tone}`} style={{ fontSize: 10 }}>
          {p.label}
        </span>
      ))}
    </div>
  );
}

export function ModelPicker({
  id,
  value,
  primaryOptions,
  primaryLabel = '推荐分类',
  allOptions,
  meta,
  capabilityKind,
  disabled,
  placeholder = '-- 请选择模型 --',
  customPlaceholder = '输入自定义模型 ID',
  onFocus,
  onBlur,
  onChange,
}: ModelPickerProps) {
  const customInputRef = useRef<HTMLInputElement>(null);
  const prevValueRef = useRef(value);
  const userTypedInCustomRef = useRef<string | null>(null);
  const dedupedPrimary = useMemo(() => buildModelOptions(primaryOptions, []), [primaryOptions]);
  const mergedOptions = useMemo(() => buildModelOptions(primaryOptions, allOptions), [primaryOptions, allOptions]);
  const fallbackOptions = useMemo(() => {
    const primarySet = new Set(dedupedPrimary);
    return mergedOptions.filter((m) => !primarySet.has(m));
  }, [dedupedPrimary, mergedOptions]);

  const normalized = normalizeModelPickerState(mergedOptions, value);
  // Only track explicit user opt-in to custom mode; async catalog hydration must
  // return known values to the searchable dropdown automatically.
  const [manualCustom, setManualCustom] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const showCustomInput = manualCustom || normalized.isCustom;
  const showSearch = mergedOptions.length >= 12 && !showCustomInput;
  const queryNorm = showSearch ? searchQuery.trim().toLowerCase() : '';
  const filteredPrimary = useMemo(() => {
    if (!queryNorm) return dedupedPrimary;
    return dedupedPrimary.filter((m) => m.toLowerCase().includes(queryNorm) || m === value.trim());
  }, [dedupedPrimary, queryNorm, value]);
  const filteredFallback = useMemo(() => {
    if (!queryNorm) return fallbackOptions;
    return fallbackOptions.filter((m) => m.toLowerCase().includes(queryNorm) || m === value.trim());
  }, [fallbackOptions, queryNorm, value]);
  const matchCount = useMemo(() => {
    if (!queryNorm) return mergedOptions.length;
    return mergedOptions.filter((m) => m.toLowerCase().includes(queryNorm)).length;
  }, [mergedOptions, queryNorm]);

  useEffect(() => {
    const valueChanged = value !== prevValueRef.current;
    prevValueRef.current = value;
    if (!valueChanged || !normalized.hasCurrentInOptions) return;
    const isFocused = document.activeElement === customInputRef.current;
    const matchesTyped =
      userTypedInCustomRef.current !== null && value.trim() === userTypedInCustomRef.current.trim();
    if (!isFocused && !matchesTyped) {
      setManualCustom(false);
      userTypedInCustomRef.current = null;
    }
  }, [normalized.hasCurrentInOptions, value]);

  const selectValue = showCustomInput ? CUSTOM_MODEL_OPTION : normalized.selectValue;

  return (
    <div className="wb-model-picker">
      {showSearch && (
        <div className="wb-model-search-row">
          <input
            id={`${id}-search`}
            name={`${id}-search`}
            type="search"
            className="wb-input wb-model-search-input"
            aria-label={`${id} 搜索模型`}
            value={searchQuery}
            disabled={disabled}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
            placeholder={`搜索筛选模型（共 ${mergedOptions.length} 个）...`}
          />
          {queryNorm && (
            <span className="wb-muted wb-model-search-count">
              匹配 {matchCount}/{mergedOptions.length}
            </span>
          )}
        </div>
      )}
      <select
        id={id}
        name={id}
        className="wb-select"
        value={selectValue}
        disabled={disabled}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={(e) => {
          const next = e.target.value;
          if (next === CUSTOM_MODEL_OPTION) {
            userTypedInCustomRef.current = value;
            setSearchQuery('');
            setManualCustom(true);
            window.setTimeout(() => customInputRef.current?.focus(), 0);
            return;
          }
          userTypedInCustomRef.current = null;
          setManualCustom(false);
          onChange(next);
        }}
      >
        <option value="">{placeholder}</option>
        {filteredPrimary.length > 0 && (
          <optgroup label={primaryLabel}>
            {filteredPrimary.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </optgroup>
        )}
        {filteredFallback.length > 0 && (
          <optgroup label={filteredPrimary.length > 0 ? '全部可用模型' : '可用模型'}>
            {filteredFallback.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </optgroup>
        )}
        <option value={CUSTOM_MODEL_OPTION}>自定义模型 ID...</option>
      </select>
      {showCustomInput && (
        <input
          ref={customInputRef}
          id={`${id}-custom`}
          name={`${id}-custom`}
          type="text"
          className="wb-input"
          aria-label={`${id} 自定义模型 ID`}
          value={value}
          disabled={disabled}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
          onChange={(e) => {
            const nextValue = e.target.value;
            userTypedInCustomRef.current = nextValue;
            onChange(nextValue);
          }}
          placeholder={customPlaceholder}
        />
      )}
      <ModelCapabilityHints modelId={value} meta={meta} kind={capabilityKind} />
    </div>
  );
}

interface Props {
  config: WorkbenchPublicConfig;
  models: GroupedModels;
  configLoadFailed?: boolean;
  onBudgetSummaryUpdated?: (summary: BudgetSummary) => void;
  onClose: () => void;
  onSaved: (
    next: WorkbenchPublicConfig | null,
    nextModels: GroupedModels,
    connectionState: MaaSConnectionState,
    maasError?: string,
  ) => void;
}

function formatDailyAmountLimits(map?: Record<string, number>): string {
  if (!map) return '';
  return Object.entries(map)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
}

type BudgetFieldKey = 'maxJobUnits' | 'maxDailyUnits' | 'dailyAmounts';

function parseBudgetPatchFromInputs(
  jobUnitsRaw: string,
  dailyUnitsRaw: string,
  amountsRaw: string,
  prevCurrencyKeys: readonly string[],
  dirtyFields: ReadonlySet<BudgetFieldKey>,
): {
  maxBillableUnitsPerJob?: number | null;
  maxDailyBillableUnits?: number | null;
  maxDailyAmountByCurrency?: Record<string, number | null> | null;
} | undefined {
  const parseIntOrNull = (raw: string, label: string): number | null => {
    const t = raw.trim();
    if (!t) return null;
    if (!/^\d+$/.test(t) || !Number.isSafeInteger(Number(t))) {
      throw new Error(`${label}必须为非负整数（留空表示不限制）`);
    }
    return Number(t);
  };
  const out: {
    maxBillableUnitsPerJob?: number | null;
    maxDailyBillableUnits?: number | null;
    maxDailyAmountByCurrency?: Record<string, number | null> | null;
  } = {};
  if (dirtyFields.has('maxJobUnits')) {
    out.maxBillableUnitsPerJob = parseIntOrNull(jobUnitsRaw, '单任务计费单元上限');
  }
  if (dirtyFields.has('maxDailyUnits')) {
    out.maxDailyBillableUnits = parseIntOrNull(dailyUnitsRaw, '每日计费单元上限');
  }
  if (dirtyFields.has('dailyAmounts')) {
    const trimmedAmounts = amountsRaw.trim();
    if (trimmedAmounts) {
      const next: Record<string, number | null> = {};
      for (const prevKey of prevCurrencyKeys) next[prevKey.toUpperCase()] = null;
      for (const part of trimmedAmounts.split(/[,，]/)) {
        const token = part.trim();
        if (!token) continue;
        const m = /^([A-Za-z][A-Za-z0-9_]{1,15})\s*[:=]\s*(\d+(?:\.\d+)?)$/.exec(token);
        if (!m) {
          throw new Error(`分币种每日金额上限格式无效：「${token}」（示例：USD:10, CNY:50）`);
        }
        const cur = m[1]!.toUpperCase();
        const val = Number(m[2]!);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`分币种每日金额上限无效：「${token}」`);
        }
        next[cur] = val;
      }
      out.maxDailyAmountByCurrency = next;
    } else if (prevCurrencyKeys.length > 0) {
      out.maxDailyAmountByCurrency = null;
    } else {
      out.maxDailyAmountByCurrency = null;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function SettingsDrawer({ config, models, configLoadFailed, onBudgetSummaryUpdated, onClose, onSaved }: Props) {
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [defaults, setDefaults] = useState<JobModels>(config.defaults);
  const [maxJobUnits, setMaxJobUnits] = useState(
    config.budget?.maxBillableUnitsPerJob !== undefined ? String(config.budget.maxBillableUnitsPerJob) : '',
  );
  const [maxDailyUnits, setMaxDailyUnits] = useState(
    config.budget?.maxDailyBillableUnits !== undefined ? String(config.budget.maxDailyBillableUnits) : '',
  );
  const [dailyAmountsText, setDailyAmountsText] = useState(
    formatDailyAmountLimits(config.budget?.maxDailyAmountByCurrency),
  );
  const [dirtyBudgetCount, setDirtyBudgetCount] = useState(0);
  const dirtyBudgetRef = useRef<Set<BudgetFieldKey>>(new Set());
  const baselineBudgetCurrencyKeysRef = useRef<string[]>(
    Object.keys(config.budget?.maxDailyAmountByCurrency ?? {}),
  );
  const budgetDirty = dirtyBudgetCount > 0;
  const [budgetSummary, setBudgetSummary] = useState<BudgetSummary | undefined>(config.budgetSummary);
  const [orphanedItems, setOrphanedItems] = useState<OrphanedBudgetItem[]>([]);
  const [loadingOrphaned, setLoadingOrphaned] = useState(false);
  const [resolvingOrphanKey, setResolvingOrphanKey] = useState<string | null>(null);
  const [orphanErr, setOrphanErr] = useState('');
  const confirmDialog = useConfirmDialog();
  const mountedRef = useRef(true);
  const orphanSeqRef = useRef(0);
  const resolvingOrphanRef = useRef(false);
  const confirmingOrphanRef = useRef(false);
  const busyRef = useRef(false);
  const onBudgetSummaryUpdatedRef = useRef(onBudgetSummaryUpdated);
  onBudgetSummaryUpdatedRef.current = onBudgetSummaryUpdated;
  const [catalog, setCatalog] = useState<GroupedModels>(models);
  const [saving, setSaving] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  const [confirmClearKey, setConfirmClearKey] = useState(false);
  const [confirmDiscardClose, setConfirmDiscardClose] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dirtyDefaultsCount, setDirtyDefaultsCount] = useState(0);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');

  const actionSeqRef = useRef(0);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const backdropDownRef = useRef(false);
  const baselineBaseUrlRef = useRef(config.baseUrl);
  const baselineDefaultsRef = useRef<JobModels>({ ...config.defaults });
  const baseUrlDirtyRef = useRef(false);
  const dirtyDefaultsRef = useRef<Set<keyof JobModels>>(new Set());
  const explicitlyClearedRef = useRef<Set<keyof Omit<JobModels, 'videoResolution'>>>(new Set());
  const drawerRef = useRef<HTMLDivElement>(null);
  const keepEditingBtnRef = useRef<HTMLButtonElement>(null);
  const discardReturnFocusRef = useRef<HTMLElement | null>(null);
  const prevConfirmDiscardRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const busy = saving || clearingKey || refreshing;
  busyRef.current = busy;
  const closeLocked = saving || clearingKey;
  const baseUrlChanged = configLoadFailed
    ? baseUrlDirtyRef.current && baseUrl.trim() !== baselineBaseUrlRef.current.trim()
    : baseUrl.trim() !== baselineBaseUrlRef.current.trim();
  const gatewayDirty = baseUrlChanged || apiKey.trim().length > 0;
  const isDirty = gatewayDirty || dirtyDefaultsCount > 0 || budgetDirty;

  const requestClose = useCallback(() => {
    backdropDownRef.current = false;
    if (closeLocked) return;
    if (isDirty) {
      const active = document.activeElement;
      discardReturnFocusRef.current =
        active instanceof HTMLElement && drawerRef.current?.contains(active) ? active : null;
      setConfirmDiscardClose(true);
      return;
    }
    onClose();
  }, [closeLocked, isDirty, onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionSeqRef.current += 1;
      orphanSeqRef.current += 1;
    };
  }, []);

  const refreshOrphanedBudget = useCallback(async () => {
    const seq = ++orphanSeqRef.current;
    if (mountedRef.current) setLoadingOrphaned(true);
    try {
      const res = await api.listOrphanedBudget();
      if (!mountedRef.current || seq !== orphanSeqRef.current) return;
      if (res && res.ok === true && res.budgetSummary && Array.isArray(res.budgetSummary.dailyByCurrency)) {
        setBudgetSummary(res.budgetSummary);
        setOrphanedItems(Array.isArray(res.items) ? res.items : []);
        setOrphanErr('');
        onBudgetSummaryUpdatedRef.current?.(res.budgetSummary);
      }
    } catch (e) {
      if (!mountedRef.current || seq !== orphanSeqRef.current) return;
      setOrphanErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current && seq === orphanSeqRef.current) setLoadingOrphaned(false);
    }
  }, []);

  useEffect(() => {
    void refreshOrphanedBudget();
  }, [refreshOrphanedBudget]);

  useEffect(() => {
    if (config.budgetSummary && Array.isArray(config.budgetSummary.dailyByCurrency)) {
      setBudgetSummary((prev) => prev ?? config.budgetSummary);
    }
  }, [config.budgetSummary]);

  const handleResolveGlobalOrphan = async (
    resolution: 'released' | 'committed',
    reservationId?: string,
  ) => {
    if (busyRef.current || resolvingOrphanRef.current || confirmingOrphanRef.current) return;
    const isRelease = resolution === 'released';
    let title: string;
    let message: string;
    let confirmLabel: string;
    if (reservationId) {
      const item = orphanedItems.find((entry) => entry.id === reservationId);
      const amountLabel = item
        ? item.amount !== null && item.currency
          ? `${item.currency} ${item.amount.toFixed(2)}`
          : `${item.billableUnits} 单元`
        : '未知金额';
      const context = item
        ? `预留 ${item.unitId}（任务 ${item.jobId}${item.jobExists ? '' : '，任务已删除'}，${amountLabel}）`
        : `预留 ${reservationId}`;
      title = isRelease ? '确认释放该条中断预留？' : '确认将该条中断预留记为已消耗？';
      message = isRelease
        ? `${context}。仅当您已在平台账单确认该请求未实际扣费时才应释放，释放后将解锁对应本机预算额度。确定继续吗？`
        : `${context}。核对平台账单后将其记为已消耗，该额度将继续计入已消耗预算且不可再释放。确定继续吗？`;
      confirmLabel = isRelease ? '确认未扣费并释放' : '确认记已消耗';
    } else {
      const activeSummary = budgetSummary ?? config.budgetSummary;
      const totalCount = Math.max(activeSummary?.orphanedCount ?? 0, orphanedItems.length);
      const deletedCount = orphanedItems.filter((item) => !item.jobExists).length;
      const amountTotals = new Map<string, number>();
      let totalUnits = 0;
      for (const item of orphanedItems) {
        totalUnits += item.billableUnits;
        if (item.amount !== null && item.currency) {
          amountTotals.set(item.currency, (amountTotals.get(item.currency) ?? 0) + item.amount);
        }
      }
      const amountSummary = amountTotals.size > 0
        ? `，金额合计 ${Array.from(amountTotals.entries()).map(([cur, sum]) => `${cur} ${sum.toFixed(2)}`).join(' / ')}`
        : '';
      const unitSummary = orphanedItems.length > 0 ? `，计费单元合计 ${totalUnits}` : '';
      const deletedSummary = deletedCount > 0 ? `（含 ${deletedCount} 条已删除任务记录）` : '';
      title = isRelease ? '确认释放全部中断预留？' : '确认将全部中断预留记为已消耗？';
      message = isRelease
        ? `即将释放全局共 ${totalCount} 条中断待核对预留${deletedSummary}${amountSummary}${unitSummary}。仅当您已在平台账单确认这些请求均未实际扣费时才应全部释放。确定继续吗？`
        : `即将把全局共 ${totalCount} 条中断待核对预留${deletedSummary}${amountSummary}${unitSummary}记为已消耗，对应额度将继续计入已消耗预算且不可再释放。确定继续吗？`;
      confirmLabel = isRelease ? '确认释放全部' : '确认全部记已消耗';
    }

    confirmingOrphanRef.current = true;
    let confirmed = false;
    try {
      confirmed = await confirmDialog({
        title,
        message,
        confirmLabel,
        cancelLabel: '取消',
        danger: isRelease,
      });
    } finally {
      confirmingOrphanRef.current = false;
    }
    if (!confirmed || !mountedRef.current || busyRef.current || resolvingOrphanRef.current) return;

    const key = reservationId ? `${reservationId}:${resolution}` : `all:${resolution}`;
    resolvingOrphanRef.current = true;
    setResolvingOrphanKey(key);
    setOrphanErr('');
    try {
      const res = await api.resolveGlobalOrphanedBudget({
        resolution,
        ...(reservationId ? { reservationId } : { scope: 'all' }),
      });
      if (!mountedRef.current) return;
      if (res?.budgetSummary && Array.isArray(res.budgetSummary.dailyByCurrency)) {
        setBudgetSummary(res.budgetSummary);
        onBudgetSummaryUpdatedRef.current?.(res.budgetSummary);
      }
      await refreshOrphanedBudget();
    } catch (e) {
      if (mountedRef.current) {
        setOrphanErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      resolvingOrphanRef.current = false;
      if (mountedRef.current) setResolvingOrphanKey(null);
    }
  };

  // Body scroll-lock + focus-in / restore focus on close
  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => {
      drawerRef.current?.focus();
    }, 0);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      previousFocusRef.current?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape' && !closeLocked) {
        if (confirmClearKey) {
          setConfirmClearKey(false);
          return;
        }
        if (confirmDiscardClose) {
          setConfirmDiscardClose(false);
          return;
        }
        requestClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeLocked, confirmClearKey, confirmDiscardClose, requestClose]);

  useEffect(() => {
    if (!isDirty) setConfirmDiscardClose(false);
  }, [isDirty]);

  useEffect(() => {
    const wasOpen = prevConfirmDiscardRef.current;
    prevConfirmDiscardRef.current = confirmDiscardClose;
    if (confirmDiscardClose) {
      keepEditingBtnRef.current?.focus();
    } else if (wasOpen && !drawerRef.current?.contains(document.activeElement)) {
      const target = discardReturnFocusRef.current;
      if (target && drawerRef.current?.contains(target)) {
        target.focus();
      } else {
        drawerRef.current?.focus();
      }
    }
  }, [confirmDiscardClose]);

  useEffect(() => {
    setCatalog(models);
  }, [models]);

  const handleDrawerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !drawerRef.current) return;
    if (document.querySelector('dialog[open]')) return;
    const focusables = Array.from(
      drawerRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === drawerRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const savedOrigin = extractOrigin(config.baseUrl);
  const nextOrigin = extractOrigin(baseUrl);
  const originChanged = Boolean(savedOrigin && savedOrigin !== nextOrigin);
  const willClearKeyOnOriginChange = originChanged && config.hasApiKey && !apiKey.trim();

  const handleClearKey = async () => {
    if (busy) return;
    const seq = ++actionSeqRef.current;
    setClearingKey(true);
    setErr('');
    setNotice('');
    try {
      const updated = await api.updateConfig({ clearApiKey: true });
      if (seq !== actionSeqRef.current) return;
      explicitlyClearedRef.current.clear();
      setConfirmClearKey(false);
      setConfirmDiscardClose(false);
      setApiKey('');
      setCatalog(EMPTY_MODELS);
      onSaved(updated, EMPTY_MODELS, 'unconfigured', '');
      setNotice('已清除本机保存的 MaaS API Key。');
    } catch (e) {
      if (seq !== actionSeqRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === actionSeqRef.current) setClearingKey(false);
    }
  };

  const handleSave = async (options: { keepOpen?: boolean } = {}) => {
    if (busy) return;
    const seq = ++actionSeqRef.current;
    setSaving(true);
    setErr('');
    setNotice('');
    try {
      const trimmedUrl = baseUrl.trim();
      const trimmedKey = apiKey.trim();
      const dirtyDefaults: Partial<JobModels> = {};
      for (const key of dirtyDefaultsRef.current) {
        if (key === 'videoResolution') {
          dirtyDefaults.videoResolution = defaults.videoResolution;
        } else {
          dirtyDefaults[key] = defaults[key];
        }
      }
      const budgetPatch =
        dirtyBudgetRef.current.size > 0
          ? parseBudgetPatchFromInputs(
              maxJobUnits,
              maxDailyUnits,
              dailyAmountsText,
              baselineBudgetCurrencyKeysRef.current,
              dirtyBudgetRef.current,
            )
          : undefined;
      const patch: Parameters<typeof api.updateConfig>[0] = {
        ...(baseUrlChanged || (!configLoadFailed && trimmedUrl !== config.baseUrl)
          ? { baseUrl: trimmedUrl }
          : {}),
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(Object.keys(dirtyDefaults).length > 0 ? { defaults: dirtyDefaults } : {}),
        ...(budgetPatch ? { budget: budgetPatch } : {}),
      };
      const prevBaselineBaseUrl = baselineBaseUrlRef.current;
      const endpointOrKeyChanged = Boolean(patch.baseUrl || patch.apiKey);
      const updated = await api.updateConfig(patch);
      if (seq !== actionSeqRef.current) return;
      baselineBaseUrlRef.current = updated.baseUrl;
      baselineDefaultsRef.current = { ...updated.defaults };
      baseUrlDirtyRef.current = false;
      dirtyDefaultsRef.current.clear();
      setDirtyDefaultsCount(0);
      setConfirmClearKey(false);
      setConfirmDiscardClose(false);
      setShowApiKey(false);
      setBaseUrl(updated.baseUrl);
      setDefaults(updated.defaults);
      setMaxJobUnits(
        updated.budget?.maxBillableUnitsPerJob !== undefined ? String(updated.budget.maxBillableUnitsPerJob) : '',
      );
      setMaxDailyUnits(
        updated.budget?.maxDailyBillableUnits !== undefined ? String(updated.budget.maxDailyBillableUnits) : '',
      );
      setDailyAmountsText(formatDailyAmountLimits(updated.budget?.maxDailyAmountByCurrency));
      baselineBudgetCurrencyKeysRef.current = Object.keys(updated.budget?.maxDailyAmountByCurrency ?? {});
      dirtyBudgetRef.current.clear();
      setDirtyBudgetCount(0);
      if (updated.budgetSummary && Array.isArray(updated.budgetSummary.dailyByCurrency)) {
        setBudgetSummary(updated.budgetSummary);
      }
      setApiKey('');

      if (updated.baseUrl && updated.hasApiKey) {
        try {
          const nextModels = await api.listMaasModels();
          if (seq !== actionSeqRef.current) return;
          if (nextModels.unconfigured) {
            setCatalog(EMPTY_MODELS);
            onSaved(updated, EMPTY_MODELS, 'unconfigured', '');
            setErr('配置已保存，但服务端提示 MaaS 尚未完成配置，请核对 Base URL 与 API Key。');
            return;
          }
          if (originChanged) {
            explicitlyClearedRef.current.clear();
          }
          let effectiveUpdated = updated;
          let autoSelectedVideo = '';
          const autoSelectedLabels: string[] = [];
          const allowAutoSelect = configLoadFailed
            ? Boolean(patch.baseUrl || patch.apiKey)
            : !config?.baseUrl || !config?.hasApiKey || originChanged;
          if (allowAutoSelect) {
            const autoPatch: Partial<JobModels> = {};
            const groups: Array<{ key: keyof Omit<JobModels, 'videoResolution'>; label: string }> = [
              { key: 'llm', label: 'LLM' },
              { key: 'image', label: '生图' },
              { key: 'video', label: '视频' },
              { key: 'tts', label: 'TTS' },
            ];
            for (const { key, label } of groups) {
              const explicitlyCleared =
                explicitlyClearedRef.current.has(key) ||
                (dirtyDefaults[key] !== undefined && !dirtyDefaults[key].trim());
              if (explicitlyCleared || updated.defaults[key].trim()) continue;
              const preferred = defaultGroupModel(nextModels, key);
              if (!preferred) continue;
              autoPatch[key] = preferred;
              autoSelectedLabels.push(`${label} ${preferred}`);
              if (key === 'video') {
                autoSelectedVideo = preferred;
                const autoRes =
                  dirtyDefaults.videoResolution !== undefined
                    ? updated.defaults.videoResolution
                    : pickSupportedVideoResolution(nextModels.meta?.[preferred], updated.defaults.videoResolution);
                if (autoRes !== updated.defaults.videoResolution) {
                  autoPatch.videoResolution = autoRes;
                }
              }
            }
            if (Object.keys(autoPatch).length > 0) {
              const persisted = await api
                .updateConfig({ defaults: autoPatch })
                .catch(() => null);
              if (seq !== actionSeqRef.current) return;
              if (persisted) {
                effectiveUpdated = persisted;
                baselineDefaultsRef.current = { ...persisted.defaults };
                setDefaults(persisted.defaults);
              } else {
                autoSelectedVideo = '';
                autoSelectedLabels.length = 0;
              }
            }
          }
          setCatalog(nextModels);
          onSaved(effectiveUpdated, nextModels, 'connected', '');
          const missingDefault =
            !effectiveUpdated.defaults.llm.trim() ||
            !effectiveUpdated.defaults.image.trim() ||
            !effectiveUpdated.defaults.video.trim() ||
            !effectiveUpdated.defaults.tts.trim();
          const extraAutoLabels = autoSelectedLabels.filter((entry) => !entry.startsWith('视频 '));
          const extraSummary = extraAutoLabels.length > 0 ? `，同时自动填入 ${extraAutoLabels.join('、')}` : '';
          if (missingDefault) {
            setNotice(
              autoSelectedVideo
                ? `已连接并自动设为默认视频模型 ${autoSelectedVideo}${extraSummary}，请补全其余默认模型后再保存`
                : extraAutoLabels.length > 0
                  ? `已连接并自动填入 ${extraAutoLabels.join('、')}，请补全其余默认模型后再保存`
                  : '已连接，请选择默认模型后再保存',
            );
            return;
          }
          if (options.keepOpen) {
            setNotice(
              autoSelectedVideo
                ? `已保存连接并刷新模型列表（共 ${nextModels.all.length} 个），自动设为默认视频模型 ${autoSelectedVideo}${extraSummary}。`
                : extraAutoLabels.length > 0
                  ? `已保存连接并刷新模型列表（共 ${nextModels.all.length} 个），自动填入 ${extraAutoLabels.join('、')}。`
                  : `已保存连接并刷新模型列表（共 ${nextModels.all.length} 个可用模型）。`,
            );
            return;
          }
          onClose();
          return;
        } catch (modelErr) {
          if (seq !== actionSeqRef.current) return;
          const msg = modelErr instanceof Error ? modelErr.message : String(modelErr);
          const currentCatalog = catalogRef.current;
          const preserveCatalog =
            !endpointOrKeyChanged &&
            !originChanged &&
            !updated.apiKeyCleared &&
            updated.baseUrl === prevBaselineBaseUrl &&
            currentCatalog.all.length > 0;
          const nextCatalog = preserveCatalog ? currentCatalog : EMPTY_MODELS;
          if (!preserveCatalog) {
            setCatalog(EMPTY_MODELS);
          }
          onSaved(updated, nextCatalog, 'error', msg);
          setErr(
            preserveCatalog
              ? `配置已保存，但拉取 MaaS 模型列表失败（已保留当前模型列表）：${msg}`
              : `配置已保存，但拉取 MaaS 模型列表失败：${msg}`,
          );
          return;
        }
      }

      setCatalog(EMPTY_MODELS);
      onSaved(updated, EMPTY_MODELS, 'unconfigured', '');
      if (willClearKeyOnOriginChange || updated.apiKeyCleared) {
        setNotice('已切换或清空 MaaS 网关并出于安全考虑自动清除旧 API Key，请填写新网关的 API Key 后再次保存。');
        return;
      }
      if (options.keepOpen) {
        setErr('请先填写 MaaS Base URL 与 API Key，再刷新模型列表。');
        return;
      }
      onClose();
    } catch (e) {
      if (seq !== actionSeqRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === actionSeqRef.current) setSaving(false);
    }
  };

  const handleRefreshModels = async () => {
    if (busy) return;
    if (gatewayDirty) {
      await handleSave({ keepOpen: true });
      return;
    }
    const seq = ++actionSeqRef.current;
    setRefreshing(true);
    setErr('');
    setNotice('');
    const prevBaselineBaseUrl = baselineBaseUrlRef.current;
    let effectiveCfg: WorkbenchPublicConfig | null = configLoadFailed ? null : config;
    try {
      if (configLoadFailed) {
        try {
          const freshCfg = await api.getConfig();
          if (seq !== actionSeqRef.current) return;
          effectiveCfg = freshCfg;
          baselineBaseUrlRef.current = freshCfg.baseUrl;
          baselineDefaultsRef.current = { ...freshCfg.defaults };
          if (!baseUrlDirtyRef.current) {
            setBaseUrl(freshCfg.baseUrl);
          } else {
            baseUrlDirtyRef.current = baseUrl.trim() !== freshCfg.baseUrl.trim();
          }
          for (const key of Array.from(dirtyDefaultsRef.current)) {
            if (defaults[key] === freshCfg.defaults[key]) {
              dirtyDefaultsRef.current.delete(key);
            }
          }
          setDirtyDefaultsCount(dirtyDefaultsRef.current.size);
          setDefaults((prev) => ({
            llm: dirtyDefaultsRef.current.has('llm') ? prev.llm : freshCfg.defaults.llm,
            image: dirtyDefaultsRef.current.has('image') ? prev.image : freshCfg.defaults.image,
            video: dirtyDefaultsRef.current.has('video') ? prev.video : freshCfg.defaults.video,
            videoResolution: dirtyDefaultsRef.current.has('videoResolution')
              ? prev.videoResolution
              : freshCfg.defaults.videoResolution,
            tts: dirtyDefaultsRef.current.has('tts') ? prev.tts : freshCfg.defaults.tts,
          }));
          if (!dirtyBudgetRef.current.has('maxJobUnits')) {
            setMaxJobUnits(
              freshCfg.budget?.maxBillableUnitsPerJob !== undefined ? String(freshCfg.budget.maxBillableUnitsPerJob) : '',
            );
          }
          if (!dirtyBudgetRef.current.has('maxDailyUnits')) {
            setMaxDailyUnits(
              freshCfg.budget?.maxDailyBillableUnits !== undefined ? String(freshCfg.budget.maxDailyBillableUnits) : '',
            );
          }
          if (!dirtyBudgetRef.current.has('dailyAmounts')) {
            baselineBudgetCurrencyKeysRef.current = Object.keys(freshCfg.budget?.maxDailyAmountByCurrency ?? {});
            setDailyAmountsText(formatDailyAmountLimits(freshCfg.budget?.maxDailyAmountByCurrency));
          }
        } catch {
          if (seq !== actionSeqRef.current) return;
          effectiveCfg = null;
        }
      }
      const next = await api.listMaasModels();
      if (seq !== actionSeqRef.current) return;
      if (next.unconfigured) {
        setCatalog(EMPTY_MODELS);
        onSaved(effectiveCfg, EMPTY_MODELS, 'unconfigured', '');
        setErr('请先填写并点击「保存配置」保存 MaaS Base URL 与 API Key，再刷新模型列表。');
        return;
      }
      setCatalog(next);
      onSaved(effectiveCfg, next, 'connected', '');
      const allowRefreshAutoSelect = Boolean(
        effectiveCfg && (!effectiveCfg.baseUrl || !effectiveCfg.hasApiKey),
      );
      if (allowRefreshAutoSelect) {
        const autoPatch: Partial<JobModels> = {};
        const labels: string[] = [];
        const groups: Array<{ key: keyof Omit<JobModels, 'videoResolution'>; label: string }> = [
          { key: 'llm', label: 'LLM' },
          { key: 'image', label: '生图' },
          { key: 'video', label: '视频' },
          { key: 'tts', label: 'TTS' },
        ];
        const currentRes = dirtyDefaultsRef.current.has('videoResolution')
          ? defaults.videoResolution
          : (effectiveCfg?.defaults.videoResolution ?? defaults.videoResolution);
        for (const { key, label } of groups) {
          const currentVal = dirtyDefaultsRef.current.has(key)
            ? defaults[key]
            : (effectiveCfg?.defaults[key] ?? defaults[key]);
          if (currentVal.trim() || dirtyDefaultsRef.current.has(key) || explicitlyClearedRef.current.has(key)) {
            continue;
          }
          const preferred = defaultGroupModel(next, key);
          if (!preferred) continue;
          autoPatch[key] = preferred;
          dirtyDefaultsRef.current.add(key);
          labels.push(`${label} ${preferred}`);
          if (key === 'video') {
            const nextRes = dirtyDefaultsRef.current.has('videoResolution')
              ? currentRes
              : pickSupportedVideoResolution(next.meta?.[preferred], currentRes);
            if (nextRes !== currentRes) {
              autoPatch.videoResolution = nextRes;
              dirtyDefaultsRef.current.add('videoResolution');
            }
          }
        }
        if (Object.keys(autoPatch).length > 0) {
          setDirtyDefaultsCount(dirtyDefaultsRef.current.size);
          setDefaults((prev) => ({ ...prev, ...autoPatch }));
          setNotice(`已自动推荐默认模型（${labels.join('、')}），点击「保存配置」后持久化生效。`);
        }
      }
    } catch (e) {
      if (seq !== actionSeqRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      const currentCatalog = catalogRef.current;
      const endpointChangedExternally = Boolean(
        effectiveCfg && prevBaselineBaseUrl && effectiveCfg.baseUrl !== prevBaselineBaseUrl,
      );
      const preserveCatalog =
        currentCatalog.all.length > 0 &&
        !endpointChangedExternally &&
        (!effectiveCfg || (Boolean(effectiveCfg.baseUrl) && effectiveCfg.hasApiKey));
      const nextCatalog = preserveCatalog ? currentCatalog : EMPTY_MODELS;
      if (!preserveCatalog) {
        setCatalog(EMPTY_MODELS);
      }
      onSaved(configLoadFailed ? effectiveCfg : null, nextCatalog, 'error', msg);
      setErr(preserveCatalog ? `刷新模型列表失败（已保留当前模型列表）：${msg}` : msg);
    } finally {
      if (seq === actionSeqRef.current) setRefreshing(false);
    }
  };

  const updateDefaultField = (key: keyof Omit<JobModels, 'videoResolution'>, value: string) => {
    if (!value.trim()) {
      explicitlyClearedRef.current.add(key);
    } else {
      explicitlyClearedRef.current.delete(key);
    }
    if (value === baselineDefaultsRef.current[key]) {
      dirtyDefaultsRef.current.delete(key);
    } else {
      dirtyDefaultsRef.current.add(key);
    }
    setDirtyDefaultsCount(dirtyDefaultsRef.current.size);
    setDefaults((prev) => ({ ...prev, [key]: value }));
  };

  const renderSelect = (label: string, key: keyof Omit<JobModels, 'videoResolution'>, primary: string[]) => {
    const inputId = `settings-model-${key}`;
    return (
      <div className="wb-field">
        <label className="wb-label" htmlFor={inputId}>
          {label}
        </label>
        <ModelPicker
          id={inputId}
          value={defaults[key]}
          primaryOptions={primary}
          allOptions={catalog.all}
          meta={catalog.meta}
          capabilityKind={key}
          disabled={busy}
          onChange={(nextValue) => updateDefaultField(key, nextValue)}
        />
      </div>
    );
  };

  const preferredVideo = defaultVideoModel(catalog);
  const toolHints: string[] = [];
  if (!config.tools.cliBuilt) toolHints.push('Popost CLI 未构建：请在仓库根目录执行 npm run build:skill');
  if (!config.tools.ffmpeg) toolHints.push('缺少 FFmpeg：请先安装 FFmpeg 并确保在 PATH 中可用（如 brew install ffmpeg）');
  if (config.tools.chrome === false) {
    toolHints.push('缺少 Chrome / Chromium：渲染与 Studio 需要 Chrome/Chromium（请安装 Chrome 或设置 POPOST_CHROME）');
  }
  if (!config.tools.genAdapter || !config.tools.ttsAdapter) {
    toolHints.push('适配器脚本缺失：请检查 skills/popost/tools/video/ 下的 gen/tts 适配器');
  }
  if (!config.tools.asr || !config.tools.ocr) {
    toolHints.push('本地 ASR/OCR 为可选项：配置 faster-whisper 与 RapidOCR 后可获得更完整的字幕与口播质检');
  }
  if (!config.tools.audioSep) {
    toolHints.push('本地音频分离（Demucs）未配置：出海换声将自动降级为 FFmpeg 侧链闪避（可设置 POPOST_AUDIO_PYTHON 或 POPOST_AUDIO_SEP_CMD）');
  }
  if (!config.tools.lama) {
    toolHints.push('本地 LaMa 权重未配置：擦字幕将自动降级为 OpenCV INPAINT_TELEA（需要 ~/.cache/popost/lama_fp32.onnx）');
  }

  return (
    <div
      className="wb-drawer-backdrop"
      onPointerDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget && e.button === 0;
      }}
      onMouseDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget && e.button === 0;
      }}
      onPointerUp={(e) => {
        if (e.target !== e.currentTarget) backdropDownRef.current = false;
      }}
      onMouseUp={(e) => {
        if (e.target !== e.currentTarget) backdropDownRef.current = false;
      }}
      onPointerCancel={() => {
        backdropDownRef.current = false;
      }}
      onClick={(e) => {
        const shouldClose = backdropDownRef.current && e.target === e.currentTarget;
        backdropDownRef.current = false;
        if (shouldClose) requestClose();
      }}
    >
      <div
        ref={drawerRef}
        tabIndex={-1}
        className="wb-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="MaaS 平台与默认模型设置"
        onKeyDown={handleDrawerKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <form
          className="wb-drawer-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          <div className="wb-drawer-head">
            <span>MaaS 平台与默认模型设置</span>
            <button type="button" className="wb-btn wb-btn-sm" disabled={closeLocked} onClick={requestClose}>
              关闭
            </button>
          </div>

          <div className="wb-drawer-body">
            {configLoadFailed && (
              <div className="wb-alert-warn">
                初始化读取本机配置失败，当前使用默认空配置显示；你仍可重新填写并保存以恢复连接。
              </div>
            )}
            {err && (
              <div className="wb-alert-err" role="alert">
                {err}
              </div>
            )}
            {notice && (
              <div className="wb-alert-warn" role="status">
                {notice}
              </div>
            )}

            <div className="wb-field">
              <label className="wb-label" htmlFor="settings-base-url">
                MaaS Base URL
              </label>
              <input
                id="settings-base-url"
                name="baseUrl"
                className="wb-input"
                value={baseUrl}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value;
                  baseUrlDirtyRef.current = next.trim() !== baselineBaseUrlRef.current.trim();
                  setBaseUrl(next);
                  if (err) setErr('');
                }}
                placeholder="https://your-maas.example"
              />
            </div>

            {willClearKeyOnOriginChange && (
              <div className="wb-alert-warn">
                检测到切换或清空了网关源站（{savedOrigin} → {nextOrigin ?? '空'}）且未填写新 API Key：保存时服务端将出于安全原因自动清除旧 API Key，避免将旧密钥发送到新主机。
              </div>
            )}

            <div className="wb-field">
              <div className="wb-row" style={{ justifyContent: 'space-between' }}>
                <label className="wb-label" htmlFor="settings-api-key">
                  MaaS API Key（{config.hasApiKey ? `已配置 ${config.maskedApiKey}，留空则保持不变` : '未配置'}）
                </label>
                {config.hasApiKey && !confirmClearKey && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-danger wb-btn-sm"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    disabled={busy}
                    onClick={() => setConfirmClearKey(true)}
                  >
                    清除已存 API Key
                  </button>
                )}
              </div>
              {config.hasApiKey && confirmClearKey && (
                <div className="wb-confirm-box" role="alert">
                  <span className="wb-confirm-text">确定清除本机已保存的 MaaS API Key？清除后需重新填写才能调用模型。</span>
                  <div className="wb-row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className="wb-btn wb-btn-sm"
                      disabled={busy}
                      onClick={() => setConfirmClearKey(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="wb-btn wb-btn-danger wb-btn-sm"
                      disabled={busy}
                      onClick={() => void handleClearKey()}
                    >
                      {clearingKey ? '清除中...' : '确认清除'}
                    </button>
                  </div>
                </div>
              )}
              <div className="wb-password-row">
                <input
                  id="settings-api-key"
                  name="apiKey"
                  className="wb-input"
                  type={showApiKey ? 'text' : 'password'}
                  autoComplete="off"
                  value={apiKey}
                  disabled={busy}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (err) setErr('');
                  }}
                  placeholder="仅存本机受限配置，永不回传浏览器"
                />
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  aria-pressed={showApiKey}
                  aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                  disabled={busy}
                  onClick={() => setShowApiKey((prev) => !prev)}
                >
                  {showApiKey ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            <div className="wb-row" style={{ justifyContent: 'space-between' }}>
              <span className="wb-muted">已发现 {catalog.all.length} 个可用模型（已按用途分组）</span>
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => void handleRefreshModels()}
                disabled={busy}
              >
                {refreshing || saving ? '拉取中...' : gatewayDirty ? '保存并刷新模型列表' : '刷新模型列表'}
              </button>
            </div>

            {renderSelect('剧本改编 LLM / VLM 模型', 'llm', catalog.llm)}
            {renderSelect('定妆照生图模型', 'image', catalog.image)}
            {renderSelect('视频生成模型', 'video', catalog.video)}
            {preferredVideo && <span className="wb-muted">
              未配置上方默认模型时，将自动采用平台声明的默认视频模型（{preferredVideo}）。可在步骤①单独更换。
            </span>}

            <div className="wb-field">
              <label className="wb-label" htmlFor="settings-video-resolution">
                默认视频分辨率
              </label>
              <select
                id="settings-video-resolution"
                name="videoResolution"
                className="wb-select"
                value={defaults.videoResolution}
                disabled={busy}
                onChange={(e) => {
                  const value = e.target.value as JobModels['videoResolution'];
                  if (value === baselineDefaultsRef.current.videoResolution) {
                    dirtyDefaultsRef.current.delete('videoResolution');
                  } else {
                    dirtyDefaultsRef.current.add('videoResolution');
                  }
                  setDirtyDefaultsCount(dirtyDefaultsRef.current.size);
                  setDefaults((prev) => ({ ...prev, videoResolution: value }));
                }}
              >
                <option value="480P">480P（低成本快速验证推荐）</option>
                <option value="720P">720P（标准高清）</option>
                <option value="1080P">1080P（超清）</option>
              </select>
              {(() => {
                const effectiveVideoId = defaults.video.trim() || preferredVideo || '';
                const meta = catalog.meta?.[effectiveVideoId];
                const tiers = meta?.supportedResolutions?.length ? meta.supportedResolutions : meta?.resolutions;
                if (!tiers || tiers.length === 0) return null;
                const matched = tiers.some((t) => t.toUpperCase() === defaults.videoResolution.toUpperCase());
                if (matched) return null;
                const suggested = pickSupportedVideoResolution(meta, defaults.videoResolution);
                return (
                  <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <span className="wb-muted" style={{ fontSize: 11, color: 'var(--warn)' }}>
                      当前视频模型仅声明支持：{tiers.join(' / ')}，所选 {defaults.videoResolution} 可能不被接受。
                    </span>
                    {suggested !== defaults.videoResolution && (
                      <button
                        type="button"
                        className="wb-btn wb-btn-sm"
                        disabled={busy}
                        onClick={() => {
                          if (suggested === baselineDefaultsRef.current.videoResolution) {
                            dirtyDefaultsRef.current.delete('videoResolution');
                          } else {
                            dirtyDefaultsRef.current.add('videoResolution');
                          }
                          setDirtyDefaultsCount(dirtyDefaultsRef.current.size);
                          setDefaults((prev) => ({ ...prev, videoResolution: suggested }));
                        }}
                      >
                        切换为 {suggested}
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>

            {renderSelect('声音克隆 / TTS 模型', 'tts', catalog.tts)}

            <div className="wb-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {(() => {
                const activeBudgetSummary = budgetSummary ?? config.budgetSummary;
                const activeOrphanCount = activeBudgetSummary?.orphanedCount ?? orphanedItems.length;
                const orphanBusy = busy || resolvingOrphanKey !== null;
                return (
                  <>
                    <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <div className="wb-label" style={{ fontWeight: 600 }}>本地预算保险丝（双轨上限）</div>
                      <div className="wb-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        {loadingOrphaned && (
                          <span className="wb-muted" style={{ fontSize: 11 }}>刷新中…</span>
                        )}
                        {activeOrphanCount > 0 && (
                          <span className="wb-badge wb-badge-warn">
                            待核对中断预留 {activeOrphanCount} 条
                          </span>
                        )}
                      </div>
                    </div>
                    {activeBudgetSummary && (
                      <div className="wb-muted" style={{ fontSize: 11 }}>
                        今日（{activeBudgetSummary.dayUtc} UTC）已占用计费单元：{activeBudgetSummary.dailyBillableUnitsUsed}
                        {activeBudgetSummary.dailyBillableUnitsLimit !== null
                          ? ` / ${activeBudgetSummary.dailyBillableUnitsLimit}`
                          : '（不限）'}
                        {activeBudgetSummary.dailyByCurrency.length > 0 &&
                          ` · 金额：${activeBudgetSummary.dailyByCurrency
                            .map((c) => {
                              const orphanNote =
                                c.orphanedUnknown > 0 ? `（含待核对 ${c.orphanedUnknown.toFixed(2)}）` : '';
                              return `${c.currency} ${c.used.toFixed(2)}${c.limit !== null ? `/${c.limit}` : ''}${orphanNote}`;
                            })
                            .join('，')}`}
                      </div>
                    )}
                    {orphanErr && (
                      <div className="wb-alert-err" role="alert" style={{ fontSize: 11 }}>
                        {orphanErr}
                      </div>
                    )}
                    {(activeOrphanCount > 0 || orphanedItems.length > 0) && (
                      <div className="wb-alert-warn" role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
                        <div className="wb-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                          <span>全局待核对预留（含已删除任务），请核对平台账单后处理：</span>
                          <div className="wb-row" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="wb-btn wb-btn-sm"
                              disabled={orphanBusy}
                              onClick={() => void handleResolveGlobalOrphan('released')}
                            >
                              {resolvingOrphanKey === 'all:released' ? '处理中…' : '释放全部'}
                            </button>
                            <button
                              type="button"
                              className="wb-btn wb-btn-sm"
                              disabled={orphanBusy}
                              onClick={() => void handleResolveGlobalOrphan('committed')}
                            >
                              {resolvingOrphanKey === 'all:committed' ? '处理中…' : '全部记已消耗'}
                            </button>
                          </div>
                        </div>
                        {orphanedItems.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            {orphanedItems.map((item) => (
                              <div
                                key={item.id}
                                className="wb-row"
                                style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}
                              >
                                <span style={{ fontFamily: 'var(--font-mono)' }}>
                                  {item.unitId} · {item.jobId}
                                  {!item.jobExists ? '（任务已删除）' : ''}
                                  {' · '}
                                  {item.amount !== null && item.currency
                                    ? `${item.currency} ${item.amount.toFixed(2)}`
                                    : `${item.billableUnits} 单元`}
                                </span>
                                <div className="wb-row" style={{ gap: 4 }}>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-sm"
                                    disabled={orphanBusy}
                                    onClick={() => void handleResolveGlobalOrphan('released', item.id)}
                                  >
                                    {resolvingOrphanKey === `${item.id}:released` ? '处理中…' : '释放'}
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-sm"
                                    disabled={orphanBusy}
                                    onClick={() => void handleResolveGlobalOrphan('committed', item.id)}
                                  >
                                    {resolvingOrphanKey === `${item.id}:committed` ? '处理中…' : '记已消耗'}
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
              <div className="wb-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <div className="wb-field" style={{ flex: 1, minWidth: 130 }}>
                  <label className="wb-label" htmlFor="settings-budget-job-units">
                    单任务计费单元上限
                  </label>
                  <input
                    id="settings-budget-job-units"
                    type="text"
                    inputMode="numeric"
                    className="wb-input"
                    value={maxJobUnits}
                    disabled={busy}
                    placeholder="留空不限"
                    onChange={(e) => {
                      setMaxJobUnits(e.target.value);
                      dirtyBudgetRef.current.add('maxJobUnits');
                      setDirtyBudgetCount(dirtyBudgetRef.current.size);
                    }}
                  />
                </div>
                <div className="wb-field" style={{ flex: 1, minWidth: 130 }}>
                  <label className="wb-label" htmlFor="settings-budget-daily-units">
                    每日计费单元上限
                  </label>
                  <input
                    id="settings-budget-daily-units"
                    type="text"
                    inputMode="numeric"
                    className="wb-input"
                    value={maxDailyUnits}
                    disabled={busy}
                    placeholder="留空不限"
                    onChange={(e) => {
                      setMaxDailyUnits(e.target.value);
                      dirtyBudgetRef.current.add('maxDailyUnits');
                      setDirtyBudgetCount(dirtyBudgetRef.current.size);
                    }}
                  />
                </div>
              </div>
              <div className="wb-field">
                <label className="wb-label" htmlFor="settings-budget-daily-amounts">
                  每日分币种金额上限（如 USD:10, CNY:50）
                </label>
                <input
                  id="settings-budget-daily-amounts"
                  type="text"
                  className="wb-input"
                  value={dailyAmountsText}
                  disabled={busy}
                  placeholder="留空不限，例：USD:10, CNY:50"
                  onChange={(e) => {
                    setDailyAmountsText(e.target.value);
                    dirtyBudgetRef.current.add('dailyAmounts');
                    setDirtyBudgetCount(dirtyBudgetRef.current.size);
                  }}
                />
              </div>
              <span className="wb-muted" style={{ fontSize: 11 }}>
                兼容有报价网关（按币种金额分桶拦截）与无报价旧网关（按计费单元次数拦截）；服务重启中断的预留会标记为待核对，不会静默释放。
              </span>
            </div>

            <div className="wb-card" style={{ padding: 12 }}>
              <div className="wb-label" style={{ fontWeight: 600 }}>本机基础工具健康度</div>
              <div className="wb-row">
                <span className={`wb-badge ${config.tools.cliBuilt ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                  Popost CLI {config.tools.cliBuilt ? '就绪' : '未构建'}
                </span>
                <span className={`wb-badge ${config.tools.ffmpeg ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                  FFmpeg {config.tools.ffmpeg ? '就绪' : '缺失'}
                </span>
                <span className={`wb-badge ${config.tools.chrome === true ? 'wb-badge-ok' : config.tools.chrome === false ? 'wb-badge-err' : 'wb-badge-warn'}`}>
                  Chrome {config.tools.chrome === true ? '就绪' : config.tools.chrome === false ? '缺失' : '未检测'}
                </span>
                <span className={`wb-badge ${config.tools.genAdapter ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                  生图/视频适配器 {config.tools.genAdapter ? '就绪' : '缺失'}
                </span>
                <span className={`wb-badge ${config.tools.ttsAdapter ? 'wb-badge-ok' : 'wb-badge-err'}`}>
                  TTS 适配器 {config.tools.ttsAdapter ? '就绪' : '缺失'}
                </span>
                <span className={`wb-badge ${config.tools.asr ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
                  本地 ASR {config.tools.asr ? '就绪' : '未配置'}
                </span>
                <span className={`wb-badge ${config.tools.ocr ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
                  本地 OCR {config.tools.ocr ? '就绪' : '未配置'}
                </span>
                <span className={`wb-badge ${config.tools.vision ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
                  本地视觉分析 {config.tools.vision ? '就绪' : '未配置'}
                </span>
                <span className={`wb-badge ${config.tools.audioSep ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
                  本地音频分离 {config.tools.audioSep ? '就绪' : '未配置'}
                </span>
                <span className={`wb-badge ${config.tools.lama ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
                  本地 LaMa {config.tools.lama ? '就绪' : '未配置'}
                </span>
              </div>
              <details
                className="wb-label"
                onToggle={(e) => {
                  if (e.currentTarget.open && typeof e.currentTarget.scrollIntoView === 'function') {
                    e.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                  }
                }}
              >
                <summary>逐镜视觉质检配置</summary>
                <p>设置 POPOST_VISION_PYTHON 为安装了 PyTorch、Transformers、OpenCV、NumPy 和 Pillow 的 Python 路径。POPOST_VISION_MODEL 指向本机 CLIP ViT-B/32 模型目录（含 model.safetensors 和处理器）。也可使用已缓存的 sentence-transformers/clip-ViT-B-32。</p>
                <p>保存环境变量后重启工作台并重新质检。不会自动下载权重或上传视频，缺少视觉证据时无法验收。</p>
              </details>
              {toolHints.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {toolHints.map((hint) => (
                    <span key={hint} className="wb-muted" style={{ fontSize: 11 }}>
                      · {hint}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="wb-drawer-foot">
            {confirmDiscardClose ? (
              <div className="wb-row" role="alert" style={{ width: '100%', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span className="wb-confirm-text">有未保存修改，确定放弃并关闭？</span>
                <div className="wb-row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="wb-btn wb-btn-danger wb-btn-sm"
                    disabled={closeLocked}
                    onClick={() => {
                      if (!closeLocked) onClose();
                    }}
                  >
                    放弃并关闭
                  </button>
                  <button
                    ref={keepEditingBtnRef}
                    type="button"
                    className="wb-btn wb-btn-primary wb-btn-sm"
                    disabled={closeLocked}
                    onClick={() => setConfirmDiscardClose(false)}
                  >
                    继续编辑
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="wb-muted" style={{ fontSize: 11 }}>
                  {isDirty ? '有未保存修改' : '未修改（点击可重新校验连接）'}
                </span>
                <button
                  type="submit"
                  className={`wb-btn${isDirty ? ' wb-btn-primary' : ''}`}
                  disabled={busy}
                  onClick={(e) => {
                    e.preventDefault();
                    void handleSave();
                  }}
                >
                  {saving ? '保存并校验中...' : '保存配置'}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
