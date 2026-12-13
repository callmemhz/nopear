import { useEffect, useMemo, useState } from 'react';
import {
  BUILTIN_API_PROVIDER_PRESETS,
  type AccountApiProviderView,
  type ApiProviderModelConfig,
  type ApiProviderProtocol,
} from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { Icon } from './Icons';
import { SelectMenu } from './SelectMenu';
import { reportError } from '../routes/root';

const PROTOCOL_OPTIONS: Array<{ value: ApiProviderProtocol; label: string }> = [
  { value: 'anthropic-messages', label: 'Anthropic Messages (/v1/messages · Claude 反代)' },
  { value: 'openai-responses', label: 'OpenAI Responses (/v1/responses · GPT / Codex 反代)' },
  { value: 'openai-completions', label: 'OpenAI Chat (/v1/chat/completions · 通用反代 / OpenRouter)' },
];

const PROTOCOL_BADGE: Record<ApiProviderProtocol, string> = {
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
  'openai-completions': '/v1/chat/completions',
};

interface ChannelTemplate {
  key: string;
  label: string;
  idPrefix: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  defaultModels: ApiProviderModelConfig[];
}

const CHANNEL_TEMPLATES: readonly ChannelTemplate[] = [
  {
    key: 'relay',
    label: '自定义反代渠道',
    idPrefix: '',
    name: '',
    api: 'openai-completions',
    baseUrl: '',
    defaultModels: [],
  },
  {
    key: 'xmax',
    label: 'X-Max 反代渠道',
    idPrefix: 'xmax-',
    name: 'X-Max · ',
    api: 'anthropic-messages',
    baseUrl: 'https://api-token.xmax.com',
    defaultModels: [],
  },
  ...BUILTIN_API_PROVIDER_PRESETS.map((p) => ({
    key: p.id,
    label: p.id === 'openrouter' ? 'OpenRouter' : `${p.name} 官方`,
    idPrefix: p.id,
    name: p.name,
    api: p.api,
    baseUrl: p.baseUrl,
    defaultModels: [...p.defaultModels],
  })),
];

function slugifyChannelId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·/]+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

function serializeModelsInput(models: readonly ApiProviderModelConfig[]): string {
  return models
    .map((m) => (m.name && m.name !== m.id ? `${m.id} | ${m.name}` : m.id))
    .join('\n');
}

function parseModelsInput(raw: string): ApiProviderModelConfig[] {
  const out: ApiProviderModelConfig[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/[\n,]+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [idPart = '', namePart = ''] = trimmed.split('|').map((s) => s.trim());
    if (!idPart || seen.has(idPart)) continue;
    seen.add(idPart);
    const reasoning = !/non-reason|toolcall:free/i.test(idPart);
    const input: Array<'text' | 'image'> = /deepseek|minimax|r1/i.test(idPart) ? ['text'] : ['text', 'image'];
    out.push({
      id: idPart,
      ...(namePart ? { name: namePart } : {}),
      reasoning,
      input,
    });
  }
  return out;
}

interface EditorState {
  isNew: boolean;
  id: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
  probedModels: string[];
  probing: boolean;
}

export function ApiProvidersSection() {
  const settings = useEngine((s) => s.settings);
  const machines = useEngine((s) => s.machines);
  const machineConn = useEngine((s) => s.machineConn);

  const [localCandidates, setLocalCandidates] = useState<AccountApiProviderView[]>([]);
  const [candidateWorkerId, setCandidateWorkerId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncingOr, setSyncingOr] = useState(false);

  const onlineWorkerId = useMemo(() => {
    const found = Object.values(machines).find(
      (m) => m.online && machineConn[m.workerId] !== 'offline',
    );
    return found?.workerId ?? null;
  }, [machines, machineConn]);

  useEffect(() => {
    if (!onlineWorkerId) return;
    let cancelled = false;
    void engine
      .inspectMachineProviders(onlineWorkerId)
      .then((res) => {
        if (cancelled) return;
        setCandidateWorkerId(res.workerId);
        setLocalCandidates(res.localCandidates);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [onlineWorkerId, settings?.apiProviders]);

  const channels = useMemo(() => settings?.apiProviders ?? [], [settings?.apiProviders]);

  const openNewChannel = (tpl: ChannelTemplate = CHANNEL_TEMPLATES[0]!) => {
    setEditor({
      isNew: true,
      id: tpl.idPrefix,
      name: tpl.name,
      api: tpl.api,
      baseUrl: tpl.baseUrl,
      apiKey: '',
      modelsText: serializeModelsInput(tpl.defaultModels),
      probedModels: [],
      probing: false,
    });
  };

  const openEditChannel = (ch: AccountApiProviderView) => {
    setEditor({
      isNew: false,
      id: ch.id,
      name: ch.name,
      api: ch.api,
      baseUrl: ch.baseUrl,
      apiKey: '',
      modelsText: serializeModelsInput(ch.models),
      probedModels: [],
      probing: false,
    });
  };

  const applyTemplateToNew = (tpl: ChannelTemplate) => {
    if (!editor) return;
    setEditor({
      ...editor,
      id: tpl.idPrefix,
      name: tpl.name,
      api: tpl.api,
      baseUrl: tpl.baseUrl,
      modelsText: tpl.defaultModels.length > 0 ? serializeModelsInput(tpl.defaultModels) : editor.modelsText,
      probedModels: [],
    });
  };

  const probeModels = async () => {
    if (!editor) return;
    setEditor({ ...editor, probing: true });
    try {
      const ids = await engine.probeChannelModels({
        baseUrl: editor.baseUrl.trim(),
        apiKey: editor.apiKey.trim() || undefined,
        providerId: !editor.isNew ? editor.id : undefined,
        workerId: onlineWorkerId ?? undefined,
      });
      setEditor((cur) => {
        if (!cur) return null;
        // If modelsText was empty, auto-fill when <= 5 models; otherwise display clickable chips!
        const nextText = !cur.modelsText.trim() && ids.length <= 5 ? ids.join('\n') : cur.modelsText;
        return { ...cur, probing: false, probedModels: ids, modelsText: nextText };
      });
    } catch (e) {
      setEditor((cur) => (cur ? { ...cur, probing: false } : null));
      reportError(e);
    }
  };

  const toggleProbedModel = (modelId: string) => {
    if (!editor) return;
    const current = parseModelsInput(editor.modelsText);
    const exists = current.some((m) => m.id === modelId);
    const next = exists ? current.filter((m) => m.id !== modelId) : [...current, { id: modelId }];
    setEditor({ ...editor, modelsText: serializeModelsInput(next) });
  };

  const saveEditor = async () => {
    if (!editor) return;
    const cleanId = slugifyChannelId(editor.id || editor.name);
    if (!cleanId) {
      reportError(new Error('请填写渠道标识或名称（如 xmax-claude）'));
      return;
    }
    if (!/^https?:\/\/.+/i.test(editor.baseUrl.trim())) {
      reportError(new Error('请填写有效的渠道 Base URL（如 https://api-token.xmax.com）'));
      return;
    }
    const existing = channels.find((c) => c.id === cleanId);
    const trimmedKey = editor.apiKey.trim();
    if (!trimmedKey && !existing?.hasKey) {
      reportError(new Error('请粘贴该渠道的 API Key'));
      return;
    }
    const models = parseModelsInput(editor.modelsText);
    if (cleanId !== 'openrouter' && models.length === 0) {
      reportError(new Error('请填写或点击「从渠道拉取模型」选择至少一个模型 ID'));
      return;
    }
    setBusyId(cleanId);
    try {
      await engine.saveApiProviders([
        {
          id: cleanId,
          name: editor.name.trim() || cleanId,
          api: editor.api,
          baseUrl: editor.baseUrl.trim().replace(/\/+$/, ''),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          enabled: true,
          models,
        },
      ]);
      setEditor(null);
    } catch (e) {
      reportError(e);
    } finally {
      setBusyId(null);
    }
  };

  const removeChannel = async (id: string, label: string) => {
    if (!confirm(`确定移除渠道「${label}」及其账号级密钥？`)) return;
    setBusyId(id);
    try {
      await engine.saveApiProviders([{ id, remove: true }]);
      if (editor?.id === id) setEditor(null);
    } catch (e) {
      reportError(e);
    } finally {
      setBusyId(null);
    }
  };

  const importLocal = async () => {
    if (!candidateWorkerId || localCandidates.length === 0) return;
    setBusyId('__import__');
    try {
      await engine.importLocalProvidersToAccount(
        candidateWorkerId,
        localCandidates.map((c) => c.id),
      );
      setLocalCandidates([]);
    } catch (e) {
      reportError(e);
    } finally {
      setBusyId(null);
    }
  };

  const syncOpenRouterFree = async () => {
    if (!onlineWorkerId) return;
    setSyncingOr(true);
    try {
      await engine.syncOpenRouterModels(onlineWorkerId);
    } catch (e) {
      reportError(e);
    } finally {
      setSyncingOr(false);
    }
  };

  const renderChannelEditor = (existing?: AccountApiProviderView) => {
    if (!editor) return null;
    const selectedSet = new Set(parseModelsInput(editor.modelsText).map((m) => m.id));
    return (
      <div className="mt-3 space-y-3 rounded-lg border border-line bg-side/50 p-3.5 text-xs">
        {editor.isNew && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="muted mr-1">快捷模板：</span>
            {CHANNEL_TEMPLATES.map((tpl) => (
              <button
                key={tpl.key}
                type="button"
                onClick={() => applyTemplateToNew(tpl)}
                className="rounded-md border border-line bg-panel px-2 py-0.5 text-[11.5px] hover:bg-hover"
              >
                {tpl.label}
              </button>
            ))}
          </div>
        )}

        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="muted">渠道显示名称（在模型下拉框分组显示）</span>
            <input
              className="input text-xs"
              placeholder="如 X-Max · Claude"
              value={editor.name}
              onChange={(e) => {
                const nextName = e.target.value;
                const autoId = editor.isNew && (!editor.id || editor.id === slugifyChannelId(editor.name))
                  ? slugifyChannelId(nextName)
                  : editor.id;
                setEditor({ ...editor, name: nextName, id: autoId });
              }}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="muted">渠道标识 ID（唯一英文标识）</span>
            <input
              className="input font-mono text-xs"
              placeholder="如 xmax-claude"
              disabled={!editor.isNew}
              value={editor.id}
              onChange={(e) => setEditor({ ...editor, id: e.target.value })}
            />
          </label>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <span className="muted">反代 / 接口协议</span>
            <SelectMenu
              value={editor.api}
              options={PROTOCOL_OPTIONS}
              onChange={(v) => setEditor({ ...editor, api: v as ApiProviderProtocol })}
            />
          </div>
          <label className="flex flex-col gap-1">
            <span className="muted">渠道 Base URL（反代网关或官方地址）</span>
            <input
              className="input font-mono text-xs"
              placeholder="https://api-token.xmax.com"
              value={editor.baseUrl}
              onChange={(e) => setEditor({ ...editor, baseUrl: e.target.value })}
            />
          </label>
        </div>

        <label className="flex flex-col gap-1">
          <span className="muted">
            渠道 API Key {existing?.hasKey ? `（当前已保存 ${existing.keyHint}，留空则保持原密钥不变）` : ''}
          </span>
          <input
            type="password"
            className="input font-mono text-xs"
            placeholder={existing?.hasKey ? `${existing.keyHint}（输入新密钥可覆盖）` : 'sk-...'}
            value={editor.apiKey}
            onChange={(e) => setEditor({ ...editor, apiKey: e.target.value })}
          />
        </label>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="muted">该渠道启用的模型（每行一个 `模型ID` 或 `模型ID | 显示名`）</span>
            {onlineWorkerId && (
              <button
                type="button"
                className="btn-ghost px-2 py-0.5 text-[11.5px]"
                disabled={editor.probing}
                onClick={() => void probeModels()}
              >
                {editor.probing ? '探测中…' : '从渠道拉取可用模型 (/v1/models)'}
              </button>
            )}
          </div>

          {editor.probedModels.length > 0 && (
            <div className="flex flex-wrap gap-1.5 rounded-md border border-line bg-panel p-2">
              {editor.probedModels.map((mid) => {
                const active = selectedSet.has(mid);
                return (
                  <button
                    key={mid}
                    type="button"
                    onClick={() => toggleProbedModel(mid)}
                    className={`rounded-md px-2 py-0.5 font-mono text-[11px] transition-colors ${
                      active
                        ? 'bg-accent text-white'
                        : 'border border-line bg-side text-subtle hover:bg-hover hover:text-ink'
                    }`}
                  >
                    {active ? '✓ ' : '+ '}
                    {mid}
                  </button>
                );
              })}
            </div>
          )}

          <textarea
            rows={3}
            className="input min-h-[72px] py-1.5 font-mono text-xs"
            placeholder={'claude-opus-5-5 | Claude Opus 5.5\nclaude-fable-5-2 | Claude Fable 5.2'}
            value={editor.modelsText}
            onChange={(e) => setEditor({ ...editor, modelsText: e.target.value })}
          />
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost text-xs" onClick={() => setEditor(null)}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary text-xs"
            disabled={busyId !== null}
            onClick={() => void saveEditor()}
          >
            {busyId ? '保存同步中…' : '保存渠道到账号'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">NoPear API 渠道与密钥（跟随账号）</h2>
          <p className="muted mt-0.5 text-xs">
            按独立渠道管理反代网关（如 X-Max / NewAPI / OneAPI）与直连 API，支持同一个网关按模型组拆分多把 Key，保存后跟随账号同步到所有机器。
          </p>
        </div>
        <button
          type="button"
          className="btn-primary text-xs"
          onClick={() => (editor?.isNew ? setEditor(null) : openNewChannel())}
        >
          <Icon name="plus" size={14} />{editor?.isNew ? '收起新建' : '添加渠道'}
        </button>
      </div>

      {localCandidates.length > 0 && (
        <div className="card flex flex-col gap-2.5 border-amber-300/70 bg-amber-50/50 p-3 text-xs sm:flex-row sm:items-center sm:justify-between dark:border-amber-800/60 dark:bg-amber-950/20">
          <div className="min-w-0">
            <div className="font-medium text-amber-800 dark:text-amber-300">
              检测到当前机器已有 {localCandidates.length} 项本地密钥（{localCandidates.map((c) => c.name).join('、')}）
            </div>
            <div className="muted mt-0.5 text-[11.5px]">
              一键导入后即绑定到你的账号，换机器或客户端重启都不再受本地环境变量影响。
            </div>
          </div>
          <button
            type="button"
            className="btn-primary shrink-0 text-xs"
            disabled={busyId === '__import__'}
            onClick={() => void importLocal()}
          >
            {busyId === '__import__' ? '同步中…' : '一键同步到账号'}
          </button>
        </div>
      )}

      {editor?.isNew && (
        <div className="card p-3.5">
          <div className="text-xs font-medium">新建 API 渠道</div>
          {renderChannelEditor()}
        </div>
      )}

      {channels.length === 0 ? (
        <div className="card flex flex-col items-start justify-between gap-3 p-4 text-xs sm:flex-row sm:items-center">
          <div className="muted">
            尚未配置账号级 API 渠道。你可以点击右上角「添加渠道」配置反代网关（X-Max / NewAPI）或 OpenRouter 等密钥。
          </div>
          <div className="flex shrink-0 flex-wrap gap-1.5">
            <button type="button" className="btn-ghost text-xs" onClick={() => openNewChannel(CHANNEL_TEMPLATES[1]!)}>
              + X-Max 反代
            </button>
            <button type="button" className="btn-ghost text-xs" onClick={() => openNewChannel(CHANNEL_TEMPLATES[2]!)}>
              + OpenRouter
            </button>
          </div>
        </div>
      ) : (
        <div className="card divide-y divide-line">
          {channels.map((ch) => {
            const isEditing = Boolean(editor && !editor.isNew && editor.id === ch.id);
            return (
              <div key={ch.id} className="p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{ch.name}</span>
                      <span className="rounded bg-side px-1.5 py-0.5 font-mono text-[11px] text-subtle">
                        {ch.id}
                      </span>
                      <span className="rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[10.5px] text-accent">
                        {PROTOCOL_BADGE[ch.api] ?? ch.api}
                      </span>
                      {ch.hasKey ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                          {ch.keyHint}
                        </span>
                      ) : (
                        <span className="rounded-full bg-side px-2 py-0.5 text-[11px] text-faint">未配置密钥</span>
                      )}
                    </div>

                    <div className="muted truncate font-mono text-[11.5px]">{ch.baseUrl}</div>

                    {ch.models.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {ch.models.map((m) => (
                          <span
                            key={m.id}
                            className="rounded border border-line bg-side/60 px-1.5 py-0.5 font-mono text-[11px] text-ink/85"
                          >
                            {m.id}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {ch.id === 'openrouter' && onlineWorkerId && (
                      <button
                        type="button"
                        className="btn-ghost px-2 py-1 text-xs"
                        disabled={syncingOr}
                        onClick={() => void syncOpenRouterFree()}
                        title="拉取最新 OpenRouter 免费模型列表"
                      >
                        {syncingOr ? '同步中…' : '刷新免费模型'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-ghost px-2.5 py-1 text-xs"
                      onClick={() => (isEditing ? setEditor(null) : openEditChannel(ch))}
                    >
                      {isEditing ? '收起' : '编辑'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost px-2 py-1 text-xs text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30"
                      disabled={busyId === ch.id}
                      onClick={() => void removeChannel(ch.id, ch.name)}
                    >
                      移除
                    </button>
                  </div>
                </div>
                {isEditing && renderChannelEditor(ch)}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
