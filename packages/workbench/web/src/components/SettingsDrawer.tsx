import { useEffect, useRef, useState } from 'react';
import type { GroupedModels, JobModels, WorkbenchPublicConfig } from '../../../shared/types.ts';
import {
  api,
  buildModelOptions,
  EMPTY_MODELS,
  extractOrigin,
  type MaaSConnectionState,
} from '../api.ts';

interface Props {
  config: WorkbenchPublicConfig;
  models: GroupedModels;
  configLoadFailed?: boolean;
  onClose: () => void;
  onSaved: (
    next: WorkbenchPublicConfig | null,
    nextModels: GroupedModels,
    connectionState: MaaSConnectionState,
    maasError?: string,
  ) => void;
}

export function SettingsDrawer({ config, models, configLoadFailed, onClose, onSaved }: Props) {
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [defaults, setDefaults] = useState<JobModels>(config.defaults);
  const [catalog, setCatalog] = useState<GroupedModels>(models);
  const [saving, setSaving] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');

  const actionSeqRef = useRef(0);
  const baseUrlDirtyRef = useRef(false);
  const dirtyDefaultsRef = useRef<Set<keyof JobModels>>(new Set());

  const busy = saving || clearingKey || refreshing;
  const closeLocked = saving || clearingKey;

  useEffect(() => {
    return () => {
      actionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !closeLocked) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeLocked, onClose]);

  useEffect(() => {
    setCatalog(models);
  }, [models]);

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

  const handleSave = async () => {
    if (busy) return;
    const seq = ++actionSeqRef.current;
    setSaving(true);
    setErr('');
    setNotice('');
    try {
      const trimmedUrl = baseUrl.trim();
      const trimmedKey = apiKey.trim();
      const updated = await api.updateConfig({
        baseUrl: trimmedUrl,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        defaults,
      });
      if (seq !== actionSeqRef.current) return;
      baseUrlDirtyRef.current = false;
      dirtyDefaultsRef.current.clear();

      if (updated.baseUrl && updated.hasApiKey) {
        try {
          const nextModels = await api.listMaasModels();
          if (seq !== actionSeqRef.current) return;
          if (nextModels.unconfigured) {
            setCatalog(EMPTY_MODELS);
            onSaved(updated, EMPTY_MODELS, 'unconfigured', '');
            setErr('服务端提示 MaaS 尚未完成配置，请核对 Base URL 与 API Key。');
            return;
          }
          setCatalog(nextModels);
          setApiKey('');
          onSaved(updated, nextModels, 'connected', '');
          onClose();
          return;
        } catch (modelErr) {
          if (seq !== actionSeqRef.current) return;
          const msg = modelErr instanceof Error ? modelErr.message : String(modelErr);
          setCatalog(EMPTY_MODELS);
          onSaved(updated, EMPTY_MODELS, 'error', msg);
          setErr(`配置已保存，但拉取 MaaS 模型列表失败：${msg}`);
          return;
        }
      }

      setCatalog(EMPTY_MODELS);
      setApiKey('');
      onSaved(updated, EMPTY_MODELS, 'unconfigured', '');
      if (willClearKeyOnOriginChange || updated.apiKeyCleared) {
        setNotice('已切换或清空 MaaS 网关并出于安全考虑自动清除旧 API Key，请填写新网关的 API Key 后再次保存。');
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
    const seq = ++actionSeqRef.current;
    setRefreshing(true);
    setErr('');
    setNotice('');
    let effectiveCfg: WorkbenchPublicConfig | null = configLoadFailed ? null : config;
    try {
      if (configLoadFailed) {
        try {
          const freshCfg = await api.getConfig();
          if (seq !== actionSeqRef.current) return;
          effectiveCfg = freshCfg;
          if (!baseUrlDirtyRef.current) {
            setBaseUrl(freshCfg.baseUrl);
          }
          setDefaults((prev) => ({
            llm: dirtyDefaultsRef.current.has('llm') ? prev.llm : freshCfg.defaults.llm,
            image: dirtyDefaultsRef.current.has('image') ? prev.image : freshCfg.defaults.image,
            video: dirtyDefaultsRef.current.has('video') ? prev.video : freshCfg.defaults.video,
            videoResolution: dirtyDefaultsRef.current.has('videoResolution')
              ? prev.videoResolution
              : freshCfg.defaults.videoResolution,
            tts: dirtyDefaultsRef.current.has('tts') ? prev.tts : freshCfg.defaults.tts,
          }));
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
    } catch (e) {
      if (seq !== actionSeqRef.current) return;
      const msg = e instanceof Error ? e.message : String(e);
      setCatalog(EMPTY_MODELS);
      onSaved(configLoadFailed ? effectiveCfg : null, EMPTY_MODELS, 'error', msg);
      setErr(msg);
    } finally {
      if (seq === actionSeqRef.current) setRefreshing(false);
    }
  };

  const renderSelect = (label: string, key: keyof Omit<JobModels, 'videoResolution'>, primary: string[]) => {
    const options = buildModelOptions(primary, catalog.all);
    const inputId = `settings-model-${key}`;
    return (
      <div className="wb-field">
        <label className="wb-label" htmlFor={inputId}>
          {label}
        </label>
        <input
          id={inputId}
          className="wb-input"
          list={`list-${key}`}
          value={defaults[key]}
          onChange={(e) => {
            dirtyDefaultsRef.current.add(key);
            const value = e.target.value;
            setDefaults((prev) => ({ ...prev, [key]: value }));
          }}
          placeholder="从列表选择或手动输入模型 ID"
        />
        <datalist id={`list-${key}`}>
          {options.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </div>
    );
  };

  return (
    <div
      className="wb-drawer-backdrop"
      onClick={() => {
        if (!closeLocked) onClose();
      }}
    >
      <div
        className="wb-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="MaaS 平台与默认模型设置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wb-card-title">
          <span>MaaS 平台与默认模型设置</span>
          <button type="button" className="wb-btn wb-btn-sm" disabled={closeLocked} onClick={onClose}>
            关闭
          </button>
        </div>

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
        {notice && <div className="wb-alert-warn" role="status">{notice}</div>}

        <div className="wb-field">
          <label className="wb-label" htmlFor="settings-base-url">
            MaaS Base URL
          </label>
          <input
            id="settings-base-url"
            className="wb-input"
            value={baseUrl}
            onChange={(e) => {
              baseUrlDirtyRef.current = true;
              setBaseUrl(e.target.value);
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
            {config.hasApiKey && (
              <button
                type="button"
                className="wb-btn wb-btn-danger wb-btn-sm"
                style={{ padding: '2px 8px', fontSize: 11 }}
                disabled={busy}
                onClick={() => void handleClearKey()}
              >
                {clearingKey ? '清除中...' : '清除已存 API Key'}
              </button>
            )}
          </div>
          <input
            id="settings-api-key"
            className="wb-input"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="仅存本机受限配置，永不回传浏览器"
          />
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <span className="wb-muted">已拉取模型：{catalog.all.length} 个（分类优先，全量兜底）</span>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={() => void handleRefreshModels()}
            disabled={busy}
          >
            {refreshing ? '拉取中...' : '刷新 /v1/models'}
          </button>
        </div>

        {renderSelect('剧本改编 LLM / VLM 模型', 'llm', catalog.llm)}
        {renderSelect('定妆照生图模型', 'image', catalog.image)}
        {renderSelect('视频生成模型', 'video', catalog.video)}

        <div className="wb-field">
          <label className="wb-label" htmlFor="settings-video-resolution">
            默认视频分辨率
          </label>
          <select
            id="settings-video-resolution"
            className="wb-select"
            value={defaults.videoResolution}
            onChange={(e) => {
              dirtyDefaultsRef.current.add('videoResolution');
              const value = e.target.value as JobModels['videoResolution'];
              setDefaults((prev) => ({ ...prev, videoResolution: value }));
            }}
          >
            <option value="480P">480P（低成本快速验证推荐）</option>
            <option value="720P">720P（标准高清）</option>
            <option value="1080P">1080P（超清）</option>
          </select>
        </div>

        {renderSelect('声音克隆 / TTS 模型', 'tts', catalog.tts)}

        <div className="wb-card" style={{ padding: 12 }}>
          <div className="wb-label" style={{ fontWeight: 600 }}>本机基础工具健康度</div>
          <div className="wb-row">
            <span className={`wb-badge ${config.tools.cliBuilt ? 'wb-badge-ok' : 'wb-badge-err'}`}>
              Popost CLI {config.tools.cliBuilt ? '就绪' : '未构建'}
            </span>
            <span className={`wb-badge ${config.tools.ffmpeg ? 'wb-badge-ok' : 'wb-badge-err'}`}>
              FFmpeg {config.tools.ffmpeg ? '就绪' : '缺失'}
            </span>
            <span className={`wb-badge ${config.tools.asr ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
              本地 ASR {config.tools.asr ? '就绪' : '未配置'}
            </span>
            <span className={`wb-badge ${config.tools.ocr ? 'wb-badge-ok' : 'wb-badge-warn'}`}>
              本地 OCR {config.tools.ocr ? '就绪' : '未配置'}
            </span>
          </div>
        </div>

        <button
          type="button"
          className="wb-btn wb-btn-primary"
          onClick={() => void handleSave()}
          disabled={busy}
        >
          {saving ? '保存并校验中...' : '保存配置'}
        </button>
      </div>
    </div>
  );
}
