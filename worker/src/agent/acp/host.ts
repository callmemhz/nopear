// Unified ACP-backed session host for commercial CLI agents (Claude Code, Codex, Antigravity, Grok).
// Keeps one ACP stdio process per active session with idle disposal + cross-process session/load resume,
// maps ACP tool permissions to nopear's standard Prompt protocol, and supports mid-session agent switching.
import { existsSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { randomId } from '@nopear/core/crypto';
import { DOT_WAR_ROOM_SYSTEM_PROMPT, isDotSession } from '@nopear/core/dot';
import { DESIGN_CANVAS_SYSTEM_GUIDE } from '@nopear/core/designCanvas';
import { LINKED_SESSIONS_SYSTEM_GUIDE, sanitizeLinkName } from '@nopear/core/linkedSessions';
import {
  AGENT_RUNTIMES, PAGE_DEFAULT, PAGE_MAX, SNAPSHOT_PAGE, TOOL_PROGRESS_MAX_CHARS, VISION_MEDIA_TYPES,
  type AgentRuntime, type ApprovalMode, type Attachment, type Block, type Message,
  type Prompt, type QueueDelivery, type QueueItem, type RpcArgs, type RpcResult,
  type Session, type SessionEvent,
} from '@nopear/protocol';
import type { WorkerConfig } from '../../config';
import { OpError } from '../../errors';
import type { BlobStore } from '../blobs';
import { prepareSessionWorktree } from '../git-worktree';
import { mediaTypeFor } from '../send-file';
import { toWebp } from '../image-normalize';
import { previewOf } from '../mapping';
import type { CliSessionRef, MetaStore, SessionMeta } from '../meta-store';
import type { ModelRuntime } from '../models';
import { newEpoch, SyncLog, type Uncursored } from '../synclog';
import {
  AUTO_TITLE_SYSTEM,
  autoTitlePrompt,
  canRetitle,
  cleanTitle,
  completeAutoTitle,
  createSessionRenameTool,
  wantsAutoTitle,
  type TitleSource,
} from '../titles';
import { AcpClient, type AcpContentBlock, type AcpMcpServerSpec, type AcpPermissionOutcome, type AcpPermissionRequest } from './client';
import {
  buildAcpLaunchSpec, defaultModelForCli, formatHandoffContext, isCliRuntime, recordDiscoveredModels, resolveCliBin,
  type AcpLaunchSpec, type CliRuntime,
} from './flavors';
import {
  capAcpToolResultText,
  createAcpToolTracker,
  handleAcpUpdate,
  mapPermissionToPrompt,
  shouldAutoApprovePermission,
  type AcpExtractedImage,
  type AcpToolTracker,
} from './mapping';
import { LocalMcpBridge, type CallToolFn } from './mcp-bridge';
import { AcpTaskTracker, readTaskOutputTail } from './tasks';
import type { ToolDefinition } from '../tools/types';

const nowIso = () => new Date().toISOString();
const ACP_AUTO_TITLE_TRIES = 3;
const AUTONOMOUS_STARTUP_FALLBACK_MS = 4_000;
const AUTONOMOUS_QUIET_FALLBACK_MS = 20_000;

export interface CliHostDeps {
  config: WorkerConfig;
  meta: MetaStore;
  blobs: BlobStore;
  models?: ModelRuntime;
  workerId: string;
  notify: (id: string, removed?: boolean) => void;
  autoProject?: (cwd: string) => string | undefined;
  onTagged?: (projectId: string) => Promise<void>;
  /** Optional async warm-up before `systemPromptAppend` reads cached memories on cold session boot. */
  prepareSessionContext?: (meta: SessionMeta) => Promise<void>;
  /** Optional system-prompt appendix (global + project memory) injected into new CLI sessions. */
  systemPromptAppend?: (meta: SessionMeta) => string | undefined;
  /** Optional dynamic per-turn prefix (e.g. `<linked-sessions-reminder>` + `<project-activity-reminder>`) prepended to outbound prompts without persisting in transcript. */
  turnContextPrefix?: (meta: SessionMeta) => Promise<string | undefined>;
  /** Optional deterministic turn lifecycle hooks for cross-session Git/activity tracking. */
  onTurnStart?: (meta: SessionMeta) => void;
  onTurnEnd?: (
    meta: SessionMeta,
    outcome: { aborted: boolean; hadToolCalls: boolean; lastAssistantText?: string },
  ) => Promise<void> | void;
  /** Optional SaaS collaboration tool executor exposed to CLI sessions via loopback MCP. */
  callTool?: CallToolFn;
  /** Optional worker-local tools exposed alongside SaaS tools via loopback MCP. */
  extraTools?: readonly ToolDefinition[];
  /** Per-session worker-local tools (receives exact `sessionId` so tools like `browser` know which chat pane owns the call). */
  sessionTools?: (sessionId: string | undefined) => readonly ToolDefinition[];
  /** Optional override for graceful `session/cancel` wait before force-disposing an unresponsive ACP child (default 1500ms). */
  cancelGraceMs?: number;
}

interface QueuedCliSend {
  id: string;
  text: string;
  promptText: string;
  blocks: Block[];
  delivery: QueueDelivery;
  attachments: number;
  createdAt: string;
  /** When true (sessions.resume), continues the ACP session without persisting a synthetic user bubble. */
  silentUser?: boolean;
}

interface PendingPromptEntry {
  prompt: Prompt;
  req: AcpPermissionRequest;
  questionKey: string;
  optionByLabel: Map<string, string>;
  sessionAllowLabel?: string;
  sessionAllowKind?: string;
  resolve: (outcome: AcpPermissionOutcome) => void;
}

interface AcpLive {
  meta: SessionMeta;
  messages: Message[];
  watchers: Set<(e: SessionEvent) => void>;
  enders: Set<(err: Error) => void>;
  log: SyncLog;
  queue: QueuedCliSend[];
  prompts: Map<string, PendingPromptEntry>;
  sessionAllowedKinds: Set<string>;
  tasks: AcpTaskTracker;

  // Active ACP process state
  client: AcpClient | null;
  bootingClient: AcpClient | null;
  clientRuntime: CliRuntime | null;
  acpSessionId: string | null;
  launchSpec: AcpLaunchSpec | null;
  supportsSteering: boolean;
  supportsLoadSession: boolean;
  thinkingConfigId: string | null;
  thinkingAllowed: string[];
  idleTimer: ReturnType<typeof setTimeout> | null;

  // Active turn state
  running: boolean;
  /** True when `startTurn`'s `client.prompt()` finished its initial turn result and is only held open by `claude-agent-acp` waiting on background subagents. */
  heldForBackgroundSubagents: boolean;
  /** True when an ACP agent initiated an autonomous between-turn wakeup cycle (e.g. background task completion or scheduled wakeup). */
  autonomousRunning: boolean;
  autonomousSawModelRequest: boolean;
  autonomousMsgStartCount: number;
  autonomousStartupTimer: ReturnType<typeof setTimeout> | null;
  autonomousQuietTimer: ReturnType<typeof setTimeout> | null;
  /** Count of terminal background-task notifications whose autonomous Claude wakeup result has not settled yet. */
  pendingAutonomousWakeups: number;
  /** True when `session/cancel` was triggered internally to redirect a prompt-mode runtime (e.g. AGY) into a steered message without showing an error. */
  steeredRedirect: boolean;
  /** Re-entrancy guard for `tryDrainPendingSteers`. */
  drainingSteers: boolean;
  lastActiveTaskCount: number;
  replayingLoad: boolean;
  aborted: boolean;
  lastError: string | undefined;
  liveMsg: Message | null;
  pubMsg: Message | null;
  liveSeq: number;
  toolTracker: AcpToolTracker | null;
  turnModel: string | undefined;
  persistedAssistantThisTurn: boolean;
  toolResultChain: Promise<void>;
  titleTries: number;
  titleBusy: boolean;
  titleTask: Promise<void> | null;

  chain: Promise<void>;
  idleWaiters: Array<() => void>;
  disposed: boolean;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const MD_IMAGE_REF_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g;

/**
 * Resolve markdown image embeds (`![alt](/abs/path.png)`) and local image links
 * (`[name](file:///abs/path.png)`) written by CLI agents on the worker machine
 * into nopear `image` blocks stored in BlobStore.
 */
async function materializeLocalMarkdownImages(
  blocks: Block[],
  cwd: string,
  blobs: BlobStore,
): Promise<Block[]> {
  const out: Block[] = [];
  const seenPaths = new Set<string>();
  const extraImages: Block[] = [];

  for (const b of blocks) {
    if (b.type !== 'text' || !b.text.includes('](')) {
      out.push(b);
      continue;
    }
    let replaced = b.text;
    const matches = [...b.text.matchAll(MD_IMAGE_REF_RE)];
    for (const m of matches) {
      const full = m[0];
      const isEmbed = m[1] === '!';
      const label = (m[2] ?? '').trim();
      let rawTarget = m[3] ?? '';
      if (/^https?:\/\//i.test(rawTarget) || rawTarget.startsWith('data:')) continue;
      if (rawTarget.startsWith('file://')) {
        try {
          rawTarget = decodeURIComponent(rawTarget.slice('file://'.length));
        } catch {
          rawTarget = rawTarget.slice('file://'.length);
        }
      }
      const ext = extname(rawTarget).toLowerCase();
      const mime = IMAGE_EXT_MIME[ext];
      if (!mime) continue;
      const abs = isAbsolute(rawTarget) ? rawTarget : resolve(cwd, rawTarget);
      if (!existsSync(abs)) continue;
      try {
        const st = await stat(abs);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
        if (!seenPaths.has(abs)) {
          seenPaths.add(abs);
          const buf = await readFile(abs);
          const hash = await blobs.put(buf, mime);
          extraImages.push({ type: 'image', mediaType: mime, blob: hash });
        }
        replaced = replaced.replace(full, isEmbed ? '' : (label ? `\`${label}\`` : '')).trim();
      } catch {
        // Leave original text if unreadable
      }
    }
    if (replaced) out.push({ type: 'text', text: replaced });
  }

  return extraImages.length > 0 ? [...out, ...extraImages] : blocks;
}

/**
 * Stores images viewed or generated by ACP CLI tools (e.g. Codex `view_image`, `imageGeneration`,
 * MCP `browser` `screenshot`, or local `.png`/`.jpg`/`.webp`/`.gif` reads) into `BlobStore`
 * so `role: 'tool'` messages carry real `{ type: 'image', mediaType, blob }` blocks for UI display.
 */
async function materializeAcpToolImages(
  images: readonly AcpExtractedImage[] | undefined,
  cwd: string,
  blobs: BlobStore,
): Promise<Array<Extract<Block, { type: 'image' }>>> {
  if (!images || images.length === 0) return [];
  const out: Array<Extract<Block, { type: 'image' }>> = [];
  const seenPaths = new Set<string>();

  for (const img of images) {
    try {
      if (img.kind === 'inline') {
        if (!img.data) continue;
        const conv = await toWebp(img.data, img.mimeType);
        const buf = Buffer.from(conv ? conv.data : img.data, 'base64');
        const mediaType = conv ? conv.mimeType : img.mimeType;
        const hash = await blobs.put(buf, mediaType);
        out.push({ type: 'image', mediaType, blob: hash });
        continue;
      }

      const abs = isAbsolute(img.path) ? img.path : resolve(cwd, img.path);
      if (seenPaths.has(abs) || !existsSync(abs)) continue;
      const ext = extname(abs).toLowerCase();
      const mime = IMAGE_EXT_MIME[ext];
      if (!mime) continue;
      const st = await stat(abs);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
      seenPaths.add(abs);
      const rawBuf = await readFile(abs);
      const conv = await toWebp(rawBuf.toString('base64'), mime);
      const finalBuf = conv ? Buffer.from(conv.data, 'base64') : rawBuf;
      const mediaType = conv ? conv.mimeType : mime;
      const hash = await blobs.put(finalBuf, mediaType);
      out.push({ type: 'image', mediaType, blob: hash });
    } catch {
      // Skip unreadable or vanished temporary image files without failing the tool result
    }
  }
  return out;
}

/**
 * Retroactively backfills missing `image` blocks on historical `.cli.jsonl` tool messages
 * AND slims multi-megabyte raw base64 JSON `tool_result.text` payloads (such as earlier Codex `Image generation`
 * 4.7MB base64 strings that caused 60MB+ `.cli.jsonl` files and choked SSE snapshots & IndexedDB).
 * Returns `true` when any oversized historical text was slimmed so the caller can atomically rewrite `.cli.jsonl`.
 */
async function backfillHistoricalViewedImages(
  messages: Message[],
  cwd: string,
  blobs: BlobStore,
): Promise<boolean> {
  let slimmedOnDisk = false;
  const callInputs = new Map<string, { name: string; path?: string }>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const b of m.blocks) {
        if (b.type !== 'tool_call') continue;
        const viewMatch = /^View Image\s+(.+)$/i.exec(b.name.trim());
        const fileMatch = /^(?:File|Read File|Read)\s+(.+\.(?:png|jpe?g|gif|webp))$/i.exec(b.name.trim());
        const rec = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : null;
        const candidate =
          (typeof rec?.path === 'string' && rec.path) ||
          (typeof rec?.file_path === 'string' && rec.file_path) ||
          (typeof rec?.Path === 'string' && rec.Path) ||
          viewMatch?.[1]?.trim() ||
          fileMatch?.[1]?.trim();
        if (viewMatch) {
          b.name = 'view_image';
          if (candidate && (!rec || !rec.path)) {
            b.input = { ...(rec ?? {}), path: candidate };
          }
        }
        if (candidate && /\.(?:png|jpe?g|gif|webp)$/i.test(candidate)) {
          callInputs.set(b.id, { name: b.name, path: candidate });
        }
      }
      continue;
    }

    if (m.role === 'tool') {
      const hasImageBlock = m.blocks.some((b) => b.type === 'image');
      for (const b of m.blocks) {
        if (b.type !== 'tool_result') continue;
        if (b.text.length > 64_000) {
          // Before slimming, rescue `savedPath` image if no `image` block was attached yet
          if (!hasImageBlock && !b.isError && b.text.startsWith('{')) {
            try {
              const parsed = JSON.parse(b.text) as { savedPath?: unknown };
              if (typeof parsed.savedPath === 'string' && parsed.savedPath.trim()) {
                const imgs = await materializeAcpToolImages([{ kind: 'path', path: parsed.savedPath.trim() }], cwd, blobs);
                if (imgs.length > 0) m.blocks.push(...imgs);
              }
            } catch {
              // Ignore malformed JSON
            }
          }
          const capped = capAcpToolResultText(b.text);
          if (capped !== b.text) {
            b.text = capped;
            slimmedOnDisk = true;
          }
        }
        if (hasImageBlock || b.isError) continue;
        if (/^View Image\s+/i.test(b.toolName)) {
          b.toolName = 'view_image';
        }
        if (b.text.startsWith('{"type":"resource_link"')) {
          try {
            const parsed = JSON.parse(b.text) as { uri?: string; name?: string };
            if (parsed.uri || parsed.name) b.text = parsed.uri || parsed.name || b.text;
          } catch {
            // Keep original text
          }
        }
        const ref = callInputs.get(b.toolCallId);
        if (!ref?.path) continue;
        const imgs = await materializeAcpToolImages([{ kind: 'path', path: ref.path }], cwd, blobs);
        if (imgs.length > 0) {
          m.blocks.push(...imgs);
          break;
        }
      }
    }
  }
  return slimmedOnDisk;
}

/** Save attachments to `<cwd>/.nopear-uploads` for CLI access and return UI blocks + annotated prompt. */
async function prepareCliAttachments(
  cwd: string,
  text: string,
  attachments: Attachment[] | undefined,
  blobs: BlobStore,
): Promise<{ promptText: string; blocks: Block[] }> {
  const blocks: Block[] = [];
  if (text) blocks.push({ type: 'text', text });
  const paths: string[] = [];
  for (const a of attachments ?? []) {
    const dir = join(cwd, '.nopear-uploads');
    await mkdir(dir, { recursive: true });
    let safe = basename(a.name || 'upload').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '');
    if (!safe) safe = 'upload';
    const file = join(dir, `${Date.now().toString(36)}-${randomId(4).replace(/[^\w]/g, '')}-${safe}`);
    await writeFile(file, Buffer.from(a.dataBase64, 'base64'));
    paths.push(file);
    if (a.kind === 'image' && (VISION_MEDIA_TYPES as readonly string[]).includes(a.mediaType)) {
      const conv = await toWebp(a.dataBase64, a.mediaType);
      const rawBuf = Buffer.from(conv ? conv.data : a.dataBase64, 'base64');
      const mediaType = conv ? conv.mimeType : a.mediaType;
      const hash = await blobs.put(rawBuf, mediaType);
      blocks.push({ type: 'image', mediaType, blob: hash });
    }
  }
  const promptText = paths.length ? `${text}${text ? '\n\n' : ''}${paths.map((p) => `[附件] ${p}`).join('\n')}` : text;
  if (!text && paths.length > 0 && !blocks.some((b) => b.type === 'text')) {
    blocks.unshift({ type: 'text', text: paths.map((p) => `[附件] ${p}`).join('\n') });
  }
  return { promptText, blocks };
}

export class AcpSessionHost {
  private readonly live = new Map<string, AcpLive>();
  private mcpBridge: LocalMcpBridge | null = null;
  private mcpBridgeStarting: Promise<LocalMcpBridge | null> | null = null;
  private closed = false;

  constructor(private readonly deps: CliHostDeps) {}

  isCliSession(meta: SessionMeta): boolean {
    return isCliRuntime(meta.runtime);
  }

  private isWorking(live: AcpLive): boolean {
    return (live.running && !live.heldForBackgroundSubagents) || live.autonomousRunning;
  }

  statusOf(id: string): 'idle' | 'running' | 'error' {
    const l = this.live.get(id);
    if (!l) return 'idle';
    return this.isWorking(l) ? 'running' : l.lastError ? 'error' : 'idle';
  }

  lastError(id: string): string | undefined {
    return this.live.get(id)?.lastError;
  }

  busyCount(): number {
    let n = 0;
    for (const l of this.live.values()) {
      if (!l.disposed && (this.isWorking(l) || l.queue.length > 0 || l.prompts.size > 0 || l.tasks.hasActive())) n++;
    }
    return n;
  }

  async create(
    args: RpcArgs<'sessions.create'> & { runtime: CliRuntime },
    opts: { projectId?: string; cwd?: string; title?: string; autoStart?: boolean } = {},
  ): Promise<SessionMeta> {
    const runtime = args.runtime;
    this.assertRuntimeAvailable(runtime);
    const baseCwd = opts.cwd ?? args.cwd ?? this.deps.config.defaultCwd;
    mkdirSync(baseCwd, { recursive: true });
    const cleanLinkName = sanitizeLinkName(args.linkName);
    let cwd = baseCwd;
    let gitBranch: string | undefined;
    if (args.useWorktree) {
      const wt = await prepareSessionWorktree({
        baseCwd,
        nopearHome: this.deps.config.home,
        branchName: args.branchName,
        linkName: cleanLinkName,
        sourceBranch: args.sourceBranch,
      });
      cwd = wt.cwd;
      gitBranch = wt.gitBranch;
    }
    const id = `cli_${randomId(10)}`;
    const sessionFile = join(this.deps.config.sessionsDir, `${id}.cli.jsonl`);
    const now = nowIso();
    const text = args.text ?? '';
    const model = args.model?.trim() || defaultModelForCli(runtime, this.deps.config);
    const meta: SessionMeta = {
      id,
      kind: 'chat',
      runtime,
      title: opts.title ?? args.title ?? (text.trim().slice(0, 40) || '新会话'),
      cwd,
      sessionFile,
      createdAt: now,
      lastActivityAt: now,
      preview: '',
      pinned: false,
      starred: false,
      archived: false,
      model,
      thinking: args.thinking ?? this.deps.config.defaultThinking,
      approvalMode: args.approvalMode ?? 'yolo',
      titleSource: opts.title !== undefined || args.title !== undefined ? 'user' : 'prompt',
    };
    const projectId = opts.projectId ?? args.projectId ?? this.deps.autoProject?.(baseCwd);
    if (projectId) meta.projectId = projectId;
    if (args.parentSessionId) meta.parentSessionId = args.parentSessionId;
    if (args.parentWorkerId) meta.parentWorkerId = args.parentWorkerId;
    if (cleanLinkName) meta.linkName = cleanLinkName;
    if (gitBranch) meta.gitBranch = gitBranch;
    if (args.isDot) meta.isDot = true;
    await this.deps.meta.put(meta);
    await this.ensureLive(id);
    this.deps.notify(id);
    if (projectId && this.deps.onTagged) {
      await this.deps.onTagged(projectId).catch(() => {});
    }
    if (opts.autoStart !== false && (text.trim() || args.attachments?.length)) {
      await this.send({ sessionId: id, text, clientMsgId: args.clientMsgId, attachments: args.attachments });
    }
    return this.metaOf(id);
  }

  async update(args: RpcArgs<'sessions.update'>): Promise<SessionMeta> {
    const cur = this.metaOf(args.sessionId);
    const l = this.live.get(cur.id);
    const patch: Partial<SessionMeta> = {};

    // Mid-session runtime switch
    if (args.runtime !== undefined && args.runtime !== cur.runtime) {
      if (!AGENT_RUNTIMES.includes(args.runtime)) {
        throw new OpError('bad_request', `unknown runtime ${String(args.runtime)}`);
      }
      if (!isCliRuntime(args.runtime)) {
        throw new OpError('bad_request', '暂不支持从 CLI 会话切换回 Pi 引擎');
      }
      if (l && this.isWorking(l)) {
        throw new OpError('conflict', '运行中无法切换引擎，请先中断或等待本轮结束');
      }
      this.assertRuntimeAvailable(args.runtime);
      patch.runtime = args.runtime;
      if (args.model === undefined) {
        patch.model = defaultModelForCli(args.runtime, this.deps.config);
      }
      if (l) await this.disposeClient(l);
    }

    if (args.model !== undefined) patch.model = args.model;
    for (const k of ['title', 'pinned', 'starred', 'archived', 'isDot', 'thinking', 'approvalMode'] as const) {
      if (args[k] !== undefined) (patch as Record<string, unknown>)[k] = args[k];
    }
    if (args.title !== undefined) patch.titleSource = 'user';
    const unsetKeys: Array<keyof SessionMeta> = [];
    const tag = args.projectId;
    if (tag !== undefined && tag !== null && (typeof tag !== 'string' || !tag)) {
      throw new OpError('bad_request', 'projectId must be a non-empty string or null');
    }
    if (tag) patch.projectId = tag;
    else if (tag === null) unsetKeys.push('projectId');

    if (args.linkName !== undefined) {
      const clean = args.linkName === null ? undefined : sanitizeLinkName(args.linkName);
      if (clean) patch.linkName = clean;
      else unsetKeys.push('linkName');
    }
    if (args.recap !== undefined) {
      const clean = typeof args.recap === 'string' ? args.recap.trim().slice(0, 400) : '';
      if (clean) patch.recap = clean;
      else unsetKeys.push('recap');
    }
    if (args.gitBranch !== undefined) {
      const clean = typeof args.gitBranch === 'string' ? args.gitBranch.trim().slice(0, 120) : '';
      if (clean) patch.gitBranch = clean;
      else unsetKeys.push('gitBranch');
    }

    await this.deps.meta.patch(cur.id, patch, unsetKeys);
    if (tag && this.deps.onTagged) await this.deps.onTagged(tag).catch(() => {});

    const updated = this.metaOf(cur.id);
    if (l) {
      l.meta = updated;
      // Live in-session model / thinking switch if client is already running for the same runtime
      if (args.model !== undefined && !patch.runtime && l.client?.isAlive && l.acpSessionId) {
        void this.applyModelToClient(l.client, l.acpSessionId, args.model);
      }
      if (args.thinking !== undefined && !patch.runtime && l.client?.isAlive && l.acpSessionId) {
        void this.applyThinkingToClient(l, args.thinking);
      }
      if (args.approvalMode !== undefined && !patch.runtime) {
        if (l.client?.isAlive && l.acpSessionId) {
          void this.applyApprovalModeToClient(l, args.approvalMode);
        }
        this.autoResolvePendingPrompts(l);
      }
    }
    this.sessionChanged(cur.id);
    return updated;
  }

  async send(args: RpcArgs<'messages.send'>): Promise<RpcResult<'messages.send'>> {
    const live = await this.ensureLive(args.sessionId);
    const cid = args.clientMsgId;
    if (live.queue.some((q) => q.id === cid) || live.messages.some((m) => m.clientMsgId === cid)) {
      return { queued: this.isWorking(live) };
    }
    const rawText = args.text ?? '';
    const { promptText, blocks } = await prepareCliAttachments(live.meta.cwd, rawText, args.attachments, this.deps.blobs);
    if (!promptText.trim() && blocks.length === 0) throw new OpError('bad_request', 'empty message');
    const delivery: QueueDelivery = args.delivery ?? 'followUp';
    const item: QueuedCliSend = {
      id: cid,
      text: rawText,
      promptText,
      blocks,
      delivery,
      attachments: args.attachments?.length ?? 0,
      createdAt: nowIso(),
    };

    if (live.running || live.autonomousRunning) {
      // If foreground reply already finished and `client.prompt()` is only held open waiting on background subagents,
      // promote even a regular send to immediate steer so the user never waits behind background subagents.
      if (live.running && live.heldForBackgroundSubagents) {
        item.delivery = 'steer';
      }
      this.insertIntoQueue(live, item);
      await this.deps.meta.patch(live.meta.id, { lastActivityAt: item.createdAt });
      live.meta = this.metaOf(live.meta.id);

      if (item.delivery === 'steer') {
        await this.tryDrainPendingSteers(live);
        if (!live.queue.some((q) => q.id === item.id)) {
          return { queued: false };
        }
      }

      this.queueChanged(live);
      this.sessionChanged(live.meta.id);
      return { queued: true };
    }

    this.clearIdleTimer(live);
    live.running = true;
    live.aborted = false;
    live.lastError = undefined;
    const priorMessages = [...live.messages];
    const userMsg: Message = {
      id: `u_${randomId(8)}`,
      sessionId: live.meta.id,
      role: 'user',
      blocks: item.blocks,
      ts: nowIso(),
      status: 'complete',
      clientMsgId: item.id,
    };
    await this.persistMessage(live, userMsg);
    void this.startTurn(live, item, priorMessages, true);
    return { queued: false };
  }

  async answerPrompt(args: RpcArgs<'prompts.answer'>): Promise<void> {
    const live = this.live.get(args.sessionId);
    const entry = live?.prompts.get(args.promptId);
    if (!live || !entry) throw new OpError('not_found', `no pending prompt ${args.promptId}`);
    live.prompts.delete(args.promptId);
    const selectedLabel = args.answers[entry.questionKey] ?? Object.values(args.answers)[0] ?? '';
    if (entry.sessionAllowLabel && entry.sessionAllowKind && selectedLabel === entry.sessionAllowLabel) {
      live.sessionAllowedKinds.add(entry.sessionAllowKind);
    }
    const optionId = entry.optionByLabel.get(selectedLabel);
    const outcome: AcpPermissionOutcome = optionId
      ? { outcome: 'selected', optionId }
      : { outcome: 'cancelled' };
    this.enqueue(live, async () => ({ type: 'prompt.closed', promptId: args.promptId, reason: 'answered' }), 'prompt.closed');
    this.autoResolvePendingPrompts(live);
    this.sessionChanged(live.meta.id);
    entry.resolve(outcome);
  }

  async queueRemove(args: RpcArgs<'messages.queue.remove'>): Promise<void> {
    const live = this.live.get(args.sessionId);
    if (!live) throw new OpError('not_found', `message ${args.id} is not queued`);
    const idx = live.queue.findIndex((q) => q.id === args.id);
    if (idx < 0) throw new OpError('not_found', `message ${args.id} is not queued`);
    live.queue.splice(idx, 1);
    this.queueChanged(live);
  }

  async queueUpdate(args: RpcArgs<'messages.queue.update'>): Promise<void> {
    const live = this.live.get(args.sessionId);
    if (!live) throw new OpError('not_found', `message ${args.id} is not queued`);
    const entry = live.queue.find((q) => q.id === args.id);
    if (!entry) throw new OpError('not_found', `message ${args.id} is not queued`);
    if (args.text !== undefined) {
      if (!args.text.trim() && entry.attachments === 0) throw new OpError('bad_request', 'empty message');
      const attachmentSuffix = entry.promptText.startsWith(entry.text)
        ? entry.promptText.slice(entry.text.length)
        : '';
      entry.text = args.text;
      entry.promptText = `${args.text}${attachmentSuffix}`;
      entry.blocks = [
        ...(args.text ? [{ type: 'text' as const, text: args.text }] : []),
        ...entry.blocks.filter((b) => b.type !== 'text'),
      ];
    }
    const promotedToSteer = args.delivery === 'steer' && entry.delivery !== 'steer';
    if (args.delivery !== undefined && args.delivery !== entry.delivery) {
      entry.delivery = args.delivery;
      live.queue = live.queue.filter((q) => q !== entry);
      this.insertIntoQueue(live, entry);
    }
    this.queueChanged(live);
    if (promotedToSteer || entry.delivery === 'steer') {
      await this.tryDrainPendingSteers(live);
    }
  }

  async interrupt(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) throw new OpError('conflict', 'session is not running');
    if (!live.running && !live.autonomousRunning) {
      throw new OpError('conflict', 'session is not running');
    }

    const alreadyAborted = live.aborted;
    const hasBgTasks = live.tasks.hasActive();
    live.aborted = true;
    live.steeredRedirect = false;
    live.pendingAutonomousWakeups = 0;
    live.heldForBackgroundSubagents = false;
    this.cancelAllPrompts(live, 'cancelled');

    // If ACP startup (`initialize` / `loadSession` / `newSession`) is still in progress (no background tasks exist yet),
    // or the user clicked Stop a second time when NO background tasks are active, force-dispose immediately.
    if (live.bootingClient || (alreadyAborted && !hasBgTasks)) {
      await this.disposeClient(live);
      if (live.autonomousRunning && !live.running) {
        await this.finishAutonomousTurn(live, '已中断');
      }
      return;
    }

    const graceMs = this.deps.cancelGraceMs ?? 1_500;
    if (live.client?.isAlive && live.acpSessionId) {
      live.client.cancel(live.acpSessionId);
      const client = live.client;
      if (live.autonomousRunning && !live.running) {
        const timer = setTimeout(() => {
          if (live.autonomousRunning && live.aborted && live.client === client) {
            if (!live.tasks.hasActive()) {
              void this.disposeClient(live).finally(() => {
                if (live.autonomousRunning && !live.running) {
                  void this.finishAutonomousTurn(live, '已中断');
                }
              });
            } else {
              void this.finishAutonomousTurn(live, '已中断');
            }
          }
        }, graceMs);
        timer.unref?.();
      } else if (!hasBgTasks) {
        // Fallback ONLY when no background tasks are running: if the ACP process ignores `session/cancel`
        // past graceMs, terminate the process tree so `client.prompt()` unblocks cleanly within ~1.5s.
        // When background tasks ARE active, NEVER kill the process group (which would destroy running renders/builds).
        const timer = setTimeout(() => {
          if (live.running && live.aborted && live.client === client && !live.tasks.hasActive()) {
            void this.disposeClient(live);
          }
        }, graceMs);
        timer.unref?.();
      }
    } else if (live.autonomousRunning && !live.running) {
      await this.finishAutonomousTurn(live, '已中断');
    } else if (!hasBgTasks) {
      await this.disposeClient(live);
    }
  }

  /** Seamlessly continue an interrupted/errored CLI session without adding a synthetic user message bubble. */
  async resume(id: string): Promise<void> {
    const live = await this.ensureLive(id);
    if (this.isWorking(live)) throw new OpError('conflict', 'session is already running');
    await this.clearTrailingError(live);
    const item: QueuedCliSend = {
      id: `resume_${randomId(8)}`,
      text: '',
      promptText: 'The previous turn was interrupted before completing. Continue seamlessly from where you left off without repeating completed work.',
      blocks: [],
      delivery: 'followUp',
      attachments: 0,
      createdAt: nowIso(),
      silentUser: true,
    };
    void this.startTurn(live, item);
  }

  /** Dismiss the trailing interrupted/error red banner when the user clicks Continue. */
  private async clearTrailingError(live: AcpLive): Promise<void> {
    const last = live.messages[live.messages.length - 1];
    if (!last || last.role !== 'assistant' || last.status !== 'error') return;
    live.lastError = undefined;
    if (last.blocks.length === 0) {
      live.messages.pop();
      if (live.meta.sessionFile) {
        await writeFile(live.meta.sessionFile, live.messages.map((m) => JSON.stringify(m)).join('\n') + (live.messages.length ? '\n' : ''), 'utf8');
      }
      this.enqueue(live, async () => ({ type: 'messages.removed', ids: [last.id] }), 'messages.removed(resume)');
    } else {
      const cleaned: Message = { ...last, status: 'complete' };
      delete cleaned.errorText;
      live.messages[live.messages.length - 1] = cleaned;
      if (live.meta.sessionFile) {
        await writeFile(live.meta.sessionFile, live.messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
      }
      this.enqueue(live, async () => ({ type: 'message.upsert', message: cleaned }), 'message.upsert(resume)');
    }
  }

  async page(args: RpcArgs<'messages.page'>): Promise<RpcResult<'messages.page'>> {
    const live = await this.ensureLive(args.sessionId);
    const all = live.messages;
    const limit = Math.min(Math.max(1, args.limit ?? PAGE_DEFAULT), PAGE_MAX);
    let end = all.length;
    if (args.before) {
      const i = all.findIndex((m) => m.id === args.before);
      if (i < 0) throw new OpError('not_found', `message ${args.before} not on the active path`);
      end = i;
    }
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), hasMore: start > 0 };
  }

  async watch(
    id: string,
    cursor: string | undefined,
    emit: (e: SessionEvent) => void,
    signal: AbortSignal,
    toSession: (m: SessionMeta) => Session,
  ): Promise<void> {
    if (signal.aborted) return;
    const live = await this.ensureLive(id);
    const send = (e: SessionEvent) => { try { emit(e); } catch { /* ignore sink errors */ } };
    await this.runExclusive(live, async () => {
      if (live.disposed) return;
      const replay = live.log.since(cursor);
      if (replay) {
        for (const e of replay) send(e);
      } else {
        const start = Math.max(0, live.messages.length - SNAPSHOT_PAGE);
        const messages = live.messages.slice(start);
        if (live.pubMsg) messages.push(structuredClone(live.pubMsg));
        send({
          type: 'snapshot',
          cursor: live.log.current(),
          session: toSession(this.metaOf(id)),
          messages,
          hasMore: start > 0,
          prompts: [...live.prompts.values()].map((p) => p.prompt),
          tasks: live.tasks.current(),
          queue: this.queueItems(live),
        });
      }
      live.watchers.add(send);
    });
    let ender!: (err: Error) => void;
    try {
      await new Promise<void>((resolve, reject) => {
        ender = reject;
        live.enders.add(ender);
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    } finally {
      live.enders.delete(ender);
      live.watchers.delete(send);
    }
  }

  async delete(id: string): Promise<void> {
    const meta = this.deps.meta.get(id);
    const live = this.live.get(id);
    if (live) {
      live.disposed = true;
      live.aborted = true;
      this.clearAutonomousTimers(live);
      live.tasks.dispose();
      this.cancelAllPrompts(live, 'cancelled');
      await this.disposeClient(live);
      for (const end of [...live.enders]) end(new OpError('not_found', `session ${id} was deleted`));
      this.live.delete(id);
    }
    if (meta?.sessionFile && existsSync(meta.sessionFile)) {
      await unlink(meta.sessionFile).catch(() => {});
    }
  }

  async rewind(id: string, messageId: string): Promise<string> {
    const live = await this.ensureLive(id);
    if (this.isWorking(live)) throw new OpError('conflict', 'session is running');
    const idx = live.messages.findIndex((m) => m.id === messageId);
    if (idx < 0 || live.messages[idx]!.role !== 'user') {
      throw new OpError('bad_request', 'rewind target must be a user message on the active path');
    }
    const target = live.messages[idx]!;
    const editorText = target.blocks
      .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const removedIds = live.messages.slice(idx).map((m) => m.id);
    const kept = live.messages.slice(0, idx);
    live.messages = kept;
    live.lastError = undefined;
    // Reset ACP session so the next turn creates a clean session seeded with the rewound history.
    await this.disposeClient(live);
    const body = kept.length > 0 ? kept.map((m) => JSON.stringify(m)).join('\n') + '\n' : '';
    await writeFile(live.meta.sessionFile, body, 'utf8');
    const lastKept = kept[kept.length - 1];
    const preview = lastKept ? previewOf(lastKept) : '';
    const lastUser = [...kept].reverse().find((m) => m.role === 'user');
    const lastActivityAt = lastUser?.ts ?? live.meta.createdAt;
    this.enqueue(live, async () => {
      await this.deps.meta.patch(id, { preview, lastActivityAt }, ['cliSessionId', 'cliSessionIds']);
      live.meta = this.metaOf(id);
      return { type: 'messages.removed', ids: removedIds };
    }, 'messages.removed(rewind)');
    this.deps.notify(id);
    await live.chain;
    return editorText;
  }

  async fork(id: string, messageId?: string): Promise<Session> {
    const live = await this.ensureLive(id);
    let end = live.messages.length;
    if (messageId) {
      const idx = live.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) throw new OpError('bad_request', 'fork target not found');
      end = idx + 1;
    }
    const sliced = live.messages.slice(0, end);
    if (sliced.length === 0) throw new OpError('bad_request', 'nothing to fork');
    const newId = `cli_${randomId(10)}`;
    const sessionFile = join(this.deps.config.sessionsDir, `${newId}.cli.jsonl`);
    const forked = sliced.map((m) => ({ ...m, sessionId: newId }));
    await writeFile(sessionFile, forked.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
    const now = nowIso();
    const last = forked[forked.length - 1];
    const meta: SessionMeta = {
      id: newId,
      kind: 'chat',
      runtime: live.meta.runtime,
      title: `${live.meta.title}（fork）`,
      cwd: live.meta.cwd,
      sessionFile,
      createdAt: now,
      lastActivityAt: now,
      preview: last ? previewOf(last) : '',
      pinned: false,
      starred: false,
      archived: false,
      model: live.meta.model,
      thinking: live.meta.thinking,
      approvalMode: live.meta.approvalMode ?? 'yolo',
      titleSource: 'user',
      ...(live.meta.projectId ? { projectId: live.meta.projectId } : {}),
    };
    await this.deps.meta.put(meta);
    this.deps.notify(newId);
    return this.toSession(meta);
  }

  async stopTask(id: string, taskId: string): Promise<void> {
    const live = await this.ensureLive(id);
    const task = live.tasks.getTask(taskId);
    if (!task) throw new OpError('not_found', `no background task ${taskId}`);
    if (live.client?.isAlive && live.acpSessionId) {
      try {
        await live.client.stopAsyncTask({ sessionId: live.acpSessionId, asyncTaskId: taskId });
      } catch {
        // Adapter may not support _session/async_task/stop; still mark stopped locally
      }
    }
    live.tasks.markStopped(taskId);
  }

  async taskTranscript(args: RpcArgs<'tasks.transcript'>): Promise<RpcResult<'tasks.transcript'>> {
    if (typeof args.runId !== 'string' || !Number.isInteger(args.step) || args.step < 0) {
      throw new OpError('bad_request', 'runId and step are required');
    }
    const live = await this.ensureLive(args.sessionId);
    const task = live.tasks.getTask(args.runId);
    if (!task) throw new OpError('not_found', `no background run ${args.runId}`);
    if (args.step !== 0) throw new OpError('not_found', `run ${args.runId} has no step ${args.step}`);
    if (!task.outputFile) return { messages: [], hasMore: false, state: task.state };
    let text = '';
    let truncated = false;
    try {
      const res = await readTaskOutputTail(task.outputFile);
      text = res.text;
      truncated = res.truncated;
    } catch {
      return { messages: [], hasMore: false, state: task.state };
    }
    if (!text.trim()) return { messages: [], hasMore: false, state: task.state };
    const fenced = `\`\`\`\n${text.replace(/```/g, '``\\`')}\n\`\`\``;
    const msg: Message = {
      id: `${args.runId}:0:out`,
      sessionId: live.meta.id,
      role: 'assistant',
      ts: task.endedAt ?? task.startedAt,
      status: 'complete',
      blocks: [{ type: 'text', text: fenced }],
    };
    return { messages: [msg], hasMore: truncated, state: task.state };
  }

  async waitIdle(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    if (this.isWorking(live)) await new Promise<void>((r) => live.idleWaiters.push(r));
    await live.chain;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const l of [...this.live.values()]) {
      l.disposed = true;
      l.aborted = true;
      this.clearAutonomousTimers(l);
      l.tasks.dispose();
      this.cancelAllPrompts(l, 'cancelled');
      await this.disposeClient(l);
      if (l.titleTask) await l.titleTask.catch(() => {});
      await l.chain;
      this.live.delete(l.meta.id);
    }
    if (this.mcpBridge) {
      await this.mcpBridge.close().catch(() => {});
      this.mcpBridge = null;
    }
  }

  // ---------------- internals ----------------

  private assertRuntimeAvailable(runtime: CliRuntime): void {
    const cfg = this.deps.config;
    const binMap: Record<CliRuntime, { bin: string; label: string }> = {
      claude: { bin: cfg.claudeBin ?? 'claude', label: 'Claude Code' },
      codex: { bin: cfg.codexBin ?? 'codex', label: 'Codex' },
      agy: { bin: cfg.agyBin ?? 'agy', label: 'Antigravity (agy)' },
      grok: { bin: cfg.grokBin ?? 'grok', label: 'Grok' },
    };
    const { bin, label } = binMap[runtime];
    if (!resolveCliBin(bin)) {
      throw new OpError('bad_request', `${label} CLI (${bin}) 未安装或不在 PATH 中`);
    }
  }

  private metaOf(id: string): SessionMeta {
    const m = this.deps.meta.get(id);
    if (!m) throw new OpError('not_found', `session ${id} not found`);
    return m;
  }

  private async ensureLive(id: string): Promise<AcpLive> {
    const existing = this.live.get(id);
    if (existing && !existing.disposed) return existing;
    const meta = this.metaOf(id);
    const messages: Message[] = [];
    if (meta.sessionFile && existsSync(meta.sessionFile)) {
      const raw = await readFile(meta.sessionFile, 'utf8').catch(() => '');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          messages.push(JSON.parse(line) as Message);
        } catch { /* ignore partial line */ }
      }
      const slimmed = await backfillHistoricalViewedImages(messages, meta.cwd, this.deps.blobs);
      if (slimmed) {
        const tmpFile = `${meta.sessionFile}.slim.${process.pid}`;
        await writeFile(tmpFile, messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8')
          .then(() => rename(tmpFile, meta.sessionFile))
          .catch(() => unlink(tmpFile).catch(() => {}));
      }
    }
    const live: AcpLive = {
      meta,
      messages,
      watchers: new Set(),
      enders: new Set(),
      log: new SyncLog(newEpoch()),
      queue: [],
      prompts: new Map(),
      sessionAllowedKinds: new Set(),
      tasks: null as unknown as AcpTaskTracker,
      client: null,
      bootingClient: null,
      clientRuntime: null,
      acpSessionId: null,
      launchSpec: null,
      supportsSteering: false,
      supportsLoadSession: false,
      thinkingConfigId: null,
      thinkingAllowed: [],
      idleTimer: null,
      running: false,
      heldForBackgroundSubagents: false,
      autonomousRunning: false,
      autonomousSawModelRequest: false,
      autonomousMsgStartCount: 0,
      autonomousStartupTimer: null,
      autonomousQuietTimer: null,
      pendingAutonomousWakeups: 0,
      steeredRedirect: false,
      drainingSteers: false,
      lastActiveTaskCount: 0,
      replayingLoad: false,
      aborted: false,
      lastError: undefined,
      liveMsg: null,
      pubMsg: null,
      liveSeq: 0,
      toolTracker: null,
      turnModel: undefined,
      persistedAssistantThisTurn: false,
      toolResultChain: Promise.resolve(),
      titleTries: 0,
      titleBusy: false,
      titleTask: null,
      chain: Promise.resolve(),
      idleWaiters: [],
      disposed: false,
    };
    live.tasks = new AcpTaskTracker((tasks) => {
      this.enqueue(live, async () => ({ type: 'tasks', tasks }), 'tasks');
      const activeCount = live.tasks.activeCount();
      if (activeCount !== live.lastActiveTaskCount) {
        live.lastActiveTaskCount = activeCount;
        this.sessionChanged(live.meta.id);
      }
      if (!live.running && !live.autonomousRunning && activeCount === 0) {
        this.scheduleIdleDispose(live);
      }
    });
    live.tasks.hydrateFromMessages(messages, {
      runtime: meta.runtime,
      cwd: meta.cwd,
      acpSessionId: meta.cliSessionIds?.claude?.id ?? meta.cliSessionId,
    });
    live.lastActiveTaskCount = live.tasks.activeCount();
    this.live.set(id, live);
    return live;
  }

  private clearIdleTimer(live: AcpLive): void {
    if (live.idleTimer) {
      clearTimeout(live.idleTimer);
      live.idleTimer = null;
    }
  }

  private clearAutonomousTimers(live: AcpLive): void {
    if (live.autonomousStartupTimer) {
      clearTimeout(live.autonomousStartupTimer);
      live.autonomousStartupTimer = null;
    }
    if (live.autonomousQuietTimer) {
      clearTimeout(live.autonomousQuietTimer);
      live.autonomousQuietTimer = null;
    }
  }

  private scheduleIdleDispose(live: AcpLive): void {
    this.clearIdleTimer(live);
    const ms = this.deps.config.idleDisposeMs;
    if (!ms || ms <= 0) return;
    live.idleTimer = setTimeout(() => {
      if (!live.running && !live.autonomousRunning && live.prompts.size === 0 && live.queue.length === 0 && !live.tasks.hasActive()) {
        void this.disposeClient(live);
      }
    }, ms);
    live.idleTimer.unref?.();
  }

  private async disposeClient(live: AcpLive): Promise<void> {
    this.clearIdleTimer(live);
    this.clearAutonomousTimers(live);
    const booting = live.bootingClient;
    const client = live.client;
    live.bootingClient = null;
    live.client = null;
    live.clientRuntime = null;
    live.acpSessionId = null;
    live.launchSpec = null;
    live.supportsSteering = false;
    live.supportsLoadSession = false;
    live.thinkingConfigId = null;
    live.thinkingAllowed = [];
    if (booting && booting !== client) await booting.close().catch(() => {});
    if (client) await client.close().catch(() => {});
  }

  private cancelAllPrompts(live: AcpLive, reason: 'cancelled' | 'timeout'): void {
    for (const [promptId, entry] of [...live.prompts]) {
      live.prompts.delete(promptId);
      this.enqueue(live, async () => ({ type: 'prompt.closed', promptId, reason }), 'prompt.closed');
      entry.resolve({ outcome: 'cancelled' });
    }
  }

  private insertIntoQueue(live: AcpLive, item: QueuedCliSend): void {
    if (item.delivery === 'steer') {
      const firstFollowUp = live.queue.findIndex((q) => q.delivery !== 'steer');
      if (firstFollowUp < 0) live.queue.push(item);
      else live.queue.splice(firstFollowUp, 0, item);
    } else {
      live.queue.push(item);
    }
  }

  private hasInFlightToolCall(live: AcpLive): boolean {
    if (!live.toolTracker) return false;
    return live.toolTracker.seenCalls.size > live.toolTracker.finishedCalls.size;
  }

  /**
   * Drains pending `steer` messages at a clean step boundary (either immediately when no tool call is in-flight,
   * or right after `onToolResult` finishes persisting the paired `assistant` + `tool` messages).
   * - While a tool is mid-execution, `steer` items stay in `live.queue` so the user can still edit or cancel them.
   * - Flushes any partial streaming `liveMsg` BEFORE persisting the steered user bubble so timeline order is exact.
   * - Supports both native `_session/steering` (`claude`, `codex`) and non-error mid-turn cancel-redirect (`agy`, `grok`).
   */
  private async tryDrainPendingSteers(live: AcpLive): Promise<number> {
    if (
      live.drainingSteers ||
      live.disposed ||
      live.aborted ||
      (!live.running && !live.autonomousRunning) ||
      !live.client?.isAlive ||
      !live.acpSessionId ||
      live.bootingClient ||
      this.hasInFlightToolCall(live)
    ) {
      return 0;
    }
    if (!live.queue.some((q) => q.delivery === 'steer')) return 0;

    live.drainingSteers = true;
    let drained = 0;
    try {
      const canExtensionSteer =
        live.launchSpec?.steerMode === 'extension' && live.supportsSteering;

      if (canExtensionSteer) {
        while (
          !live.disposed &&
          !live.aborted &&
          live.client?.isAlive &&
          live.acpSessionId &&
          !this.hasInFlightToolCall(live)
        ) {
          const nextSteer = live.queue.find((q) => q.delivery === 'steer');
          if (!nextSteer) break;

          const turnPrefix = (await this.deps.turnContextPrefix?.(live.meta).catch(() => undefined))?.trim() ?? '';
          // Re-verify the user didn't cancel/demote `nextSteer` or start a new tool call while awaiting prefix
          const stillIdx = live.queue.findIndex((q) => q.id === nextSteer.id && q.delivery === 'steer');
          if (
            stillIdx < 0 ||
            live.disposed ||
            live.aborted ||
            !live.client?.isAlive ||
            !live.acpSessionId ||
            this.hasInFlightToolCall(live)
          ) {
            break;
          }
          const latestItem = live.queue[stillIdx]!;
          const steerText = turnPrefix ? `${turnPrefix}\n\n${latestItem.promptText}` : latestItem.promptText;

          try {
            const res = await live.client.steer({
              sessionId: live.acpSessionId,
              prompt: [{ type: 'text', text: steerText }],
            });
            if (res?.outcome === 'injected' || res?.outcome === 'startedNewTurn') {
              const rmIdx = live.queue.findIndex((q) => q.id === latestItem.id);
              if (rmIdx >= 0) {
                live.queue.splice(rmIdx, 1);
                this.queueChanged(live);
              }
              if (live.heldForBackgroundSubagents) {
                live.heldForBackgroundSubagents = false;
              }
              // Flush any partial streaming assistant output BEFORE persisting the steered user bubble
              // so pre-interjection output stays above the user's message and post-interjection reply lands below.
              if (live.liveMsg && live.liveMsg.blocks.length > 0) {
                await this.flushLiveAssistant(live, 'complete');
              }
              await this.persistMessage(live, {
                id: `u_${randomId(8)}`,
                sessionId: live.meta.id,
                role: 'user',
                blocks: latestItem.blocks,
                ts: nowIso(),
                status: 'complete',
                clientMsgId: latestItem.id,
              });
              drained += 1;
              continue;
            }
          } catch {
            // Fall back to prompt-mode redirect if extension steer was declined
          }
          break;
        }
        return drained;
      }

      // Prompt-mode mid-turn redirect (`agy`, `grok`, or adapters without `_session/steering`):
      // Gracefully cancel the current generation step without raising an error banner, keeping the steered item
      // at the front of `live.queue` so `startTurn` / `finishAutonomousTurn` immediately launches it on the warm session.
      if (!live.steeredRedirect && live.client?.isAlive && live.acpSessionId) {
        live.steeredRedirect = true;
        live.heldForBackgroundSubagents = false;
        this.cancelAllPrompts(live, 'cancelled');
        live.client.cancel(live.acpSessionId);
      }
      return 0;
    } finally {
      live.drainingSteers = false;
    }
  }

  private queueItems(live: AcpLive): QueueItem[] {
    return live.queue.map((q) => ({
      id: q.id,
      text: q.text,
      delivery: q.delivery,
      attachments: q.attachments,
      createdAt: q.createdAt,
    }));
  }

  private queueChanged(live: AcpLive): void {
    this.enqueue(live, async () => ({ type: 'queue', items: this.queueItems(live) }), 'queue');
  }

  private sessionChanged(id: string): void {
    const live = this.live.get(id);
    if (live) {
      this.enqueue(live, async () => {
        const m = this.deps.meta.get(id);
        if (!m) return null;
        return { type: 'session.updated', session: this.toSession(m) };
      }, 'session.updated');
    } else {
      this.deps.notify(id);
    }
  }

  private async retitle(id: string, title: string, source: TitleSource): Promise<string | null> {
    const cur = this.deps.meta.get(id);
    if (!cur) return '会话不存在';
    if (!canRetitle(cur.titleSource, source)) return '用户手动设置过标题，保持不变';
    if (cur.title === title && cur.titleSource === source) return null;
    await this.deps.meta.patch(id, { title, titleSource: source });
    const live = this.live.get(id);
    if (live) live.meta = this.metaOf(id);
    this.sessionChanged(id);
    return null;
  }

  private async generateTitleViaCli(
    runtime: CliRuntime,
    model: string | undefined,
    firstUser: string,
    firstReply: string,
  ): Promise<string> {
    const spec = buildAcpLaunchSpec(runtime, this.deps.config, { model });
    let collected = '';
    const client = new AcpClient({
      command: spec.command,
      args: spec.args,
      cwd: tmpdir(),
      env: spec.env,
      callbacks: {
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk') {
            const text = (u.content as { text?: unknown } | undefined)?.text;
            if (typeof text === 'string') collected += text;
          }
        },
      },
    });
    const timer = setTimeout(() => {
      void client.close().catch(() => {});
    }, 25_000);
    timer.unref?.();
    try {
      const init = await client.initialize();
      const s = await client.newSession({
        cwd: tmpdir(),
        mcpServers: [],
        _meta: spec.sessionMeta?.(init),
      });
      if (model) {
        await this.applyModelToClient(client, s.sessionId, model);
      }
      await client.prompt({
        sessionId: s.sessionId,
        prompt: [
          {
            type: 'text',
            text: `${AUTO_TITLE_SYSTEM}\n\n${autoTitlePrompt(firstUser, firstReply)}`,
          },
        ],
      });
      return cleanTitle(collected);
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
      await client.close().catch(() => {});
    }
  }

  private async maybeAutoTitle(live: AcpLive): Promise<void> {
    if (
      !this.deps.config.autoTitle ||
      live.titleBusy ||
      live.titleTries >= ACP_AUTO_TITLE_TRIES ||
      live.disposed
    ) {
      return;
    }
    if (!wantsAutoTitle(this.deps.meta.get(live.meta.id)?.titleSource)) return;

    const firstUserMsg = live.messages.find((m) => m.role === 'user');
    const firstUser =
      firstUserMsg?.blocks
        .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n') ?? '';
    const firstReply =
      live.messages
        .filter((m) => m.role === 'assistant')
        .map((m) =>
          m.blocks
            .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n'),
        )
        .find((t) => t.trim()) ?? '';

    if (!firstUser.trim()) return;

    live.titleTries += 1;
    live.titleBusy = true;
    try {
      let title = '';
      if (this.deps.models) {
        title = await completeAutoTitle(this.deps.models, firstUser, firstReply, {
          sessionId: live.meta.id,
          tryNum: live.titleTries,
          maxTries: ACP_AUTO_TITLE_TRIES,
        });
      }
      if (!title && isCliRuntime(live.meta.runtime)) {
        title = await this.generateTitleViaCli(
          live.meta.runtime,
          live.meta.model,
          firstUser,
          firstReply,
        );
      }
      if (!title || this.closed || live.disposed) return;
      live.titleTries = ACP_AUTO_TITLE_TRIES;
      if (wantsAutoTitle(this.deps.meta.get(live.meta.id)?.titleSource)) {
        await this.retitle(live.meta.id, title, 'auto');
      }
    } finally {
      live.titleBusy = false;
    }
  }

  toSession(m: SessionMeta): Session {
    const live = this.live.get(m.id);
    const s: Session = {
      id: m.id,
      workerId: this.deps.workerId,
      kind: m.kind,
      runtime: m.runtime,
      title: m.title,
      cwd: m.cwd,
      status: this.statusOf(m.id),
      createdAt: m.createdAt,
      lastActivityAt: m.lastActivityAt,
      preview: m.preview,
      pinned: m.pinned,
      starred: m.starred,
      archived: m.archived,
      model: m.model,
      thinking: m.thinking,
      approvalMode: m.approvalMode ?? 'yolo',
      promptCount: live?.prompts.size ?? 0,
      taskCount: live ? live.tasks.activeCount() : 0,
    };
    if (m.projectId) s.projectId = m.projectId;
    if (m.parentSessionId) s.parentSessionId = m.parentSessionId;
    if (m.parentWorkerId) s.parentWorkerId = m.parentWorkerId;
    if (m.linkName) s.linkName = m.linkName;
    if (m.recap) s.recap = m.recap;
    if (m.gitBranch) s.gitBranch = m.gitBranch;
    if (m.isDot) s.isDot = true;
    return s;
  }

  private enqueue(live: AcpLive, produce: () => Promise<Uncursored | null>, label = 'event'): void {
    live.chain = live.chain.then(async () => {
      const ev = await produce();
      if (!ev) return;
      const out = live.log.append(ev);
      for (const w of live.watchers) w(out);
      if (ev.type === 'session.updated') this.deps.notify(live.meta.id);
    }).catch((err: unknown) => console.warn(`[nopear/acp] publish failed (${live.meta.id}): lost ${label}: ${(err as Error)?.message ?? err}`));
  }

  private runExclusive(live: AcpLive, fn: () => Promise<void>): Promise<void> {
    const p = live.chain.then(fn);
    live.chain = p.catch(() => {});
    return p;
  }

  private async persistMessage(live: AcpLive, msg: Message, replaces?: string): Promise<void> {
    live.messages.push(msg);
    if (live.meta.sessionFile) {
      await mkdir(this.deps.config.sessionsDir, { recursive: true });
      await appendFile(live.meta.sessionFile, `${JSON.stringify(msg)}\n`, 'utf8');
    }
    const preview = previewOf(msg);
    const patch: Partial<SessionMeta> = {};
    if (msg.role === 'user') patch.lastActivityAt = msg.ts;
    if (preview && msg.role !== 'tool') patch.preview = preview;
    if (Object.keys(patch).length > 0) {
      await this.deps.meta.patch(live.meta.id, patch);
      live.meta = this.metaOf(live.meta.id);
    }
    this.enqueue(live, async () => {
      if (msg.role === 'assistant' && (!replaces || live.pubMsg?.id === replaces)) live.pubMsg = null;
      return replaces ? { type: 'message.upsert', message: msg, replaces } : { type: 'message.upsert', message: msg };
    }, `message.upsert(${msg.role})`);
    if (msg.role === 'user') this.sessionChanged(live.meta.id);
  }

  private ensureLiveAssistant(live: AcpLive): Message {
    if (!live.liveMsg) {
      live.liveMsg = {
        id: `live:${++live.liveSeq}`,
        sessionId: live.meta.id,
        role: 'assistant',
        blocks: [],
        ts: nowIso(),
        status: 'streaming',
        runtime: live.meta.runtime,
        model: live.turnModel ?? live.meta.model,
      };
      const snap = structuredClone(live.liveMsg);
      this.enqueue(live, async () => {
        live.pubMsg = structuredClone(snap);
        return { type: 'message.upsert', message: snap };
      }, 'message.upsert(live)');
    }
    return live.liveMsg;
  }

  private async flushDetachedAssistant(
    live: AcpLive,
    lm: Message,
    status: 'complete' | 'error' = 'complete',
    errorText?: string,
  ): Promise<void> {
    const cloned = structuredClone(lm);
    const blocks = await materializeLocalMarkdownImages(cloned.blocks, live.meta.cwd, this.deps.blobs);
    const finalMsg: Message = {
      ...cloned,
      blocks,
      id: `a_${randomId(8)}`,
      ts: nowIso(),
      status,
      runtime: live.meta.runtime,
      model: live.turnModel ?? live.meta.model,
      ...(errorText ? { errorText } : {}),
    };
    live.persistedAssistantThisTurn = true;
    await this.persistMessage(live, finalMsg, lm.id);
  }

  private async flushLiveAssistant(live: AcpLive, status: 'complete' | 'error' = 'complete', errorText?: string): Promise<void> {
    const lm = live.liveMsg;
    if (!lm) return;
    live.liveMsg = null;
    await this.flushDetachedAssistant(live, lm, status, errorText);
  }

  private async applyModelToClient(client: AcpClient, sessionId: string, model: string): Promise<void> {
    if (!model || model === 'default' || model === 'auto') return;
    try {
      await client.setConfigOption({ sessionId, configId: 'model', value: model });
    } catch {
      try {
        await client.setModel({ sessionId, modelId: model });
      } catch {
        // Ignore if adapter doesn't support live model switch or uses default
      }
    }
  }

  private async applyApprovalModeToClient(live: AcpLive, mode: ApprovalMode): Promise<void> {
    if (!live.client?.isAlive || !live.acpSessionId || !live.clientRuntime) return;
    const modeMap: Record<CliRuntime, Record<ApprovalMode, string>> = {
      claude: { yolo: 'bypassPermissions', autoEdits: 'acceptEdits', ask: 'default', plan: 'plan' },
      codex: { yolo: 'agent-full-access', autoEdits: 'agent', ask: 'workspace-write', plan: 'read-only' },
      agy: { yolo: 'auto', autoEdits: 'accept-edits', ask: 'default', plan: 'plan' },
      grok: { yolo: 'auto', autoEdits: 'auto', ask: 'default', plan: 'plan' },
    };
    const modeId = modeMap[live.clientRuntime][mode];
    if (!modeId) return;
    try {
      await live.client.setMode({ sessionId: live.acpSessionId, modeId });
    } catch {
      try {
        await live.client.setConfigOption({ sessionId: live.acpSessionId, configId: 'mode', value: modeId });
      } catch {
        // Ignore if adapter doesn't support this mode ID
      }
    }
  }

  private async applyThinkingToClient(live: AcpLive, thinking: string): Promise<void> {
    if (!live.client?.isAlive || !live.acpSessionId || !live.thinkingConfigId) return;
    const allowed = live.thinkingAllowed;
    let value = thinking;
    if (allowed.length > 0 && !allowed.includes(value)) {
      if (value === 'off' || value === 'minimal') value = allowed.includes('low') ? 'low' : allowed[0]!;
      else if (value === 'max') value = allowed.includes('xhigh') ? 'xhigh' : allowed.includes('high') ? 'high' : allowed[allowed.length - 1]!;
      else if (value === 'xhigh') value = allowed.includes('high') ? 'high' : allowed[allowed.length - 1]!;
      else value = allowed[0]!;
    }
    try {
      await live.client.setConfigOption({ sessionId: live.acpSessionId, configId: live.thinkingConfigId, value });
    } catch {
      // Ignore if adapter rejects this thinking level for the current model
    }
  }

  private async ensureMcpBridge(): Promise<LocalMcpBridge | null> {
    if (this.mcpBridge) return this.mcpBridge;
    if (!this.mcpBridgeStarting) {
      this.mcpBridgeStarting = (async () => {
        try {
          const bridge = new LocalMcpBridge(
            this.deps.callTool,
            this.deps.extraTools,
            (sessionId) => [
              ...(this.deps.sessionTools?.(sessionId) ?? []),
              createSessionRenameTool({
                rename: (t) => (sessionId ? this.retitle(sessionId, t, 'agent') : Promise.resolve('未知会话')),
              }),
            ],
          );
          await bridge.start();
          this.mcpBridge = bridge;
          return bridge;
        } catch (err) {
          console.warn(`[nopear/acp] failed to start local MCP bridge: ${(err as Error)?.message ?? err}`);
          return null;
        } finally {
          this.mcpBridgeStarting = null;
        }
      })();
    }
    return this.mcpBridgeStarting;
  }

  private async readExtraMcpServers(): Promise<AcpMcpServerSpec[]> {
    const file = join(this.deps.config.home, 'mcp.json');
    if (!existsSync(file)) return [];
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as {
        mcpServers?: Record<
          string,
          {
            url?: string;
            serverUrl?: string;
            headers?: Record<string, string>;
            includeTools?: string[];
            excludeTools?: string[];
          }
        >;
      };
      const out: AcpMcpServerSpec[] = [];
      for (const [name, cfg] of Object.entries(raw.mcpServers ?? {})) {
        const url = cfg?.url || cfg?.serverUrl;
        if (!name || !url || !/^https?:\/\//i.test(url)) continue;
        const headerEntries = Object.entries(cfg.headers ?? {}).filter(([, v]) => typeof v === 'string');
        const includeTools = Array.isArray(cfg.includeTools)
          ? cfg.includeTools.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : [];
        const excludeTools = Array.isArray(cfg.excludeTools)
          ? cfg.excludeTools.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : [];

        if (includeTools.length > 0 || excludeTools.length > 0) {
          const bridge = await this.ensureMcpBridge();
          if (bridge) {
            out.push(
              bridge.registerProxy({
                name,
                url,
                headers: Object.fromEntries(headerEntries),
                includeTools: includeTools.length > 0 ? includeTools : undefined,
                excludeTools: excludeTools.length > 0 ? excludeTools : undefined,
              }),
            );
            continue;
          }
        }

        const headers = headerEntries.map(([k, v]) => ({ name: k, value: v }));
        out.push({ name, type: 'http', url, headers });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async mcpServersFor(sessionId: string): Promise<AcpMcpServerSpec[]> {
    const servers: AcpMcpServerSpec[] = [];
    const bridge = await this.ensureMcpBridge();
    if (bridge) servers.push(bridge.specForSession(sessionId));
    const extra = await this.readExtraMcpServers();
    for (const s of extra) {
      if (!servers.some((x) => x.name === s.name)) servers.push(s);
    }
    return servers;
  }

  /**
   * Ensure a live ACP client + session is ready for `live.meta.runtime`.
   * Returns an optional context prefix to prepend to the user prompt (for mid-session agent handoff or project memory).
   */
  private async ensureAcpSession(
    live: AcpLive,
    priorMessages: readonly Message[],
  ): Promise<{ client: AcpClient; sessionId: string; contextPrefix: string }> {
    const runtime = live.meta.runtime as CliRuntime;
    const savedRef: CliSessionRef | undefined = live.meta.cliSessionIds?.[runtime];

    if (live.aborted) throw new Error('aborted');

    // Fast path: client already alive for this runtime
    if (live.client?.isAlive && live.clientRuntime === runtime && live.acpSessionId) {
      return { client: live.client, sessionId: live.acpSessionId, contextPrefix: '' };
    }

    await this.disposeClient(live);
    if (live.aborted) throw new Error('aborted');

    await this.deps.prepareSessionContext?.(live.meta).catch(() => {});
    const baseMemory = this.deps.systemPromptAppend?.(live.meta)?.trim() ?? '';
    const hasBrowserTool = Boolean(
      this.deps.extraTools?.some((t) => t.name === 'browser') ||
      this.deps.sessionTools?.(live.meta.id).some((t) => t.name === 'browser'),
    );
    const browserGuidance = hasBrowserTool
      ? [
          '# NoPear 客户端浏览器工具（已启用）',
          '当前会话已通过 `nopear` MCP 启用了 `browser` 浏览器操作工具（支持 `navigate`、`snapshot`、`click`、`fill`、`type`、`press`、`scroll`、`evaluate`、`screenshot`、`tabs`、`select_tab` 等动作），直接操纵用户本地 NoPear 客户端右侧的 `BrowserPane`（使用用户本机真实网络出口与持久化登录态，不会在远程开发机无头打开）。',
          '- **严禁**告诉用户“尚未开启浏览器工具”或提示用户输入 `/browser`（NoPear 无需 `/browser` 命令，直接调用 `browser` 工具即可）。',
          '- 若需要打开多个页面，可在 `navigate` 时传 `newTab: true`，并用 `tabs` / `select_tab` 切换。',
          '- 若目标网页需要用户手动登录或过验证码：直接调用 `browser`（`action: "navigate", url: "..."`），客户端右侧会自动弹出该页面供用户直接登录；也可在回复中附上 `[👉 点击聚焦内置浏览器](#nopear-browser)`，用户说登录完成后再调用 `browser`（`action: "snapshot"` 或 `"tabs"`）继续操作。',
        ].join('\n')
      : '';
    const hasDesignTool = Boolean(
      this.deps.extraTools?.some((t) => t.name === 'design_canvas') ||
      this.deps.sessionTools?.(live.meta.id).some((t) => t.name === 'design_canvas'),
    );
    const designGuidance = hasDesignTool ? DESIGN_CANVAS_SYSTEM_GUIDE : '';
    const linkedGuidance = this.deps.callTool ? LINKED_SESSIONS_SYSTEM_GUIDE : '';
    const sharedMemory = [baseMemory, browserGuidance, designGuidance, linkedGuidance].filter(Boolean).join('\n\n');
    const mcpServers = await this.mcpServersFor(live.meta.id);

    const spec = buildAcpLaunchSpec(runtime, this.deps.config, {
      systemPromptAppend: sharedMemory || undefined,
      model: live.meta.model,
    });

    const client = new AcpClient({
      command: spec.command,
      args: spec.args,
      cwd: live.meta.cwd,
      env: spec.env,
      callbacks: {
        onUpdate: (update) => this.handleSessionUpdate(live, update),
        onNotification: (method, params) => this.handleClientNotification(live, method, params),
        onPermissionRequest: (req) => this.handlePermissionRequest(live, req),
        onExit: () => {
          if (live.bootingClient === client) live.bootingClient = null;
          if (live.client === client) {
            live.client = null;
            live.acpSessionId = null;
            if (live.autonomousRunning && !live.running) {
              void this.finishAutonomousTurn(live);
            }
          }
        },
      },
    });
    live.bootingClient = client;

    const init = await client.initialize();
    const supportsLoad = Boolean(init.agentCapabilities?.loadSession);
    const sessionCaps = (init.agentCapabilities as { sessionCapabilities?: { resume?: unknown } } | undefined)?.sessionCapabilities;
    const supportsResume = Boolean(sessionCaps?.resume);
    const steeringMeta = init._meta?.steering as { supported?: boolean } | undefined;
    const supportsSteering = Boolean(steeringMeta?.supported);

    let acpSessionId: string;
    let resumed = false;
    let sessionResp: Awaited<ReturnType<AcpClient['newSession']>> | null = null;

    if (savedRef?.id && (supportsResume || supportsLoad)) {
      try {
        live.replayingLoad = true;
        try {
          const loadParams = {
            sessionId: savedRef.id,
            cwd: live.meta.cwd,
            mcpServers,
            _meta: spec.sessionMeta?.(init),
          };
          if (supportsResume) {
            try {
              sessionResp = await client.resumeSession(loadParams);
            } catch {
              if (!supportsLoad) throw new Error('resumeSession failed');
              sessionResp = await client.loadSession(loadParams);
            }
          } else {
            sessionResp = await client.loadSession(loadParams);
          }
        } finally {
          live.replayingLoad = false;
        }
        acpSessionId = savedRef.id;
        resumed = true;
      } catch {
        // External session expired or missing; start fresh and hand off full history below
        resumed = false;
        const created = await client.newSession({
          cwd: live.meta.cwd,
          mcpServers,
          _meta: spec.sessionMeta?.(init),
        });
        sessionResp = created;
        acpSessionId = created.sessionId;
      }
    } else {
      const created = await client.newSession({
        cwd: live.meta.cwd,
        mcpServers,
        _meta: spec.sessionMeta?.(init),
      });
      sessionResp = created;
      acpSessionId = created.sessionId;
    }

    const modelOpt = sessionResp?.configOptions?.find((c) => c.id === 'model');
    if (modelOpt?.options?.length) {
      recordDiscoveredModels(
        runtime,
        modelOpt.options.map((o) => ({ id: o.value, name: o.name || o.value, reasoning: true })),
      );
    } else if (sessionResp?.models?.availableModels?.length) {
      recordDiscoveredModels(
        runtime,
        sessionResp.models.availableModels.map((m) => ({ id: m.modelId, name: m.name || m.modelId, reasoning: true })),
      );
    }

    const thinkingOpt = sessionResp?.configOptions?.find(
      (c) => c.id === 'thought_level' || c.id === 'effort' || c.id === 'reasoning_effort',
    );
    live.thinkingConfigId = thinkingOpt?.id ?? null;
    live.thinkingAllowed = (thinkingOpt?.options ?? []).map((o) => o.value).filter(Boolean);

    if (live.meta.model) {
      await this.applyModelToClient(client, acpSessionId, live.meta.model);
    }
    if (!resumed && spec.initialMode) {
      try {
        await client.setMode({ sessionId: acpSessionId, modeId: spec.initialMode });
      } catch {
        // Ignore if adapter doesn't accept this mode ID
      }
    }

    if (live.bootingClient === client) live.bootingClient = null;
    if (live.aborted) {
      await client.close().catch(() => {});
      throw new Error('aborted');
    }
    live.client = client;
    live.clientRuntime = runtime;
    live.acpSessionId = acpSessionId;
    live.launchSpec = spec;
    live.supportsSteering = supportsSteering;
    live.supportsLoadSession = supportsLoad;

    if (live.meta.thinking && live.thinkingConfigId) {
      await this.applyThinkingToClient(live, live.meta.thinking);
    }
    await this.applyApprovalModeToClient(live, live.meta.approvalMode ?? 'yolo');

    // Persist external session ID
    const nextIds: Partial<Record<AgentRuntime, CliSessionRef>> = {
      ...(live.meta.cliSessionIds ?? {}),
      [runtime]: { id: acpSessionId, ...(resumed && savedRef?.lastSyncedMsgId ? { lastSyncedMsgId: savedRef.lastSyncedMsgId } : {}) },
    };
    await this.deps.meta.patch(live.meta.id, { cliSessionId: acpSessionId, cliSessionIds: nextIds });
    live.meta = this.metaOf(live.meta.id);

    // Build context prefix:
    // 1. Shared memory fallback when runtime does not accept systemPromptAppend in session/new._meta
    // 2. Cross-agent handoff (full history if new session with prior turns; delta if resumed after another agent ran)
    const prefixes: string[] = [];
    if (sharedMemory && !resumed && !spec.sessionMeta?.(init)) {
      prefixes.push(sharedMemory);
    } else if (
      resumed &&
      !spec.sessionMeta?.(init) &&
      isDotSession({ isDot: live.meta.isDot, title: live.meta.title })
    ) {
      // Runtimes without native `sessionMeta` systemPrompt injection (`codex`, `agy`, `grok`) lose dynamic
      // system prompt appendices across `session/load` resume (or when a normal session is promoted to War Room).
      // Re-anchor the War Room charter once per resumed ACP client instance so it never reverts to solo coding mode.
      prefixes.push(DOT_WAR_ROOM_SYSTEM_PROMPT);
    }
    if (priorMessages.length > 0) {
      const handoff = formatHandoffContext(priorMessages, {
        sinceMsgId: resumed ? savedRef?.lastSyncedMsgId : undefined,
      });
      if (handoff) prefixes.push(handoff);
    }

    return { client, sessionId: acpSessionId, contextPrefix: prefixes.join('\n\n') };
  }

  private armAutonomousQuietTimer(live: AcpLive, ms = AUTONOMOUS_QUIET_FALLBACK_MS): void {
    if (live.autonomousQuietTimer) {
      clearTimeout(live.autonomousQuietTimer);
      live.autonomousQuietTimer = null;
    }
    live.autonomousQuietTimer = setTimeout(() => {
      live.autonomousQuietTimer = null;
      if (!live.autonomousRunning || live.running || live.disposed) return;
      // Do not settle mid-tool execution if a tool call is still awaiting its result or user prompt
      if (live.prompts.size > 0) {
        this.armAutonomousQuietTimer(live, ms);
        return;
      }
      if (live.toolTracker && live.toolTracker.seenCalls.size > live.toolTracker.finishedCalls.size) {
        this.armAutonomousQuietTimer(live, ms);
        return;
      }
      void this.finishAutonomousTurn(live);
    }, ms);
    live.autonomousQuietTimer.unref?.();
  }

  private beginAutonomousTurn(live: AcpLive, opts: { startupFallbackMs?: number } = {}): void {
    if (this.closed || live.disposed || live.running || live.autonomousRunning) return;
    this.clearIdleTimer(live);
    this.clearAutonomousTimers(live);
    live.autonomousRunning = true;
    live.autonomousSawModelRequest = false;
    live.autonomousMsgStartCount = live.messages.length;
    try {
      this.deps.onTurnStart?.(live.meta);
    } catch {
      // ignore hook error
    }
    live.aborted = false;
    live.lastError = undefined;
    live.persistedAssistantThisTurn = false;
    live.turnModel = live.meta.model;
    live.toolTracker = createAcpToolTracker();

    if (opts.startupFallbackMs && opts.startupFallbackMs > 0) {
      live.autonomousStartupTimer = setTimeout(() => {
        live.autonomousStartupTimer = null;
        if (live.autonomousRunning && !live.running && !live.autonomousSawModelRequest && !live.liveMsg) {
          void this.finishAutonomousTurn(live);
        }
      }, opts.startupFallbackMs);
      live.autonomousStartupTimer.unref?.();
    } else {
      this.armAutonomousQuietTimer(live);
    }

    this.sessionChanged(live.meta.id);
  }

  private async finishAutonomousTurn(live: AcpLive, errorText?: string): Promise<void> {
    if (!live.autonomousRunning || live.running) return;
    this.clearAutonomousTimers(live);
    live.autonomousRunning = false;
    live.autonomousSawModelRequest = false;

    const wasSteeredRedirect = live.steeredRedirect;
    live.steeredRedirect = false;

    await live.toolResultChain;

    if (!wasSteeredRedirect && (live.aborted || errorText)) {
      const errMsg = live.aborted ? '已中断' : errorText;
      if (!live.aborted && errMsg) live.lastError = errMsg.slice(0, 600);
      if (live.liveMsg && live.liveMsg.blocks.length > 0) {
        await this.flushLiveAssistant(live, 'error', errMsg);
      } else if (!live.aborted && errMsg) {
        await this.persistMessage(live, {
          id: `a_${randomId(8)}`,
          sessionId: live.meta.id,
          role: 'assistant',
          blocks: [],
          ts: nowIso(),
          status: 'error',
          errorText: live.lastError,
          runtime: live.meta.runtime,
          model: live.turnModel ?? live.meta.model,
        });
      } else {
        this.dropOrphanLive(live);
      }
      if (live.aborted) live.lastError = undefined;
    } else if (live.liveMsg && live.liveMsg.blocks.length > 0) {
      await this.flushLiveAssistant(live, 'complete');
    } else {
      this.dropOrphanLive(live);
    }

    const runtime = live.meta.runtime as CliRuntime;
    const autoTurnOutcome = this.summarizeSliceForTurnEnd(live.messages, live.autonomousMsgStartCount);
    void Promise.resolve(
      this.deps.onTurnEnd?.(live.meta, {
        aborted: Boolean(live.aborted || errorText),
        hadToolCalls: autoTurnOutcome.hadToolCalls,
        lastAssistantText: autoTurnOutcome.lastAssistantText,
      }),
    ).catch(() => {});
    const lastMsg = live.messages[live.messages.length - 1];
    if (lastMsg && live.acpSessionId) {
      const nextIds: Partial<Record<AgentRuntime, CliSessionRef>> = {
        ...(live.meta.cliSessionIds ?? {}),
        [runtime]: { id: live.acpSessionId, lastSyncedMsgId: lastMsg.id },
      };
      await this.deps.meta.patch(live.meta.id, { cliSessionIds: nextIds });
      live.meta = this.metaOf(live.meta.id);
    }

    this.cancelAllPrompts(live, 'cancelled');
    live.toolTracker = null;
    this.sessionChanged(live.meta.id);

    if (!this.closed && !live.disposed && !live.aborted && live.queue.length > 0) {
      const next = live.queue.shift()!;
      this.queueChanged(live);
      void this.startTurn(live, next);
      return;
    }

    if (
      !this.closed &&
      !live.disposed &&
      !live.aborted &&
      live.pendingAutonomousWakeups > 0 &&
      live.client?.isAlive
    ) {
      this.beginAutonomousTurn(live, { startupFallbackMs: AUTONOMOUS_STARTUP_FALLBACK_MS });
      return;
    }

    this.scheduleIdleDispose(live);
    const waiters = live.idleWaiters.splice(0);
    for (const w of waiters) w();
  }

  private handleClientNotification(
    live: AcpLive,
    method: string,
    params: Record<string, unknown> | undefined,
  ): void {
    if (live.replayingLoad || live.disposed || method !== '_claude/sdkMessage') return;
    const rawMsg = params?.message;
    const message =
      rawMsg && typeof rawMsg === 'object' && !Array.isArray(rawMsg)
        ? (rawMsg as Record<string, unknown>)
        : params && typeof params.type === 'string'
          ? params
          : null;
    if (!message) return;

    const completed = live.tasks.observeClaudeSdkMessage(message);
    if (completed) {
      // Do NOT spam `live.messages` with `role: 'system'` cards on every background task completion —
      // `live.tasks` updates the inline `BackgroundTasksBar` above the Composer in real time, and Claude's
      // autonomous follow-up turn delivers the natural-language synthesis right below.
      if (completed.state === 'complete' || completed.state === 'failed') {
        live.pendingAutonomousWakeups += 1;
        if (!live.running && !live.autonomousRunning) {
          this.beginAutonomousTurn(live, { startupFallbackMs: AUTONOMOUS_STARTUP_FALLBACK_MS });
        } else if (live.running && live.heldForBackgroundSubagents) {
          live.heldForBackgroundSubagents = false;
          this.sessionChanged(live.meta.id);
        }
      }
      return;
    }

    if (message.type === 'system' && message.subtype === 'status' && message.status === 'requesting') {
      if (live.autonomousRunning) {
        live.autonomousSawModelRequest = true;
        if (live.autonomousStartupTimer) {
          clearTimeout(live.autonomousStartupTimer);
          live.autonomousStartupTimer = null;
        }
        this.armAutonomousQuietTimer(live);
      } else if (!live.running && live.queue.length === 0) {
        // Scheduled wakeup (`/loop`, `ScheduleWakeup`, `Monitor`) initiating a model turn without a prompt
        this.beginAutonomousTurn(live);
        live.autonomousSawModelRequest = true;
      }
      return;
    }

    if (message.type === 'system' && message.subtype === 'session_state_changed' && message.state === 'idle') {
      live.pendingAutonomousWakeups = 0;
      if (live.autonomousRunning && !live.running && (live.autonomousSawModelRequest || live.liveMsg !== null)) {
        // Brief grace so the accompanying `result` frame (if queued right ahead/behind) settles first
        this.armAutonomousQuietTimer(live, 250);
      }
      return;
    }

    if (message.type === 'result') {
      const numTurns = typeof message.num_turns === 'number' ? message.num_turns : undefined;
      const isError = message.is_error === true;
      // Placeholder result (`num_turns: 0`) precedes the autonomous follow-up that answers it; keep turn open
      if (message.origin != null && numTurns === 0 && !isError) {
        return;
      }
      if (live.pendingAutonomousWakeups > 0 && (live.autonomousRunning || message.origin != null)) {
        live.pendingAutonomousWakeups -= 1;
      }
      const errDetail =
        isError && typeof message.result === 'string' && message.result.trim()
          ? message.result.trim()
          : isError
            ? '后台任务唤醒回合执行失败'
            : undefined;

      if (live.autonomousRunning && !live.running) {
        void this.finishAutonomousTurn(live, errDetail);
        return;
      }

      // While `claude-agent-acp` holds `client.prompt()` open (`Turn.deferredSettle`) waiting for background
      // subagents to finish, flush the completed foreground turn message immediately and mark the session idle
      // (with `taskCount > 0`) so the user gets immediate completion feedback and can continue chatting.
      if (live.running && live.tasks.hasActiveSubagent()) {
        const priorLive = live.liveMsg && live.liveMsg.blocks.length > 0 ? live.liveMsg : null;
        if (priorLive) live.liveMsg = null;
        live.toolResultChain = live.toolResultChain
          .then(async () => {
            if (!live.running || live.disposed) return;
            if (priorLive) {
              await this.flushDetachedAssistant(live, priorLive, isError ? 'error' : 'complete', errDetail);
            }
            if (live.running && live.tasks.hasActiveSubagent() && !live.heldForBackgroundSubagents) {
              live.heldForBackgroundSubagents = true;
              this.sessionChanged(live.meta.id);
            }
          })
          .catch(() => {});
      }
    }
  }

  private handleSessionUpdate(live: AcpLive, update: Parameters<typeof handleAcpUpdate>[0]): void {
    if (!live.replayingLoad && live.tasks.observeAcpUpdate(update)) return;
    if (live.replayingLoad) return;

    const updateKind = update.sessionUpdate ?? update.type;
    const isContentOrToolUpdate =
      updateKind === 'agent_message_chunk' ||
      updateKind === 'agent_thought_chunk' ||
      updateKind === 'tool_call' ||
      updateKind === 'tool_call_update';

    if (!live.running) {
      // Never allow late trailing `session/update` notifications from an interrupted turn to resurrect
      // a phantom `autonomousRunning` turn (which would wipe `live.aborted` and stick the UI in `running`).
      if (live.aborted) return;
      if (!isContentOrToolUpdate) return;
      if (!live.autonomousRunning) {
        // Do NOT gate on `live.tasks.hasActive()` here: when the final background task completes, `hasActive()`
        // flips to `false` BEFORE the agent streams its autonomous `<task-notification>` wakeup reply!
        this.beginAutonomousTurn(live);
      }
      live.autonomousSawModelRequest = true;
      if (live.autonomousStartupTimer) {
        clearTimeout(live.autonomousStartupTimer);
        live.autonomousStartupTimer = null;
      }
      this.armAutonomousQuietTimer(live);
    } else if (live.aborted) {
      return;
    } else if (live.heldForBackgroundSubagents && isContentOrToolUpdate) {
      live.heldForBackgroundSubagents = false;
      this.sessionChanged(live.meta.id);
    }

    if ((!live.running && !live.autonomousRunning) || !live.toolTracker) return;
    handleAcpUpdate(update, {
      onDelta: (kind, text) => {
        if (kind === 'text') live.tasks.observeText(text);
        const lm = this.ensureLiveAssistant(live);
        const lastIdx = lm.blocks.length - 1;
        const lastBlock = lastIdx >= 0 ? lm.blocks[lastIdx] : undefined;
        const idx = lastBlock && lastBlock.type === kind ? lastIdx : lm.blocks.length;
        if (lastBlock && lastBlock.type === kind) {
          (lastBlock as { text: string }).text += text;
        } else {
          lm.blocks.push({ type: kind, text } as Block);
        }
        const messageId = lm.id;
        this.enqueue(live, async () => {
          if (live.pubMsg?.id === messageId) {
            const cur = live.pubMsg.blocks[idx];
            if (cur && cur.type === kind) (cur as { text: string }).text += text;
            else live.pubMsg.blocks[idx] = { type: kind, text } as Block;
          }
          return { type: 'message.delta', messageId, index: idx, kind, text };
        }, 'message.delta');
      },
      onToolCall: (id, name, input) => {
        live.tasks.observeToolCall(id, name, input);
        const lm = this.ensureLiveAssistant(live);
        lm.blocks.push({ type: 'tool_call', id, name, input });
        const snap = structuredClone(lm);
        this.enqueue(live, async () => {
          live.pubMsg = structuredClone(snap);
          return { type: 'message.upsert', message: snap };
        }, 'message.upsert(tool_call)');
      },
      onToolProgress: (toolCallId, text) => {
        const trimmed = text.length > TOOL_PROGRESS_MAX_CHARS ? text.slice(-TOOL_PROGRESS_MAX_CHARS) : text;
        this.enqueue(live, async () => ({ type: 'tool.progress', toolCallId, text: trimmed }), 'tool.progress');
      },
      onToolResult: (toolCallId, toolName, text, isError, images) => {
        live.tasks.observeToolResult(toolCallId, toolName, text, nowIso());
        const priorLive = live.liveMsg && live.liveMsg.blocks.length > 0 ? live.liveMsg : null;
        if (priorLive) live.liveMsg = null;
        live.toolResultChain = live.toolResultChain.then(async () => {
          if (live.disposed || (!live.running && !live.autonomousRunning && live.aborted)) return;
          if (priorLive) {
            await this.flushDetachedAssistant(live, priorLive, 'complete');
          }
          const imageBlocks = isError
            ? []
            : await materializeAcpToolImages(images, live.meta.cwd, this.deps.blobs);
          const fileBlocks: Block[] = [];
          if (!isError && (toolName === 'SendUserFile' || /^(?:mcp__nopear__send_file|send_file|MCP Tool send_file)$/i.test(toolName.trim()))) {
            // Find the matching tool_call input from the latest assistant message to materialize sent video/audio/files
            let rawCallInput: Record<string, unknown> | null = null;
            for (let mi = live.messages.length - 1; mi >= 0; mi--) {
              const am = live.messages[mi]!;
              if (am.role !== 'assistant') continue;
              const hit = am.blocks.find((b) => b.type === 'tool_call' && b.id === toolCallId);
              if (hit && hit.type === 'tool_call' && hit.input && typeof hit.input === 'object') {
                rawCallInput = hit.input as Record<string, unknown>;
                break;
              }
            }
            const rawPaths: string[] = [];
            if (Array.isArray(rawCallInput?.files)) {
              for (const p of rawCallInput.files) if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
            } else if (typeof rawCallInput?.path === 'string' && rawCallInput.path.trim()) {
              rawPaths.push(rawCallInput.path.trim());
            }
            const caption =
              (typeof rawCallInput?.caption === 'string' && rawCallInput.caption.trim()) ||
              (typeof rawCallInput?.note === 'string' && rawCallInput.note.trim()) ||
              undefined;
            const customTitle = typeof rawCallInput?.title === 'string' && rawCallInput.title.trim() ? rawCallInput.title.trim() : undefined;
            for (const rp of rawPaths) {
              try {
                const abs = isAbsolute(rp) ? rp : resolve(live.meta.cwd, rp);
                if (!existsSync(abs)) continue;
                const st = await stat(abs);
                if (!st.isFile() || st.size <= 0 || st.size > 100 * 1024 * 1024) continue;
                const mt = mediaTypeFor(abs);
                const bytes = await readFile(abs);
                const hash = await this.deps.blobs.put(bytes, mt);
                if (mt.startsWith('image/') && mt !== 'image/svg+xml') {
                  imageBlocks.push({ type: 'image', mediaType: mt, blob: hash });
                } else {
                  fileBlocks.push({
                    type: 'file',
                    name: basename(abs),
                    mediaType: mt,
                    size: st.size,
                    blob: hash,
                    path: abs,
                    ...(customTitle ? { title: customTitle } : {}),
                    ...(caption ? { note: caption } : {}),
                  });
                }
              } catch {
                // Skip unreadable local file
              }
            }
          }
          const toolMsg: Message = {
            id: `t_${randomId(8)}`,
            sessionId: live.meta.id,
            role: 'tool',
            ts: nowIso(),
            status: 'complete',
            blocks: [{ type: 'tool_result', toolCallId, toolName, text, isError }, ...imageBlocks, ...fileBlocks],
          };
          await this.persistMessage(live, toolMsg);
          // Once all in-flight tool calls have paired their `tool_result`, immediately inject any queued `steer` messages!
          if (!this.hasInFlightToolCall(live) && live.queue.some((q) => q.delivery === 'steer')) {
            await this.tryDrainPendingSteers(live);
          }
        }).catch(() => {});
      },
    }, live.toolTracker);
  }

  private autoResolvePendingPrompts(live: AcpLive): void {
    const mode = live.meta.approvalMode ?? 'yolo';
    for (const [promptId, entry] of [...live.prompts.entries()]) {
      const auto = shouldAutoApprovePermission(mode, entry.req, live.sessionAllowedKinds);
      if (!auto) continue;
      live.prompts.delete(promptId);
      this.enqueue(live, async () => ({ type: 'prompt.closed', promptId, reason: 'answered' }), 'prompt.closed');
      entry.resolve({ outcome: 'selected', optionId: auto.optionId });
    }
  }

  private handlePermissionRequest(live: AcpLive, req: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    if (live.disposed || live.aborted) {
      return Promise.resolve({ outcome: 'cancelled' });
    }
    const mode = live.meta.approvalMode ?? 'yolo';
    const auto = shouldAutoApprovePermission(mode, req, live.sessionAllowedKinds);
    if (auto) {
      return Promise.resolve({ outcome: 'selected', optionId: auto.optionId });
    }
    const mapped = mapPermissionToPrompt(live.meta.id, req);
    return new Promise<AcpPermissionOutcome>((resolve) => {
      live.prompts.set(mapped.prompt.id, {
        prompt: mapped.prompt,
        req,
        questionKey: mapped.questionKey,
        optionByLabel: mapped.optionByLabel,
        sessionAllowLabel: mapped.sessionAllowLabel,
        sessionAllowKind: mapped.sessionAllowKind,
        resolve,
      });
      this.enqueue(live, async () => ({ type: 'prompt.opened', prompt: mapped.prompt }), 'prompt.opened');
      this.sessionChanged(live.meta.id);

      const timeoutMs = this.deps.config.askTimeoutMs;
      if (timeoutMs > 0) {
        const t = setTimeout(() => {
          const entry = live.prompts.get(mapped.prompt.id);
          if (!entry) return;
          live.prompts.delete(mapped.prompt.id);
          this.enqueue(live, async () => ({ type: 'prompt.closed', promptId: mapped.prompt.id, reason: 'timeout' }), 'prompt.closed');
          this.sessionChanged(live.meta.id);
          entry.resolve({ outcome: 'cancelled' });
        }, timeoutMs);
        t.unref?.();
      }
    });
  }

  private async startTurn(
    live: AcpLive,
    item: QueuedCliSend,
    preCapturedPrior?: Message[],
    userAlreadyPersisted = false,
  ): Promise<void> {
    if (this.closed || live.disposed) return;
    this.clearIdleTimer(live);
    this.clearAutonomousTimers(live);
    if (live.autonomousRunning) {
      live.autonomousRunning = false;
      live.autonomousSawModelRequest = false;
    }
    live.running = true;
    live.heldForBackgroundSubagents = false;
    live.steeredRedirect = false;
    if (!userAlreadyPersisted) {
      live.aborted = false;
      live.lastError = undefined;
    }
    live.persistedAssistantThisTurn = false;
    live.turnModel = live.meta.model;
    live.toolTracker = createAcpToolTracker();
    live.toolResultChain = Promise.resolve();

    // Snapshot prior messages BEFORE persisting this turn's user message (for cross-agent handoff)
    const priorMessages = preCapturedPrior ?? [...live.messages];
    const turnMsgStartIdx = live.messages.length;
    try {
      this.deps.onTurnStart?.(live.meta);
    } catch {
      // ignore hook error
    }

    if (!userAlreadyPersisted) {
      if (!item.silentUser) {
        const userMsg: Message = {
          id: `u_${randomId(8)}`,
          sessionId: live.meta.id,
          role: 'user',
          blocks: item.blocks,
          ts: nowIso(),
          status: 'complete',
          clientMsgId: item.id,
        };
        await this.persistMessage(live, userMsg);
      } else {
        this.sessionChanged(live.meta.id);
      }
    }

    const runtime = live.meta.runtime as CliRuntime;
    try {
      const { client, sessionId, contextPrefix } = await this.ensureAcpSession(live, priorMessages);
      const turnPrefix = (await this.deps.turnContextPrefix?.(live.meta).catch(() => undefined))?.trim() ?? '';
      if (live.aborted) throw new Error('aborted');
      const combinedPrefix = [contextPrefix, turnPrefix].filter(Boolean).join('\n\n');
      const finalPromptText = combinedPrefix ? `${combinedPrefix}\n\n${item.promptText}` : item.promptText;
      const contentBlocks: AcpContentBlock[] = [{ type: 'text', text: finalPromptText }];

      const promptPromise = client.prompt({ sessionId, prompt: contentBlocks });
      // If any steer item was queued while `ensureAcpSession` was booting, drain it now that `prompt()` is in-flight
      if (live.queue.some((q) => q.delivery === 'steer')) {
        setImmediate(() => {
          void this.tryDrainPendingSteers(live);
        });
      }
      await promptPromise;
      await live.toolResultChain;

      const wasSteeredRedirect = live.steeredRedirect;
      live.steeredRedirect = false;

      if (!wasSteeredRedirect && live.aborted) {
        if (live.liveMsg && live.liveMsg.blocks.length > 0) {
          await this.flushLiveAssistant(live, 'error', '已中断');
        } else {
          this.dropOrphanLive(live);
        }
        live.lastError = undefined;
      } else if (live.liveMsg && live.liveMsg.blocks.length > 0) {
        await this.flushLiveAssistant(live, 'complete');
      } else if (!live.persistedAssistantThisTurn) {
        this.dropOrphanLive(live);
      }

      // Mark latest synced message for this runtime (so switching away & back only replays delta)
      const lastMsg = live.messages[live.messages.length - 1];
      if (lastMsg && live.acpSessionId) {
        const nextIds: Partial<Record<AgentRuntime, CliSessionRef>> = {
          ...(live.meta.cliSessionIds ?? {}),
          [runtime]: { id: live.acpSessionId, lastSyncedMsgId: lastMsg.id },
        };
        await this.deps.meta.patch(live.meta.id, { cliSessionIds: nextIds });
        live.meta = this.metaOf(live.meta.id);
      }
    } catch (err) {
      await live.toolResultChain;
      const wasSteeredRedirect = live.steeredRedirect;
      live.steeredRedirect = false;
      if (wasSteeredRedirect) {
        if (live.liveMsg && live.liveMsg.blocks.length > 0) {
          await this.flushLiveAssistant(live, 'complete');
        } else {
          this.dropOrphanLive(live);
        }
        live.lastError = undefined;
      } else if (live.aborted) {
        if (live.liveMsg && live.liveMsg.blocks.length > 0) {
          await this.flushLiveAssistant(live, 'error', '已中断');
        } else {
          this.dropOrphanLive(live);
        }
        live.lastError = undefined;
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        live.lastError = msg.slice(0, 600);
        if (live.liveMsg) {
          await this.flushLiveAssistant(live, 'error', live.lastError);
        } else {
          await this.persistMessage(live, {
            id: `a_${randomId(8)}`,
            sessionId: live.meta.id,
            role: 'assistant',
            blocks: [],
            ts: nowIso(),
            status: 'error',
            errorText: live.lastError,
            runtime: live.meta.runtime,
            model: live.turnModel ?? live.meta.model,
          });
        }
      }
    }

    this.cancelAllPrompts(live, 'cancelled');
    const turnOutcome = this.summarizeSliceForTurnEnd(live.messages, turnMsgStartIdx);
    void Promise.resolve(
      this.deps.onTurnEnd?.(live.meta, {
        aborted: live.aborted,
        hadToolCalls: turnOutcome.hadToolCalls,
        lastAssistantText: turnOutcome.lastAssistantText,
      }),
    ).catch(() => {});
    live.running = false;
    live.heldForBackgroundSubagents = false;
    live.toolTracker = null;
    this.sessionChanged(live.meta.id);
    if (!live.aborted) {
      live.titleTask = this.maybeAutoTitle(live).finally(() => {
        live.titleTask = null;
      });
    }

    if (!this.closed && !live.disposed && !live.aborted && live.queue.length > 0) {
      const next = live.queue.shift()!;
      this.queueChanged(live);
      void this.startTurn(live, next);
      return;
    }

    if (
      !this.closed &&
      !live.disposed &&
      !live.aborted &&
      live.pendingAutonomousWakeups > 0 &&
      live.client?.isAlive
    ) {
      this.beginAutonomousTurn(live, { startupFallbackMs: AUTONOMOUS_STARTUP_FALLBACK_MS });
      return;
    }

    this.scheduleIdleDispose(live);
    const waiters = live.idleWaiters.splice(0);
    for (const w of waiters) w();
  }

  private summarizeSliceForTurnEnd(
    messages: readonly Message[],
    startIdx: number,
  ): { hadToolCalls: boolean; lastAssistantText?: string } {
    let hadToolCalls = false;
    let lastAssistantText: string | undefined;
    for (let i = Math.max(0, startIdx); i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === 'tool') hadToolCalls = true;
      for (const b of m.blocks) {
        if (b.type === 'tool_call' || b.type === 'tool_result') {
          hadToolCalls = true;
        }
      }
      if (m.role === 'assistant') {
        const txt = m.blocks
          .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join('\n')
          .trim();
        if (txt) lastAssistantText = txt;
      }
    }
    return { hadToolCalls, lastAssistantText };
  }

  private dropOrphanLive(live: AcpLive): void {
    const orphan = live.liveMsg?.id;
    live.liveMsg = null;
    if (orphan) {
      this.enqueue(live, async () => {
        if (live.pubMsg?.id === orphan) live.pubMsg = null;
        return { type: 'messages.removed', ids: [orphan] };
      }, 'messages.removed(orphan)');
    }
  }
}
