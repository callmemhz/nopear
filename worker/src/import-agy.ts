// Read-only importer for Antigravity (`~/.gemini/antigravity/brain/<conversationId>`) conversations into NoPear:
// - Deduplicates append-only `transcript_full.jsonl` steps by `step_index`, extracts clean `<USER_REQUEST>` prompts,
//   maps `PLANNER_RESPONSE` thinking/text/tool_calls + positional `GENERIC` tool outputs into `.cli.jsonl`.
// - Binds `runtime: 'agy'` + `cliSessionIds.agy` so the user can immediately view and continue chatting inside NoPear
//   (using either Antigravity, Claude Code, or Codex seamlessly).
//
// Usage:
//   npm run import-agy -w @nopear/worker -- <conversationId> [--title "..."] [--cwd "/path"] [--project "p_..."]
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Block, Message, ThinkingLevel } from '@nopear/protocol';
import { capAcpToolResultText } from './agent/acp/mapping';
import { previewOf } from './agent/mapping';
import { MetaStore, type SessionMeta } from './agent/meta-store';
import { loadConfig } from './config';

interface AgyToolCall {
  name: string;
  args?: Record<string, unknown>;
}

interface AgyStep {
  step_index: number;
  source?: string;
  type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC' | 'SYSTEM_MESSAGE' | string;
  status?: string;
  exit_code?: number;
  created_at?: string;
  model?: string;
  thinking?: string;
  content?: string;
  tool_calls?: AgyToolCall[];
}

const SKIP_META_TOOLS = new Set(['update_focus', 'update_steps']);

function normalizeAgyModel(raw: string | undefined): { model: string; thinking: ThinkingLevel } {
  const m = (raw ?? '').trim().toLowerCase();
  if (!m) return { model: 'gemini-4-carbon', thinking: 'high' };
  let thinking: ThinkingLevel = 'high';
  if (m.endsWith('-xhigh')) thinking = 'xhigh';
  else if (m.endsWith('-high')) thinking = 'high';
  else if (m.endsWith('-medium')) thinking = 'medium';
  else if (m.endsWith('-low')) thinking = 'low';

  if (m.includes('carbon')) return { model: 'gemini-4-carbon', thinking };
  if (m.includes('neon')) return { model: 'gemini-4-neon', thinking };
  if (m.includes('hydrogen')) return { model: 'gemini-4-hydrogen', thinking };
  if (m.includes('opus')) return { model: 'claude-opus-5-5', thinking };
  if (m.includes('sonnet')) return { model: 'claude-sonnet-5-5', thinking };
  return { model: 'gemini-4-carbon', thinking };
}

function mapToolNameAndInput(tc: AgyToolCall): { name: string; input: Record<string, unknown> } {
  const args = tc.args ?? {};
  switch (tc.name) {
    case 'read_file':
      return { name: 'read', input: { path: args.Path ?? args.path ?? '' } };
    case 'write_file':
      return { name: 'write', input: { path: args.Path ?? args.path ?? '' } };
    case 'edit_file':
      return { name: 'edit', input: { path: args.Path ?? args.path ?? '' } };
    case 'run_command':
      return {
        name: 'bash',
        input: {
          command: args.CommandLine ?? args.command ?? '',
          ...(args.toolSummary ? { description: args.toolSummary } : {}),
        },
      };
    case 'call_mcp_tool':
      return {
        name: `${String(args.ServerName || 'mcp')}:${String(args.ToolName || 'tool')}`,
        input: (args.Arguments as Record<string, unknown>) ?? args,
      };
    default:
      return { name: tc.name, input: args };
  }
}

function stripGenericHeader(raw: string): string {
  return raw
    .replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/i, '')
    .trim();
}

function extractUserPrompt(raw: string): string {
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch?.[1] !== undefined) {
    return reqMatch[1].trim();
  }
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

export async function importAntigravityConversation(opts: {
  conversationId: string;
  title?: string;
  cwd?: string;
  projectId?: string;
  starred?: boolean;
  pinned?: boolean;
}): Promise<{ sessionId: string; messageCount: number; title: string }> {
  const cid = opts.conversationId.trim();
  const transcriptPath = join(
    homedir(),
    '.gemini',
    'antigravity',
    'brain',
    cid,
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  );
  if (!existsSync(transcriptPath)) {
    throw new Error(`Antigravity transcript not found: ${transcriptPath}`);
  }

  const config = loadConfig();
  await mkdir(config.sessionsDir, { recursive: true });

  const rawLines = (await readFile(transcriptPath, 'utf8')).split('\n').filter(Boolean);
  const byStep = new Map<number, AgyStep>();
  for (const line of rawLines) {
    const parsed = JSON.parse(line) as AgyStep;
    if (typeof parsed.step_index === 'number') {
      byStep.set(parsed.step_index, parsed);
    }
  }
  const steps = [...byStep.values()].sort((a, b) => a.step_index - b.step_index);

  const sessionId = `cli_agy_${cid}`;
  const messages: Message[] = [];
  let latestModel = 'gemini-4-carbon';
  let latestThinking: ThinkingLevel = 'high';
  let firstTs = '';
  let lastTs = '';
  let firstUserText = '';

  let idx = 0;
  while (idx < steps.length) {
    const step = steps[idx]!;
    const ts = step.created_at || new Date().toISOString();
    if (!firstTs) firstTs = ts;
    lastTs = ts;

    if (step.type === 'USER_INPUT') {
      const text = extractUserPrompt(step.content ?? '');
      if (text) {
        if (!firstUserText) firstUserText = text;
        messages.push({
          id: `u_agy_${step.step_index}`,
          sessionId,
          role: 'user',
          ts,
          status: 'complete',
          blocks: [{ type: 'text', text }],
        });
      }
      idx += 1;
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.model) {
        const norm = normalizeAgyModel(step.model);
        latestModel = norm.model;
        latestThinking = norm.thinking;
      }

      const rawCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      // Collect positional GENERIC steps immediately following this PLANNER_RESPONSE
      const genericSteps: AgyStep[] = [];
      let look = idx + 1;
      while (look < steps.length && genericSteps.length < rawCalls.length && steps[look]!.type === 'GENERIC') {
        genericSteps.push(steps[look]!);
        look += 1;
      }

      const assistantBlocks: Block[] = [];
      if (step.thinking && step.thinking.trim()) {
        assistantBlocks.push({ type: 'thinking', text: step.thinking.trim() });
      }
      if (step.content && step.content.trim()) {
        assistantBlocks.push({ type: 'text', text: step.content.trim() });
      }

      const toolResultBlocks: Block[] = [];
      for (let c = 0; c < rawCalls.length; c++) {
        const tc = rawCalls[c]!;
        if (SKIP_META_TOOLS.has(tc.name)) continue;
        const callId = `call_${step.step_index}_${c}`;
        const mapped = mapToolNameAndInput(tc);
        assistantBlocks.push({
          type: 'tool_call',
          id: callId,
          name: mapped.name,
          input: mapped.input,
        });

        const gen = genericSteps[c];
        if (gen) {
          const isError = typeof gen.exit_code === 'number' && gen.exit_code !== 0;
          const cleaned = capAcpToolResultText(stripGenericHeader(gen.content ?? ''));
          toolResultBlocks.push({
            type: 'tool_result',
            toolCallId: callId,
            toolName: mapped.name,
            text: cleaned,
            isError,
          });
        }
      }

      if (assistantBlocks.length > 0) {
        messages.push({
          id: `a_agy_${step.step_index}`,
          sessionId,
          role: 'assistant',
          ts,
          status: 'complete',
          runtime: 'agy',
          model: latestModel,
          blocks: assistantBlocks,
        });
      }
      if (toolResultBlocks.length > 0) {
        messages.push({
          id: `t_agy_${step.step_index}`,
          sessionId,
          role: 'tool',
          ts: genericSteps.at(-1)?.created_at || ts,
          status: 'complete',
          blocks: toolResultBlocks,
        });
      }

      idx = look;
      continue;
    }

    idx += 1;
  }

  const sessionFile = join(config.sessionsDir, `${sessionId}.cli.jsonl`);
  await writeFile(
    sessionFile,
    messages.map((m) => JSON.stringify(m)).join('\n') + (messages.length ? '\n' : ''),
    'utf8',
  );

  let preview = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'tool') continue;
    const p = previewOf(m);
    if (p) {
      preview = p;
      break;
    }
  }

  const title =
    opts.title?.trim() ||
    firstUserText.split('\n')[0]?.trim().slice(0, 48) ||
    `Antigravity 会话 ${cid.slice(0, 8)}`;

  const lastMsgId = messages.at(-1)?.id;
  const pidFile = join(config.home, 'worker.pid');
  if (existsSync(pidFile)) {
    try {
      const pid = Number((await readFile(pidFile, 'utf8')).trim());
      if (pid > 0) {
        process.kill(pid, 'SIGTERM');
        await new Promise((r) => setTimeout(r, 450));
      }
    } catch {
      // Worker not running
    }
  }

  const metaStore = new MetaStore(join(config.home, 'sessions.json'));
  await metaStore.load();
  const prev = metaStore.get(sessionId);

  const meta: SessionMeta = {
    id: sessionId,
    kind: 'chat',
    runtime: 'agy',
    title,
    titleSource: 'user',
    cwd: opts.cwd ?? prev?.cwd ?? config.defaultCwd,
    sessionFile,
    createdAt: firstTs || new Date().toISOString(),
    lastActivityAt: lastTs || new Date().toISOString(),
    preview,
    pinned: opts.pinned ?? prev?.pinned ?? false,
    starred: opts.starred ?? prev?.starred ?? false,
    archived: false,
    model: latestModel,
    thinking: latestThinking,
    approvalMode: 'yolo',
    ...(opts.projectId ? { projectId: opts.projectId } : prev?.projectId ? { projectId: prev.projectId } : {}),
    cliSessionId: cid,
    cliSessionIds: {
      ...(prev?.cliSessionIds ?? {}),
      agy: {
        id: cid,
        ...(lastMsgId ? { lastSyncedMsgId: lastMsgId } : {}),
      },
    },
  };

  await metaStore.put(meta);
  return { sessionId, messageCount: messages.length, title };
}

async function cli(): Promise<void> {
  const argv = process.argv.slice(2);
  let cid = '';
  let title: string | undefined;
  let cwd: string | undefined;
  let projectId: string | undefined;
  let starred = false;
  let pinned = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--title' && argv[i + 1]) title = argv[++i];
    else if (a === '--cwd' && argv[i + 1]) cwd = argv[++i];
    else if (a === '--project' && argv[i + 1]) projectId = argv[++i];
    else if (a === '--star') starred = true;
    else if (a === '--pin') pinned = true;
    else if (!a.startsWith('-')) cid = a;
  }

  if (!cid) {
    throw new Error('Usage: import-agy <conversationId> [--title "..."] [--cwd "/path"] [--project "p_..."]');
  }

  const res = await importAntigravityConversation({
    conversationId: cid,
    title,
    cwd,
    projectId,
    starred,
    pinned,
  });
  console.log(`[import-agy] imported ${res.sessionId} ("${res.title}") messages=${res.messageCount}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cli().catch((err) => {
    console.error('[import-agy] failed:', err);
    process.exit(1);
  });
}
