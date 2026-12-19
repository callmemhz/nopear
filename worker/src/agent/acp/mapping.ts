// Pure translation helpers between ACP (Agent Client Protocol) events/requests and nopear protocol types.
import { randomId } from '@nopear/core/crypto';
import type { ApprovalMode, AskOption, Prompt } from '@nopear/protocol';
import type { AcpPermissionOption, AcpPermissionRequest, AcpSessionUpdate } from './client';

export type AcpExtractedImage =
  | { kind: 'inline'; data: string; mimeType: string }
  | { kind: 'path'; path: string };

export interface AcpStreamCallbacks {
  onDelta(kind: 'text' | 'thinking', text: string): void;
  onToolCall(id: string, name: string, input: unknown): void;
  onToolProgress(id: string, text: string): void;
  onToolResult(
    id: string,
    name: string,
    text: string,
    isError: boolean,
    images?: AcpExtractedImage[],
  ): void;
}

export interface AcpToolTracker {
  seenCalls: Set<string>;
  finishedCalls: Set<string>;
  names: Map<string, string>;
  inputs: Map<string, unknown>;
  kinds: Map<string, string>;
}

export function createAcpToolTracker(): AcpToolTracker {
  return {
    seenCalls: new Set(),
    finishedCalls: new Set(),
    names: new Map(),
    inputs: new Map(),
    kinds: new Map(),
  };
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const VIEW_IMAGE_TITLE_RE = /^view[_ -]?image\s+(.+)$/i;
const FILE_READ_TITLE_RE = /^(?:file|read file|read)\s+(.+)$/i;
const ACP_TOOL_RESULT_MAX_CHARS = 64_000;
const INLINE_BASE64_IMAGE_PREFIX_RE = /^(?:iVBORw0KGgo|\/9j\/|UklGR|R0lGOD|data:image\/[a-zA-Z0-9.+-]+;base64,)/;
const GENERIC_BASE64_BLOB_RE = /^[A-Za-z0-9+/=\r\n_-]{4096,}$/;

function inferBase64ImageMime(raw: string): { mimeType: string; data: string } | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/')) {
    const comma = trimmed.indexOf(',');
    if (comma > 0) {
      const meta = trimmed.slice(5, comma);
      const semi = meta.indexOf(';');
      const mimeType = semi > 0 ? meta.slice(0, semi) : meta;
      const data = trimmed.slice(comma + 1).trim();
      if (data.length > 0) return { mimeType: mimeType || 'image/png', data };
    }
    return null;
  }
  if (trimmed.startsWith('iVBORw0KGgo')) return { mimeType: 'image/png', data: trimmed };
  if (trimmed.startsWith('/9j/')) return { mimeType: 'image/jpeg', data: trimmed };
  if (trimmed.startsWith('UklGR')) return { mimeType: 'image/webp', data: trimmed };
  if (trimmed.startsWith('R0lGOD')) return { mimeType: 'image/gif', data: trimmed };
  return null;
}

export function capAcpToolResultText(raw: string, maxChars = ACP_TOOL_RESULT_MAX_CHARS): string {
  if (raw.length <= maxChars) return raw;
  // Recover clean metadata if `raw` is a serialized JSON payload containing a huge base64 field (e.g. Codex Image generation)
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cleaned = summarizeObjectWithoutBase64(parsed);
        if (cleaned.length <= maxChars) return cleaned;
        return `${cleaned.slice(0, maxChars)}\n…[输出过长，已截断 ${cleaned.length - maxChars} 字符]`;
      }
    } catch {
      // Fall through to plain text truncation
    }
  }
  if (INLINE_BASE64_IMAGE_PREFIX_RE.test(raw) || GENERIC_BASE64_BLOB_RE.test(raw)) {
    return `[二进制/Base64 数据已转存图片附件，省略 ${raw.length} 字符]`;
  }
  return `${raw.slice(0, maxChars)}\n…[输出过长，已截断 ${raw.length - maxChars} 字符]`;
}

function summarizeObjectWithoutBase64(obj: Record<string, unknown>): string {
  // Clean human-readable summary for Codex `Image generation` results
  if (
    (typeof obj.revisedPrompt === 'string' || typeof obj.savedPath === 'string') &&
    typeof obj.result === 'string' &&
    obj.result.length > 1024
  ) {
    const lines: string[] = [];
    if (typeof obj.savedPath === 'string' && obj.savedPath.trim()) {
      lines.push(`已保存：${obj.savedPath.trim()}`);
    }
    if (typeof obj.revisedPrompt === 'string' && obj.revisedPrompt.trim()) {
      lines.push(`Prompt: ${obj.revisedPrompt.trim()}`);
    }
    if (lines.length > 0) return lines.join('\n');
  }
  const scrubbed = scrubLargeBlobs(obj, 0);
  try {
    return JSON.stringify(scrubbed);
  } catch {
    return String(scrubbed);
  }
}

function scrubLargeBlobs(val: unknown, depth: number): unknown {
  if (depth > 6 || val === null || val === undefined) return val;
  if (typeof val === 'string') {
    if (val.length > 2048 && (INLINE_BASE64_IMAGE_PREFIX_RE.test(val) || GENERIC_BASE64_BLOB_RE.test(val))) {
      return `[base64 omitted, ${val.length} chars]`;
    }
    return val.length > 16_000 ? `${val.slice(0, 16_000)}…[truncated ${val.length - 16_000} chars]` : val;
  }
  if (Array.isArray(val)) return val.map((item) => scrubLargeBlobs(item, depth + 1));
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = scrubLargeBlobs(v, depth + 1);
    }
    return out;
  }
  return val;
}

function normalizeFilePathCandidate(raw: string): string {
  const trimmed = raw.trim().replace(/^['"`]|['"`]$/g, '');
  if (trimmed.startsWith('file://')) {
    try {
      return decodeURIComponent(trimmed.slice('file://'.length));
    } catch {
      return trimmed.slice('file://'.length);
    }
  }
  return trimmed;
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
    if (obj.type === 'image' && typeof obj.data === 'string') {
      return '';
    }
    if (obj.type === 'resource_link') {
      const uri = typeof obj.uri === 'string' && obj.uri.trim() ? normalizeFilePathCandidate(obj.uri) : '';
      const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '';
      return uri || name;
    }
    if ('result' in obj && 'error' in obj && Object.keys(obj).length <= 3) {
      if (obj.error !== null && obj.error !== undefined && obj.error !== '') {
        return extractText(obj.error);
      }
      return extractText(obj.result);
    }
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content !== undefined) return extractText(obj.content);
    if (obj.type === 'diff') {
      const path = typeof obj.path === 'string' ? obj.path : 'file';
      return `[diff: ${path}]`;
    }
    if (obj.type === 'terminal' && typeof obj.terminalId === 'string') {
      return `[terminal: ${obj.terminalId}]`;
    }
    return summarizeObjectWithoutBase64(obj);
  }
  return '';
}

function collectPayloadImages(value: unknown, inlineOut: AcpExtractedImage[], pathSet: Set<string>, depth = 0): void {
  if (!value || depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value) collectPayloadImages(item, inlineOut, pathSet, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;

  if (obj.type === 'image' && typeof obj.data === 'string' && obj.data.length > 0) {
    const mimeType = typeof obj.mimeType === 'string' && obj.mimeType.startsWith('image/')
      ? obj.mimeType
      : 'image/png';
    inlineOut.push({ kind: 'inline', data: obj.data, mimeType });
    return;
  }

  if (obj.type === 'resource_link') {
    const raw = (typeof obj.uri === 'string' && obj.uri.trim())
      || (typeof obj.name === 'string' && obj.name.trim())
      || '';
    if (raw) {
      const norm = normalizeFilePathCandidate(raw);
      if (IMAGE_FILE_EXT_RE.test(norm)) pathSet.add(norm);
    }
  }

  if (typeof obj.savedPath === 'string' && obj.savedPath.trim()) {
    const norm = normalizeFilePathCandidate(obj.savedPath);
    if (IMAGE_FILE_EXT_RE.test(norm)) pathSet.add(norm);
  }

  for (const fieldKey of ['result', 'b64_json', 'image_base64'] as const) {
    const rawStr = obj[fieldKey];
    if (typeof rawStr === 'string' && rawStr.length > 128) {
      const parsedImg = inferBase64ImageMime(rawStr);
      if (parsedImg) {
        inlineOut.push({ kind: 'inline', data: parsedImg.data, mimeType: parsedImg.mimeType });
      }
    }
  }

  if (obj.content !== undefined) collectPayloadImages(obj.content, inlineOut, pathSet, depth + 1);
  if (obj.result !== undefined) collectPayloadImages(obj.result, inlineOut, pathSet, depth + 1);
}

function resolveCanonicalToolCall(
  update: AcpSessionUpdate,
  fallbackName?: string,
  fallbackInput?: unknown,
): { name: string; input: unknown; kind: string } {
  const rawName = typeof update.name === 'string' ? update.name.trim() : '';
  const rawTitle = typeof update.title === 'string' ? update.title.trim() : '';
  const rawKind = typeof update.kind === 'string' ? update.kind.trim() : '';
  const viewMatch = VIEW_IMAGE_TITLE_RE.exec(rawTitle);

  if (rawName === 'view_image' || viewMatch) {
    const rec =
      update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
        ? (update.rawInput as Record<string, unknown>)
        : fallbackInput && typeof fallbackInput === 'object' && !Array.isArray(fallbackInput)
          ? (fallbackInput as Record<string, unknown>)
          : {};
    const locFirst = Array.isArray(update.locations) ? update.locations[0] : undefined;
    const locPath =
      typeof locFirst === 'string'
        ? locFirst
        : locFirst && typeof locFirst === 'object' && typeof (locFirst as { path?: unknown }).path === 'string'
          ? (locFirst as { path: string }).path
          : '';
    const inferredPath =
      (typeof rec.path === 'string' && rec.path) ||
      (typeof rec.file_path === 'string' && rec.file_path) ||
      locPath ||
      (viewMatch?.[1] ? normalizeFilePathCandidate(viewMatch[1]) : '');
    return {
      name: 'view_image',
      input: inferredPath && !rec.path ? { ...rec, path: inferredPath } : rec,
      kind: rawKind || 'read',
    };
  }

  const name = rawTitle || fallbackName || rawName || rawKind || 'tool';
  const input = update.rawInput !== undefined ? update.rawInput : (fallbackInput ?? {});
  return { name, input, kind: rawKind };
}

function extractViewedImagesForResult(
  update: AcpSessionUpdate,
  name: string,
  toolKind: string,
  input: unknown,
): AcpExtractedImage[] {
  const inlineImages: AcpExtractedImage[] = [];
  const pathSet = new Set<string>();

  collectPayloadImages(update.rawOutput, inlineImages, pathSet);
  collectPayloadImages(update.content, inlineImages, pathSet);

  const isReadOrView =
    name === 'view_image' ||
    toolKind.toLowerCase() === 'read' ||
    VIEW_IMAGE_TITLE_RE.test(typeof update.title === 'string' ? update.title.trim() : '') ||
    FILE_READ_TITLE_RE.test(name);

  if (isReadOrView && inlineImages.length === 0) {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>;
      for (const k of ['path', 'file_path', 'Path'] as const) {
        if (typeof rec[k] === 'string' && rec[k].trim()) {
          const norm = normalizeFilePathCandidate(rec[k]);
          if (IMAGE_FILE_EXT_RE.test(norm)) pathSet.add(norm);
        }
      }
    }
    if (Array.isArray(update.locations)) {
      for (const loc of update.locations) {
        const raw =
          typeof loc === 'string'
            ? loc
            : loc && typeof loc === 'object' && typeof (loc as { path?: unknown }).path === 'string'
              ? (loc as { path: string }).path
              : '';
        if (raw) {
          const norm = normalizeFilePathCandidate(raw);
          if (IMAGE_FILE_EXT_RE.test(norm)) pathSet.add(norm);
        }
      }
    }
    const titleStr = typeof update.title === 'string' ? update.title.trim() : name;
    const m = VIEW_IMAGE_TITLE_RE.exec(titleStr) ?? FILE_READ_TITLE_RE.exec(titleStr);
    if (m?.[1]) {
      const norm = normalizeFilePathCandidate(m[1]);
      if (IMAGE_FILE_EXT_RE.test(norm)) pathSet.add(norm);
    }
  }

  // Only fall back to disk-path loading when inline image data wasn't already supplied
  const pathImages: AcpExtractedImage[] =
    inlineImages.length > 0 ? [] : [...pathSet].map((path) => ({ kind: 'path' as const, path }));
  return [...inlineImages, ...pathImages];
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
    const resolved = resolveCanonicalToolCall(update);
    tracker.names.set(id, resolved.name);
    tracker.inputs.set(id, resolved.input);
    if (resolved.kind) tracker.kinds.set(id, resolved.kind);

    if (!tracker.seenCalls.has(id)) {
      tracker.seenCalls.add(id);
      cb.onToolCall(id, resolved.name, resolved.input);
    }
    const status = typeof update.status === 'string' ? update.status : '';
    if ((status === 'completed' || status === 'failed' || status === 'cancelled') && !tracker.finishedCalls.has(id)) {
      tracker.finishedCalls.add(id);
      const isError = status === 'failed' || status === 'cancelled';
      const output = capAcpToolResultText(extractText(update.rawOutput ?? update.content));
      const images = isError
        ? []
        : extractViewedImagesForResult(update, resolved.name, resolved.kind, resolved.input);
      cb.onToolResult(id, resolved.name, output, isError, images);
    }
    return;
  }

  if (kind === 'tool_call_update') {
    const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
    if (!id) return;
    const resolved = resolveCanonicalToolCall(update, tracker.names.get(id), tracker.inputs.get(id));
    const effectiveKind = resolved.kind || tracker.kinds.get(id) || '';
    tracker.names.set(id, resolved.name);
    tracker.inputs.set(id, resolved.input);
    if (effectiveKind) tracker.kinds.set(id, effectiveKind);

    if (!tracker.seenCalls.has(id)) {
      tracker.seenCalls.add(id);
      cb.onToolCall(id, resolved.name, resolved.input);
    }
    const status = typeof update.status === 'string' ? update.status : '';
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      if (!tracker.finishedCalls.has(id)) {
        tracker.finishedCalls.add(id);
        const isError = status === 'failed' || status === 'cancelled';
        const output = capAcpToolResultText(extractText(update.rawOutput ?? update.content));
        const images = isError
          ? []
          : extractViewedImagesForResult(update, resolved.name, effectiveKind, resolved.input);
        cb.onToolResult(id, resolved.name, output, isError, images);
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
