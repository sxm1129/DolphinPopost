import { useEffect, useState } from 'react';
import type { GroupedModels, JobModels, WorkbenchPublicConfig } from '../../../shared/types.ts';
import { api } from '../api.ts';

interface Props {
  config: WorkbenchPublicConfig;
  models: GroupedModels;
  onClose: () => void;
  onSaved: (next: WorkbenchPublicConfig, nextModels: GroupedModels) => void;
}

export function SettingsDrawer({ config, models, onClose, onSaved }: Props) {
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [defaults, setDefaults] = useState<JobModels>(config.defaults);
  const [catalog, setCatalog] = useState<GroupedModels>(models);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    setCatalog(models);
  }, [models]);

  const handleSave = async () => {
    setSaving(true);
    setErr('');
    try {
      const updated = await api.updateConfig({
        baseUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        defaults,
      });
      let nextModels = catalog;
      if (updated.baseUrl && updated.hasApiKey) {
        try {
          nextModels = await api.listMaasModels();
          setCatalog(nextModels);
        } catch {
          // keep previous catalog
        }
      }
      setApiKey('');
      onSaved(updated, nextModels);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshModels = async () => {
    setRefreshing(true);
    setErr('');
    try {
      const next = await api.listMaasModels();
      if (next.unconfigured) {
        setErr('请先填写并点击「保存配置」保存 MaaS Base URL 与 API Key，再刷新模型列表。');
      }
      setCatalog(next);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const renderSelect = (label: string, key: keyof Omit<JobModels, 'videoResolution'>, options: string[]) => (
    <div className="wb-field">
      <label className="wb-label">{label}</label>
      <input
        className="wb-input"
        list={`list-${key}`}
        value={defaults[key]}
        onChange={(e) => setDefaults({ ...defaults, [key]: e.target.value })}
        placeholder="从列表选择或手动输入模型 ID"
      />
      <datalist id={`list-${key}`}>
        {options.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
    </div>
  );

  return (
    <div className="wb-drawer-backdrop" onClick={onClose}>
      <div className="wb-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="wb-card-title">
          <span>MaaS 平台与默认模型设置</span>
          <button className="wb-btn wb-btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        {err && <div className="wb-alert-err">{err}</div>}

        <div className="wb-field">
          <label className="wb-label">MaaS Base URL</label>
          <input
            className="wb-input"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://your-maas.example"
          />
        </div>

        <div className="wb-field">
          <label className="wb-label">
            MaaS API Key（{config.hasApiKey ? `已配置 ${config.maskedApiKey}，留空则保持不变` : '未配置'}）
          </label>
          <input
            className="wb-input"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="仅存本机受限配置，永不回传浏览器"
          />
        </div>

        <div className="wb-row" style={{ justifyContent: 'space-between' }}>
          <span className="wb-muted">已拉取模型：{catalog.all.length} 个</span>
          <button className="wb-btn wb-btn-sm" onClick={handleRefreshModels} disabled={refreshing}>
            {refreshing ? '拉取中...' : '刷新 /v1/models'}
          </button>
        </div>

        {renderSelect('剧本改编 LLM / VLM 模型', 'llm', catalog.llm)}
        {renderSelect('定妆照生图模型', 'image', catalog.image)}
        {renderSelect('视频生成模型', 'video', catalog.video)}

        <div className="wb-field">
          <label className="wb-label">默认视频分辨率</label>
          <select
            className="wb-select"
            value={defaults.videoResolution}
            onChange={(e) =>
              setDefaults({ ...defaults, videoResolution: e.target.value as JobModels['videoResolution'] })
            }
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

        <button className="wb-btn wb-btn-primary" onClick={handleSave} disabled={saving}>
          {saving ? '保存中...' : '保存配置'}
        </button>
      </div>
    </div>
  );
}
