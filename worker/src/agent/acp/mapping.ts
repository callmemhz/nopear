// Pure translation helpers between ACP (Agent Client Protocol) events/requests and nopear protocol types.
import { randomId } from '@nopear/core/crypto';
import type { ApprovalMode, AskOption, Prompt } from '@nopear/protocol';
import type { AcpPermissionOption, AcpPermissionRequest, AcpSessionUpdate } from './client';

export interface AcpStreamCallbacks {
  onDelta(kind: 'text' | 'thinking', text: string): void;
  onToolCall(id: string, name: string, input: unknown): void;
  onToolProgress(id: string, text: string): void;
  onToolResult(id: string, name: string, text: string, isError: boolean): void;
}

export interface AcpToolTracker {
  seenCalls: Set<string>;
  finishedCalls: Set<string>;
  names: Map<string, string>;
}

export function createAcpToolTracker(): AcpToolTracker {
  return { seenCalls: new Set(), finishedCalls: new Set(), names: new Map() };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractText(item))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content !== undefined) return extractText(obj.content);
    if (obj.type === 'diff') {
      const path = typeof obj.path === 'string' ? obj.path : 'file';
      return `[diff: ${path}]`;
    }
    if (obj.type === 'terminal' && typeof obj.terminalId === 'string') {
      return `[terminal: ${obj.terminalId}]`;
    }
    try {
      return JSON.stringify(obj);
    } catch {
      return String(obj);
    }
  }
  return '';
}

/** Translate one ACP `session/update` payload into nopear stream callbacks. */
export function handleAcpUpdate(
  update: AcpSessionUpdate,
  cb: AcpStreamCallbacks,
  tracker: AcpToolTracker,
): void {
  const kind = update.sessionUpdate ?? update.type;
  if (!kind) return;

  if (kind === 'agent_message_chunk') {
    const text = extractText(update.content);
    if (text) cb.onDelta('text', text);
    return;
  }

  if (kind === 'agent_thought_chunk') {
    const text = extractText(update.content);
    if (text) cb.onDelta('thinking', text);
    return;
  }

  if (kind === 'tool_call') {
    const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : randomId(6);
    const name = (typeof update.title === 'string' && update.title.trim())
      || (typeof update.kind === 'string' && update.kind.trim())
      || 'tool';
    tracker.names.set(id, name);
    if (!tracker.seenCalls.has(id)) {
      tracker.seenCalls.add(id);
      cb.onToolCall(id, name, update.rawInput ?? {});
    }
    const status = typeof update.status === 'string' ? update.status : '';
    if ((status === 'completed' || status === 'failed' || status === 'cancelled') && !tracker.finishedCalls.has(id)) {
      tracker.finishedCalls.add(id);
      const output = extractText(update.rawOutput ?? update.content);
      cb.onToolResult(id, name, output, status === 'failed' || status === 'cancelled');
    }
    return;
  }

  if (kind === 'tool_call_update') {
    const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
    if (!id) return;
    const name = (typeof update.title === 'string' && update.title.trim())
      || tracker.names.get(id)
      || (typeof update.kind === 'string' && update.kind.trim())
      || 'tool';
    tracker.names.set(id, name);
    if (!tracker.seenCalls.has(id)) {
      tracker.seenCalls.add(id);
      cb.onToolCall(id, name, update.rawInput ?? {});
    }
    const status = typeof update.status === 'string' ? update.status : '';
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      if (!tracker.finishedCalls.has(id)) {
        tracker.finishedCalls.add(id);
        const output = extractText(update.rawOutput ?? update.content);
        cb.onToolResult(id, name, output, status === 'failed' || status === 'cancelled');
      }
    } else {
      const progress = extractText(update.content);
      if (progress) cb.onToolProgress(id, progress);
    }
  }
}

const KIND_DESC: Record<string, string> = {
  allow_once: '仅允许本次操作',
  allow_always: '本会话 / 同类操作始终允许',
  reject_once: '拒绝本次操作',
  reject_always: '始终拒绝同类操作',
};

/** Read-only ACP toolCall kinds that never mutate files or execute commands. */
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think']);
/** ACP toolCall kinds auto-approved in `plan` mode (read-only + shell inspection like grep/ls/find). */
const PLAN_AUTO_APPROVE_KINDS = new Set(['read', 'search', 'fetch', 'think', 'execute']);
/** Non-specific kinds that should not get a blanket "always allow" session rule. */
const NON_CACHEABLE_KINDS = new Set(['switch_mode', 'other']);

export function findAllowOption(options: readonly AcpPermissionOption[] | undefined): AcpPermissionOption | undefined {
  const opts = options ?? [];
  return opts.find((o) => o.kind === 'allow_always')
    ?? opts.find((o) => o.kind === 'allow_once');
}

/**
 * Decide whether an ACP `session/request_permission` should be auto-approved under the
 * session's `ApprovalMode` and any user-granted session-level kind allowances.
 */
export function shouldAutoApprovePermission(
  mode: ApprovalMode,
  req: AcpPermissionRequest,
  sessionAllowedKinds?: ReadonlySet<string>,
): AcpPermissionOption | undefined {
  const opts = req.options ?? [];
  if (opts.length === 0) return undefined;
  if (mode === 'yolo') {
    return findAllowOption(opts) ?? opts[0];
  }
  const kind = req.toolCall?.kind?.trim().toLowerCase();
  if (!kind) return undefined;
  if (sessionAllowedKinds?.has(kind)) {
    return findAllowOption(opts);
  }
  if (mode === 'plan' && PLAN_AUTO_APPROVE_KINDS.has(kind)) {
    return findAllowOption(opts);
  }
  if (mode === 'autoEdits' && READ_ONLY_KINDS.has(kind)) {
    return findAllowOption(opts);
  }
  return undefined;
}

export interface MappedPermissionPrompt {
  prompt: Prompt;
  questionKey: string;
  /** Maps rendered option label → native ACP optionId. */
  optionByLabel: Map<string, string>;
  /** Synthetic session-level "always allow this tool kind" option label, when offered. */
  sessionAllowLabel?: string;
  sessionAllowKind?: string;
}

/** Map an ACP `session/request_permission` payload into a standard nopear `Prompt`. */
export function mapPermissionToPrompt(
  sessionId: string,
  req: AcpPermissionRequest,
): MappedPermissionPrompt {
  const promptId = `perm_${randomId(8)}`;
  const tc = req.toolCall;
  const headerRaw = tc?.kind || tc?.title || '工具审批';
  const header = headerRaw.slice(0, 12);

  const lines: string[] = [];
  if (tc?.title) lines.push(tc.title);
  if (tc?.rawInput !== undefined && tc.rawInput !== null) {
    const raw = typeof tc.rawInput === 'string' ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2);
    if (raw && raw !== '{}' && !tc?.title?.includes(raw)) {
      lines.push(raw.length > 600 ? `${raw.slice(0, 600)}…` : raw);
    }
  }
  if (tc?.locations?.length) {
    const locs = tc.locations.map((l) => (l.line ? `${l.path}:${l.line}` : l.path)).filter(Boolean);
    if (locs.length) lines.push(`位置：${locs.join(', ')}`);
  }
  const question = lines.length > 0 ? `是否允许执行以下操作？\n${lines.join('\n')}` : 'Agent 请求执行工具操作，是否允许？';

  const optionByLabel = new Map<string, string>();
  const options: AskOption[] = [];
  const usedLabels = new Set<string>();

  for (const opt of req.options ?? []) {
    let label = (opt.name || opt.optionId || '允许').trim();
    if (usedLabels.has(label)) label = `${label} (${opt.optionId})`;
    usedLabels.add(label);
    optionByLabel.set(label, opt.optionId);
    const desc = opt.kind ? KIND_DESC[opt.kind] : undefined;
    options.push(desc ? { label, description: desc } : { label });
  }

  let sessionAllowLabel: string | undefined;
  let sessionAllowKind: string | undefined;
  const rawKind = tc?.kind?.trim().toLowerCase();
  const hasNativeAllowAlways = (req.options ?? []).some((o) => o.kind === 'allow_always');
  const allowOpt = findAllowOption(req.options);
  if (rawKind && !NON_CACHEABLE_KINDS.has(rawKind) && !hasNativeAllowAlways && allowOpt) {
    let label = `始终允许 ${rawKind}`;
    if (usedLabels.has(label)) label = `${label} (本会话)`;
    usedLabels.add(label);
    optionByLabel.set(label, allowOpt.optionId);
    options.push({ label, description: '本会话内同类操作自动允许' });
    sessionAllowLabel = label;
    sessionAllowKind = rawKind;
  }

  if (options.length === 0) {
    options.push({ label: '拒绝' });
  }

  const prompt: Prompt = {
    id: promptId,
    sessionId,
    questions: [{
      header,
      question,
      multiSelect: false,
      options,
    }],
    createdAt: new Date().toISOString(),
  };

  return { prompt, questionKey: question, optionByLabel, sessionAllowLabel, sessionAllowKind };
}
