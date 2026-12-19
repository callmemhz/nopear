// Built-in in-process `subagent` tool plugin + EventBus RPC provider for TaskTracker (`tasks.ts`).
// Supports:
// - Single foreground & background (`async: true` / `background: true`) subagent runs
// - Parallel (`tasks: [...]`), sequential (`chain: [...]`), and JS workflow (`workflowScript` / `workflowScriptPath`: `runs.all`, `runs.run`, `runs.has`) orchestration
// - Lifecycle actions (`list`, `guide`, `validate`, `status`, `inspect`, `stop`, `interrupt`, `steer`, `resume`)
// - Custom `.md` subagent role definitions (`<cwd>/.claude/agents`, `~/.nopear/agent/agents`, `~/.claude/agents`, `~/.pi/agent/agents`)
// - Live `<runsDir>/<runId>/status.json` & child `<sessionRoot>/subagents/<runId>/session.jsonl` transcripts for NoPear's Background Tasks UI
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomId } from '@nopear/core/crypto';
import type { Block, Message, ThinkingLevel } from '@nopear/protocol';
import type { BlobStore } from '../blobs';
import { normalizeImageBlocks } from '../image-normalize';
import { resolveModel, type LlmContentPart, type LlmMessage, type ModelRuntime, type RegisteredModel } from '../models';
import type { EventBus, RunStatus, StepStatus } from '../tasks';
import { writeNativeTranscript } from '../transcript';
import { createBrowserTool } from './browser';
import { createCoreCodingTools } from './builtin';
import type { ClientBrowserRelay } from '../../client-browser-relay';
import { defineTool, type ToolDefinition } from './types';

interface AgentProfile {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
  sourcePath: string;
}

interface SubagentTaskSpec {
  key?: string;
  agent?: string;
  task?: string;
  goal?: string;
  prompt?: string;
  context?: string;
  cwd?: string;
  output?: string;
  model?: string;
  timeoutMs?: number;
}

interface WorkflowStepResult {
  key: string;
  runId: string;
  agent: string;
  status: 'complete' | 'failed' | 'stopped';
  output: string;
  text: string;
  error?: string;
}

interface ActiveSubagentRun {
  runId: string;
  mode: 'single' | 'workflow';
  parentWorkflowRunId?: string;
  agent: string;
  goal: string;
  cwd: string;
  state: 'running' | 'complete' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  error?: string;
  ac: AbortController;
  steps: StepStatus[];
  childRunIds: string[];
  steerQueue: string[];
  savedLlmMessages?: LlmMessage[];
  savedTranscript?: Message[];
  transcriptFile?: string;
  lastOutput?: string;
}

const MAX_SUBAGENT_TURNS = 36;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...callArgs: unknown[]) => Promise<unknown>;

function shortHexId(): string {
  return randomBytes(4).toString('hex');
}

function parseAgentMarkdown(filePath: string): AgentProfile | null {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const name = basename(filePath, '.md');
    let description = `Custom subagent profile (${name})`;
    let model: string | undefined;
    let body = raw.trim();
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (fm) {
      const header = fm[1]!;
      body = fm[2]!.trim();
      for (const line of header.split(/\r?\n/)) {
        const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
        if (!m) continue;
        const k = m[1]!.toLowerCase();
        const v = m[2]!.trim().replace(/^['"]|['"]$/g, '');
        if (k === 'description' && v) description = v;
        if (k === 'model' && v) model = v;
      }
    }
    return { name, description, systemPrompt: body, ...(model ? { model } : {}), sourcePath: filePath };
  } catch {
    return null;
  }
}

function discoverAgentProfiles(cwd: string, agentDir?: string): Map<string, AgentProfile> {
  const home = homedir();
  const dirs = [
    join(home, '.pi', 'agent', 'agents'),
    join(home, '.claude', 'agents'),
    ...(agentDir ? [join(agentDir, 'agents')] : []),
    join(cwd, '.claude', 'agents'),
  ];
  const map = new Map<string, AgentProfile>();
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    try {
      for (const ent of readdirSync(d)) {
        if (!ent.endsWith('.md')) continue;
        const p = parseAgentMarkdown(join(d, ent));
        if (p) map.set(p.name, p);
      }
    } catch {
      // Ignore unreadable agent dir
    }
  }
  return map;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

export class SubagentCoordinator {
  private readonly runs = new Map<string, ActiveSubagentRun>();
  private readonly unsubRpc: () => void;

  constructor(
    private readonly opts: {
      sessionId: string;
      nopearHome?: string;
      agentDir?: string;
      getSessionFile: () => string;
      getCwd: () => string;
      getModel: () => RegisteredModel;
      getThinking: () => ThinkingLevel;
      getSystemPrompt: () => string;
      models: ModelRuntime;
      blobs: BlobStore;
      runsDir: string;
      bus: EventBus;
      onBackgroundNotice: (text: string) => void;
      clientBrowser?: ClientBrowserRelay;
      workerId?: string;
    },
  ) {
    this.unsubRpc = opts.bus.on('subagents:rpc:v1:request', (raw) => {
      const req = raw as { requestId?: string; method?: string; params?: Record<string, unknown> } | undefined;
      if (!req?.requestId) return;
      const replyEvent = `subagents:rpc:v1:reply:${req.requestId}`;
      if (req.method === 'status') {
        const list = [...this.runs.values()].map((r) => ({
          id: r.runId,
          kind: r.mode === 'workflow' ? 'workflow' : r.agent,
          label: r.goal,
          state: r.state,
          startedAt: r.startedAt,
          ...(r.mode === 'workflow'
            ? {
                children: r.steps.map((s, idx) => ({
                  id: s.runId ?? `${r.runId}:${idx}`,
                  label: s.label ?? s.agent ?? `step-${idx + 1}`,
                  state: s.status ?? 'running',
                })),
              }
            : {}),
        }));
        opts.bus.emit(replyEvent, {
          success: true,
          data: { asyncSnapshot: { runs: list } },
        });
      } else if (req.method === 'stop') {
        const id = String(req.params?.id ?? '');
        const stopped = this.stopRunById(id);
        if (!stopped) {
          opts.bus.emit(replyEvent, { success: false, error: { message: `run ${id} not found` } });
          return;
        }
        opts.bus.emit(replyEvent, { success: true });
      }
    });
  }

  private stopRunById(id: string): boolean {
    const run = this.runs.get(id);
    if (!run) return false;
    const now = Date.now();
    if (run.state === 'running') {
      run.state = 'stopped';
      run.endedAt = now;
      for (const s of run.steps) {
        if (!s.status || s.status === 'running' || s.status === 'pending' || s.status === 'queued') {
          s.status = 'stopped';
          s.endedAt = now;
        }
      }
      this.persistStatus(run);
      run.ac.abort();
    }
    for (const cid of run.childRunIds) {
      this.stopRunById(cid);
    }
    this.opts.bus.emit('subagent:async-complete', { runId: id });
    return true;
  }

  private persistStatus(run: ActiveSubagentRun): void {
    try {
      const dir = join(this.opts.runsDir, run.runId);
      mkdirSync(dir, { recursive: true });
      const status: RunStatus = {
        runId: run.runId,
        mode: run.mode,
        ...(run.parentWorkflowRunId ? { parentWorkflowRunId: run.parentWorkflowRunId } : {}),
        state: run.state,
        startedAt: run.startedAt,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        ...(run.error ? { error: run.error } : {}),
        steps: run.steps,
      };
      writeFileSync(join(dir, 'status.json'), JSON.stringify(status, null, 2), 'utf8');
    } catch {
      // Non-fatal in read-only sandboxes
    }
  }

  private pickSubagentModel(override?: string): RegisteredModel {
    if (override) {
      const m = resolveModel(this.opts.models, override);
      if (m) return m;
    }
    return this.opts.getModel();
  }

  private resolveChildCwd(override?: string): string {
    const base = this.opts.getCwd();
    return override ? resolve(base, override) : base;
  }

  private childTranscriptPath(runId: string): string {
    const baseRoot = this.opts.getSessionFile().replace(/\.jsonl$/, '');
    return join(baseRoot, 'subagents', runId, 'session.jsonl');
  }

  createTool(): ToolDefinition {
    return defineTool({
      name: 'subagent',
      label: 'Subagent',
      description:
        'Delegate isolated coding/research subtasks or multi-agent parallel workflows to subagents with independent context windows. ' +
        'Supports single task (`task`/`goal`, `agent`, `async`/`background`, `cwd`, `context`, `output`, `model`, `timeoutMs`), ' +
        'parallel `tasks: [...]`, sequential `chain: [...]`, JS `workflowScript` (`await runs.all([...])` / `await runs.run({...})`), ' +
        'and control actions (`action: "list" | "status" | "stop" | "steer" | "resume" | "validate"`).',
      promptSnippet: 'Delegate isolated research or parallel multi-agent workflows (`task`, `tasks`, `workflowScript`, `async: true`)',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: 'Optional control verb: "list" | "guide" | "status" | "inspect" | "stop" | "interrupt" | "steer" | "resume" | "validate"',
          },
          id: { type: 'string', description: 'Target runId for status/stop/steer/resume actions' },
          index: { type: 'number', description: 'Optional workflow step index for status/steer' },
          message: { type: 'string', description: 'Follow-up / steering instruction for steer or resume' },
          task: { type: 'string', description: 'Task prompt for a single subagent run (alias: `goal`)' },
          goal: { type: 'string', description: 'Alias of `task`' },
          agent: { type: 'string', description: 'Role name or custom `.md` agent profile (e.g. "worker", "researcher", "code-reviewer")' },
          context: { type: 'string', description: 'Shared background context prepended to task(s)' },
          cwd: { type: 'string', description: 'Working directory override for the subagent(s)' },
          output: { type: 'string', description: 'Optional file path where the subagent final summary will also be written' },
          model: { type: 'string', description: 'Optional model override (`provider/modelId`)' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds' },
          async: { type: 'boolean', description: 'Run asynchronously in background and notify on completion' },
          background: { type: 'boolean', description: 'Alias of `async`' },
          tasks: {
            type: 'array',
            description: 'Parallel subagent tasks to execute concurrently',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                agent: { type: 'string' },
                task: { type: 'string' },
                goal: { type: 'string' },
                cwd: { type: 'string' },
                context: { type: 'string' },
                output: { type: 'string' },
                model: { type: 'string' },
              },
            },
          },
          chain: {
            type: 'array',
            description: 'Sequential subagent pipeline steps',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                agent: { type: 'string' },
                task: { type: 'string' },
                goal: { type: 'string' },
                cwd: { type: 'string' },
              },
            },
          },
          workflowScript: {
            type: 'string',
            description: 'Async JS orchestration body receiving `(runs, context)` with `await runs.all([...])` and `await runs.run({...})`',
          },
          workflowScriptPath: {
            type: 'string',
            description: 'Path to a JS workflow script file',
          },
        },
      },
      execute: async (_callId, rawParams, signal) => {
        const p = (rawParams ?? {}) as Record<string, unknown>;
        const action = typeof p.action === 'string' ? p.action.trim().toLowerCase() : '';

        if (action) {
          const text = await this.handleAction(action, p, signal);
          return { content: [{ type: 'text', text }] };
        }

        const isAsync = Boolean(p.background ?? p.async);
        const sharedContext = typeof p.context === 'string' ? p.context.trim() : '';
        const baseCwd = this.resolveChildCwd(typeof p.cwd === 'string' ? p.cwd : undefined);
        const timeoutMs = typeof p.timeoutMs === 'number' && p.timeoutMs > 0 ? p.timeoutMs : undefined;
        const modelOverride = typeof p.model === 'string' ? p.model : undefined;

        // 1) JS workflowScript / workflowScriptPath
        const scriptSource = this.readWorkflowScript(p, baseCwd);
        if (scriptSource !== null) {
          if (isAsync) {
            const runId = this.startBackgroundWorkflowScript(scriptSource, {
              cwd: baseCwd,
              sharedContext,
              modelOverride,
              timeoutMs,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `Started background subagent workflow (runId: \`${runId}\`). You will receive a notification automatically when it completes.`,
                },
              ],
            };
          }
          const out = await this.executeWorkflowScript(
            scriptSource,
            { cwd: baseCwd, sharedContext, modelOverride, timeoutMs },
            signal,
          );
          return { content: [{ type: 'text', text: out }] };
        }

        // 2) Parallel `tasks: [...]` or sequential `chain: [...]`
        const parallelTasks = Array.isArray(p.tasks) ? (p.tasks as SubagentTaskSpec[]) : null;
        const chainTasks = Array.isArray(p.chain) ? (p.chain as SubagentTaskSpec[]) : null;
        if ((parallelTasks && parallelTasks.length > 0) || (chainTasks && chainTasks.length > 0)) {
          const specs = (parallelTasks ?? chainTasks)!;
          const parallel = Boolean(parallelTasks && parallelTasks.length > 0);
          if (isAsync) {
            const runId = this.startBackgroundBatch(specs, parallel, {
              cwd: baseCwd,
              sharedContext,
              modelOverride,
              timeoutMs,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `Started background ${parallel ? 'parallel' : 'sequential'} subagent batch (${specs.length} steps, runId: \`${runId}\`). You will receive a notification automatically when it completes.`,
                },
              ],
            };
          }
          const summary = await this.executeBatch(specs, parallel, {
            cwd: baseCwd,
            sharedContext,
            modelOverride,
            timeoutMs,
            signal,
          });
          return { content: [{ type: 'text', text: summary }] };
        }

        // 3) Single subagent run
        const rawGoal = String(p.task ?? p.goal ?? p.prompt ?? '').trim();
        if (!rawGoal) {
          throw new Error('subagent requires `task` (or `goal`), `tasks`, `workflowScript`, or `action`');
        }
        const fullGoal = sharedContext ? `${sharedContext}\n\n${rawGoal}` : rawGoal;
        const agent = String(p.agent ?? 'subagent').trim() || 'subagent';
        const outputFile = typeof p.output === 'string' && p.output.trim() ? resolve(baseCwd, p.output.trim()) : undefined;

        if (isAsync) {
          const runId = this.startBackgroundSingle({
            agent,
            goal: fullGoal,
            displayGoal: rawGoal,
            cwd: baseCwd,
            outputFile,
            modelOverride,
            timeoutMs,
          });
          return {
            content: [
              {
                type: 'text',
                text: `Started background subagent **${agent}** (runId: \`${runId}\`). You will receive a notification automatically when it finishes.`,
              },
            ],
          };
        }

        const runSignal = combineSignals(signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined);
        const summary = await this.executeChildLoop({
          agent,
          goal: fullGoal,
          cwd: baseCwd,
          outputFile,
          modelOverride,
          signal: runSignal,
        });
        return { content: [{ type: 'text', text: summary }] };
      },
    });
  }

  private readWorkflowScript(p: Record<string, unknown>, cwd: string): string | null {
    if (typeof p.workflowScript === 'string' && p.workflowScript.trim()) {
      return p.workflowScript;
    }
    if (typeof p.workflowScriptPath === 'string' && p.workflowScriptPath.trim()) {
      const full = resolve(cwd, p.workflowScriptPath.trim());
      return readFileSync(full, 'utf8');
    }
    return null;
  }

  // ---------------- Actions (`list`, `status`, `stop`, `steer`, `resume`, `validate`) ----------------

  private async handleAction(
    action: string,
    p: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const cwd = this.opts.getCwd();
    if (action === 'list' || action === 'guide') {
      const profiles = discoverAgentProfiles(cwd, this.opts.agentDir);
      const profileLines =
        profiles.size > 0
          ? [...profiles.values()].map((a) => `- **${a.name}**: ${a.description}${a.model ? ` (model: ${a.model})` : ''}`).join('\n')
          : '- (Any dynamic role name such as `worker`, `researcher`, `implementer`, `code-reviewer` is supported directly)';
      const topRuns = [...this.runs.values()].filter((r) => !r.parentWorkflowRunId);
      const runLines =
        topRuns.length > 0
          ? topRuns
              .slice(-10)
              .map((r) => `- \`${r.runId}\` [${r.state}] **${r.agent}**: ${r.goal.slice(0, 100)}`)
              .join('\n')
          : '- (no active or recent runs in this session)';
      return [
        '### Subagent Capabilities',
        '- Single run: `subagent({ agent: "worker", task: "...", async: true })`',
        '- Parallel batch: `subagent({ tasks: [{ key: "a", agent: "worker", task: "..." }, ...], async: true })`',
        '- Workflow script: `subagent({ workflowScript: "const res = await runs.all([...]); return res;", async: true })`',
        '- Control: `action: "status" | "stop" | "steer" | "resume" | "validate"`',
        '',
        '### Discovered Custom Agent Profiles',
        profileLines,
        '',
        '### Active & Recent Runs',
        runLines,
      ].join('\n');
    }

    if (action === 'validate') {
      const src = this.readWorkflowScript(p, cwd);
      if (!src) return JSON.stringify({ valid: false, error: 'workflowScript or workflowScriptPath is required' });
      try {
        new AsyncFunction('runs', 'context', src);
        return JSON.stringify({ valid: true });
      } catch (err) {
        return JSON.stringify({ valid: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    const targetId = String(p.id ?? p.runId ?? '').trim();

    if (action === 'status' || action === 'inspect') {
      if (!targetId) {
        const list = [...this.runs.values()]
          .filter((r) => !r.parentWorkflowRunId)
          .map((r) => this.summarizeRun(r, typeof p.lines === 'number' ? p.lines : 0));
        return JSON.stringify({ runs: list }, null, 2);
      }
      const run = this.resolveTargetRun(targetId, typeof p.index === 'number' ? p.index : undefined);
      if (!run) return `Run \`${targetId}\` not found.`;
      return JSON.stringify(this.summarizeRun(run, typeof p.lines === 'number' ? p.lines : 12), null, 2);
    }

    if (action === 'stop' || action === 'cancel' || action === 'interrupt') {
      if (!targetId) throw new Error('id is required for stop/interrupt');
      const ok = this.stopRunById(targetId);
      return ok ? `Stopped subagent run \`${targetId}\`.` : `Run \`${targetId}\` not found.`;
    }

    if (action === 'steer' || action === 'message' || action === 'resume') {
      const msg = String(p.message ?? p.task ?? p.goal ?? '').trim();
      if (!targetId || !msg) throw new Error('`id` and `message` are required for steer/resume');
      const run = this.resolveTargetRun(targetId, typeof p.index === 'number' ? p.index : undefined);
      if (!run) throw new Error(`Run ${targetId} not found`);

      if (run.state === 'running') {
        run.steerQueue.push(msg);
        return `Queued steering message for running subagent \`${run.runId}\` (**${run.agent}**). It will be injected right after its current step.`;
      }

      // Resume a completed / stopped / failed single run with its saved conversation context
      const isAsync = Boolean(p.background ?? p.async);
      if (isAsync) {
        run.state = 'running';
        delete run.endedAt;
        delete run.error;
        run.ac = new AbortController();
        if (run.steps[0]) {
          run.steps[0].status = 'running';
          delete run.steps[0].endedAt;
          delete run.steps[0].error;
        }
        this.persistStatus(run);
        this.opts.bus.emit('subagent:async-started', { runId: run.runId });
        void (async () => {
          try {
            const out = await this.executeChildLoop({
              agent: run.agent,
              goal: msg,
              cwd: run.cwd,
              signal: run.ac.signal,
              tracked: run,
              stepIndex: 0,
              transcriptFile: run.transcriptFile,
              resumeFrom: run,
            });
            if ((run.state as string) === 'stopped') return;
            run.state = 'complete';
            run.endedAt = Date.now();
            if (run.steps[0]) {
              run.steps[0].status = 'complete';
              run.steps[0].endedAt = run.endedAt;
            }
            this.persistStatus(run);
            this.opts.bus.emit('subagent:async-complete', { runId: run.runId });
            this.opts.onBackgroundNotice(`Background task completed: **${run.agent}**\n\n${out}`);
          } catch (err) {
            const em = err instanceof Error ? err.message : String(err);
            run.state = run.ac.signal.aborted ? 'stopped' : 'failed';
            run.error = em;
            run.endedAt = Date.now();
            if (run.steps[0]) {
              run.steps[0].status = run.state;
              run.steps[0].error = em;
              run.steps[0].endedAt = run.endedAt;
            }
            this.persistStatus(run);
            this.opts.bus.emit('subagent:async-complete', { runId: run.runId });
            if (run.state === 'failed') {
              this.opts.onBackgroundNotice(`Background task failed: **${run.agent}**\n\n${em}`);
            }
          }
        })();
        return `Resumed subagent \`${run.runId}\` (**${run.agent}**) in background.`;
      }

      const out = await this.executeChildLoop({
        agent: run.agent,
        goal: msg,
        cwd: run.cwd,
        signal,
        tracked: run,
        stepIndex: 0,
        transcriptFile: run.transcriptFile,
        resumeFrom: run,
      });
      run.state = 'complete';
      run.endedAt = Date.now();
      this.persistStatus(run);
      return out;
    }

    throw new Error(`Unsupported subagent action: ${action}`);
  }

  private resolveTargetRun(id: string, stepIndex?: number): ActiveSubagentRun | undefined {
    const run = this.runs.get(id);
    if (!run) return undefined;
    if (run.mode === 'workflow' && typeof stepIndex === 'number') {
      const childId = run.steps[stepIndex]?.runId;
      if (childId && this.runs.has(childId)) return this.runs.get(childId);
    }
    return run;
  }

  private summarizeRun(run: ActiveSubagentRun, tailLines = 0): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: run.runId,
      mode: run.mode,
      agent: run.agent,
      state: run.state,
      goal: run.goal.slice(0, 240),
      startedAt: new Date(run.startedAt).toISOString(),
      ...(run.endedAt ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
      ...(run.error ? { error: run.error } : {}),
      steps: run.steps.map((s) => ({
        label: s.label ?? s.agent,
        status: s.status,
        runId: s.runId,
        turns: s.turnCount,
        tools: s.toolCount,
        currentTool: s.currentTool,
        recentOutput: s.recentOutput?.slice(-2),
        ...(s.error ? { error: s.error } : {}),
      })),
    };
    if (tailLines > 0 && run.savedTranscript?.length) {
      base.recentMessages = run.savedTranscript.slice(-Math.min(tailLines, 20)).map((m) => ({
        role: m.role,
        text: m.blocks
          .map((b) => (b.type === 'text' ? b.text : b.type === 'tool_call' ? `[tool:${b.name}]` : ''))
          .filter(Boolean)
          .join(' ')
          .slice(0, 300),
      }));
    } else if (run.lastOutput) {
      base.output = run.lastOutput.slice(0, 1500);
    }
    return base;
  }

  // ---------------- Single, Batch & Workflow Runners ----------------

  private startBackgroundSingle(cfg: {
    agent: string;
    goal: string;
    displayGoal: string;
    cwd: string;
    outputFile?: string;
    modelOverride?: string;
    timeoutMs?: number;
  }): string {
    const runId = `sub_${randomId(10)}`;
    const now = Date.now();
    const childSessionFile = this.childTranscriptPath(runId);
    const ac = new AbortController();
    const model = this.pickSubagentModel(cfg.modelOverride);

    const step: StepStatus = {
      agent: cfg.agent,
      label: cfg.agent,
      description: cfg.displayGoal.slice(0, 240),
      status: 'running',
      runId,
      startedAt: now,
      model: `${model.provider}/${model.id}`,
      turnCount: 0,
      toolCount: 0,
      recentTools: [],
      recentOutput: [],
      lastActivityAt: now,
      sessionFile: childSessionFile,
    };

    const run: ActiveSubagentRun = {
      runId,
      mode: 'single',
      agent: cfg.agent,
      goal: cfg.displayGoal,
      cwd: cfg.cwd,
      state: 'running',
      startedAt: now,
      ac,
      steps: [step],
      childRunIds: [],
      steerQueue: [],
      transcriptFile: childSessionFile,
    };
    this.runs.set(runId, run);
    this.persistStatus(run);
    this.opts.bus.emit('subagent:async-started', { runId });

    void (async () => {
      const signal = combineSignals(ac.signal, cfg.timeoutMs ? AbortSignal.timeout(cfg.timeoutMs) : undefined);
      try {
        const summary = await this.executeChildLoop({
          agent: cfg.agent,
          goal: cfg.goal,
          cwd: cfg.cwd,
          outputFile: cfg.outputFile,
          modelOverride: cfg.modelOverride,
          signal,
          tracked: run,
          stepIndex: 0,
          transcriptFile: childSessionFile,
        });
        if ((run.state as string) === 'stopped') return;
        run.state = 'complete';
        run.endedAt = Date.now();
        run.lastOutput = summary;
        step.status = 'complete';
        step.endedAt = run.endedAt;
        this.persistStatus(run);
        this.opts.bus.emit('subagent:async-complete', { runId });
        this.opts.onBackgroundNotice(`Background task completed: **${cfg.agent}**\n\n${summary}`);
      } catch (err) {
        if ((run.state as string) === 'stopped' || ac.signal.aborted) {
          run.state = 'stopped';
          run.endedAt = Date.now();
          step.status = 'stopped';
          step.endedAt = run.endedAt;
          this.persistStatus(run);
          this.opts.bus.emit('subagent:async-complete', { runId });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        run.state = 'failed';
        run.error = msg;
        run.endedAt = Date.now();
        step.status = 'failed';
        step.error = msg;
        step.endedAt = run.endedAt;
        this.persistStatus(run);
        this.opts.bus.emit('subagent:async-complete', { runId });
        this.opts.onBackgroundNotice(`Background task failed: **${cfg.agent}**\n\n${msg}`);
      }
    })();

    return runId;
  }

  private createWorkflowEnvelope(label: string, cwd: string): ActiveSubagentRun {
    const runId = `wf_${randomId(10)}`;
    const now = Date.now();
    const run: ActiveSubagentRun = {
      runId,
      mode: 'workflow',
      agent: 'workflow',
      goal: label,
      cwd,
      state: 'running',
      startedAt: now,
      ac: new AbortController(),
      steps: [],
      childRunIds: [],
      steerQueue: [],
    };
    this.runs.set(runId, run);
    this.persistStatus(run);
    this.opts.bus.emit('subagent:async-started', { runId });
    return run;
  }

  private async runWorkflowChildStep(
    wfRun: ActiveSubagentRun,
    spec: SubagentTaskSpec,
    stepIdx: number,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
    outerSignal?: AbortSignal,
  ): Promise<WorkflowStepResult> {
    const agent = String(spec.agent ?? 'worker').trim() || 'worker';
    const key = String(spec.key ?? `${agent}-${stepIdx + 1}`).trim() || `step-${stepIdx + 1}`;
    const rawGoal = String(spec.task ?? spec.goal ?? spec.prompt ?? '').trim();
    const combinedCtx = [defaults.sharedContext, spec.context?.trim()].filter(Boolean).join('\n\n');
    const fullGoal = combinedCtx ? `${combinedCtx}\n\n${rawGoal}` : rawGoal;
    const childCwd = spec.cwd ? resolve(defaults.cwd, spec.cwd) : defaults.cwd;
    const outputFile = spec.output ? resolve(childCwd, spec.output) : undefined;
    const modelOverride = spec.model ?? defaults.modelOverride;
    const timeoutMs = spec.timeoutMs ?? defaults.timeoutMs;

    const childRunId = `sub_${randomId(10)}`;
    const childFile = this.childTranscriptPath(childRunId);
    const now = Date.now();
    const model = this.pickSubagentModel(modelOverride);

    const childStep: StepStatus = {
      agent,
      label: key,
      workflowKey: key,
      description: rawGoal.slice(0, 240),
      status: 'running',
      runId: childRunId,
      startedAt: now,
      model: `${model.provider}/${model.id}`,
      turnCount: 0,
      toolCount: 0,
      recentTools: [],
      recentOutput: [],
      lastActivityAt: now,
      sessionFile: childFile,
    };
    const childRun: ActiveSubagentRun = {
      runId: childRunId,
      mode: 'single',
      parentWorkflowRunId: wfRun.runId,
      agent,
      goal: rawGoal || key,
      cwd: childCwd,
      state: 'running',
      startedAt: now,
      ac: new AbortController(),
      steps: [childStep],
      childRunIds: [],
      steerQueue: [],
      transcriptFile: childFile,
    };

    wfRun.childRunIds.push(childRunId);
    wfRun.steps[stepIdx] = {
      agent,
      label: key,
      workflowKey: key,
      status: 'running',
      runId: childRunId,
      startedAt: now,
    };
    this.runs.set(childRunId, childRun);
    this.persistStatus(childRun);
    this.persistStatus(wfRun);

    const sig = combineSignals(
      combineSignals(wfRun.ac.signal, childRun.ac.signal),
      combineSignals(outerSignal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
    );

    try {
      const out = await this.executeChildLoop({
        agent,
        goal: fullGoal,
        cwd: childCwd,
        outputFile,
        modelOverride,
        signal: sig,
        tracked: childRun,
        stepIndex: 0,
        transcriptFile: childFile,
      });
      const ended = Date.now();
      childRun.state = 'complete';
      childRun.endedAt = ended;
      childRun.lastOutput = out;
      childStep.status = 'complete';
      childStep.endedAt = ended;
      wfRun.steps[stepIdx]!.status = 'complete';
      wfRun.steps[stepIdx]!.endedAt = ended;
      this.persistStatus(childRun);
      this.persistStatus(wfRun);
      return { key, runId: childRunId, agent, status: 'complete', output: out, text: out };
    } catch (err) {
      const ended = Date.now();
      const isStopped = wfRun.ac.signal.aborted || childRun.ac.signal.aborted || Boolean(outerSignal?.aborted);
      const msg = err instanceof Error ? err.message : String(err);
      childRun.state = isStopped ? 'stopped' : 'failed';
      childRun.error = msg;
      childRun.endedAt = ended;
      childStep.status = childRun.state;
      childStep.error = msg;
      childStep.endedAt = ended;
      wfRun.steps[stepIdx]!.status = childRun.state;
      wfRun.steps[stepIdx]!.error = msg;
      wfRun.steps[stepIdx]!.endedAt = ended;
      this.persistStatus(childRun);
      this.persistStatus(wfRun);
      return { key, runId: childRunId, agent, status: childRun.state, output: '', text: '', error: msg };
    }
  }

  private startBackgroundBatch(
    specs: SubagentTaskSpec[],
    parallel: boolean,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
  ): string {
    const wfRun = this.createWorkflowEnvelope(
      specs.map((s, i) => s.key ?? s.agent ?? `step-${i + 1}`).join(', '),
      defaults.cwd,
    );
    void (async () => {
      try {
        const summary = await this.runBatchOnEnvelope(wfRun, specs, parallel, defaults);
        if ((wfRun.state as string) === 'stopped') return;
        wfRun.state = 'complete';
        wfRun.endedAt = Date.now();
        wfRun.lastOutput = summary;
        this.persistStatus(wfRun);
        this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
        this.opts.onBackgroundNotice(`Background task completed: **workflow**\n\n${summary}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        wfRun.state = wfRun.ac.signal.aborted ? 'stopped' : 'failed';
        wfRun.error = msg;
        wfRun.endedAt = Date.now();
        this.persistStatus(wfRun);
        this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
        if (wfRun.state === 'failed') {
          this.opts.onBackgroundNotice(`Background task failed: **workflow**\n\n${msg}`);
        }
      }
    })();
    return wfRun.runId;
  }

  private async executeBatch(
    specs: SubagentTaskSpec[],
    parallel: boolean,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string> {
    const wfRun = this.createWorkflowEnvelope(
      specs.map((s, i) => s.key ?? s.agent ?? `step-${i + 1}`).join(', '),
      defaults.cwd,
    );
    try {
      const out = await this.runBatchOnEnvelope(wfRun, specs, parallel, defaults, defaults.signal);
      wfRun.state = 'complete';
      wfRun.endedAt = Date.now();
      wfRun.lastOutput = out;
      this.persistStatus(wfRun);
      this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
      return out;
    } catch (err) {
      wfRun.state = 'failed';
      wfRun.error = err instanceof Error ? err.message : String(err);
      wfRun.endedAt = Date.now();
      this.persistStatus(wfRun);
      this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
      throw err;
    }
  }

  private async runBatchOnEnvelope(
    wfRun: ActiveSubagentRun,
    specs: SubagentTaskSpec[],
    parallel: boolean,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<string> {
    wfRun.steps = specs.map((s, i) => ({
      agent: s.agent ?? 'worker',
      label: s.key ?? s.agent ?? `step-${i + 1}`,
      workflowKey: s.key ?? `step-${i + 1}`,
      status: parallel ? 'running' : 'pending',
    }));
    this.persistStatus(wfRun);

    let results: WorkflowStepResult[];
    if (parallel) {
      results = await Promise.all(specs.map((s, i) => this.runWorkflowChildStep(wfRun, s, i, defaults, signal)));
    } else {
      results = [];
      for (let i = 0; i < specs.length; i++) {
        if (wfRun.ac.signal.aborted || signal?.aborted) break;
        results.push(await this.runWorkflowChildStep(wfRun, specs[i]!, i, defaults, signal));
      }
    }

    return results
      .map((r) =>
        r.status === 'complete'
          ? `### [${r.key}] (${r.agent}) — completed\n${r.output}`
          : `### [${r.key}] (${r.agent}) — ${r.status}\nError: ${r.error ?? 'unknown'}`,
      )
      .join('\n\n');
  }

  private startBackgroundWorkflowScript(
    scriptSource: string,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
  ): string {
    const wfRun = this.createWorkflowEnvelope('workflow', defaults.cwd);
    void (async () => {
      try {
        const out = await this.runWorkflowScriptOnEnvelope(wfRun, scriptSource, defaults);
        if ((wfRun.state as string) === 'stopped') return;
        wfRun.state = 'complete';
        wfRun.endedAt = Date.now();
        wfRun.lastOutput = out;
        this.persistStatus(wfRun);
        this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
        this.opts.onBackgroundNotice(`Background task completed: **workflow**\n\n${out}`);
      } catch (err) {
        if ((wfRun.state as string) === 'stopped' || wfRun.ac.signal.aborted) {
          wfRun.state = 'stopped';
          wfRun.endedAt = Date.now();
          this.persistStatus(wfRun);
          this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        wfRun.state = 'failed';
        wfRun.error = msg;
        wfRun.endedAt = Date.now();
        this.persistStatus(wfRun);
        this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
        this.opts.onBackgroundNotice(`Background task failed: **workflow**\n\n${msg}`);
      }
    })();
    return wfRun.runId;
  }

  private async executeWorkflowScript(
    scriptSource: string,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<string> {
    const wfRun = this.createWorkflowEnvelope('workflow', defaults.cwd);
    try {
      const out = await this.runWorkflowScriptOnEnvelope(wfRun, scriptSource, defaults, signal);
      wfRun.state = 'complete';
      wfRun.endedAt = Date.now();
      wfRun.lastOutput = out;
      this.persistStatus(wfRun);
      this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
      return out;
    } catch (err) {
      wfRun.state = 'failed';
      wfRun.error = err instanceof Error ? err.message : String(err);
      wfRun.endedAt = Date.now();
      this.persistStatus(wfRun);
      this.opts.bus.emit('subagent:async-complete', { runId: wfRun.runId });
      throw err;
    }
  }

  private async runWorkflowScriptOnEnvelope(
    wfRun: ActiveSubagentRun,
    scriptSource: string,
    defaults: { cwd: string; sharedContext: string; modelOverride?: string; timeoutMs?: number },
    outerSignal?: AbortSignal,
  ): Promise<string> {
    const fn = new AsyncFunction('runs', 'context', scriptSource);
    const seenKeys = new Map<string, WorkflowStepResult>();

    const runsApi = {
      has: (key: string) => seenKeys.has(key),
      get: (key: string) => seenKeys.get(key),
      run: async (spec: SubagentTaskSpec) => {
        const idx = wfRun.steps.length;
        wfRun.steps.push({
          agent: spec.agent ?? 'worker',
          label: spec.key ?? spec.agent ?? `step-${idx + 1}`,
          workflowKey: spec.key ?? `step-${idx + 1}`,
          status: 'running',
        });
        this.persistStatus(wfRun);
        const res = await this.runWorkflowChildStep(wfRun, spec, idx, defaults, outerSignal);
        seenKeys.set(res.key, res);
        return res;
      },
      all: async (specs: SubagentTaskSpec[]) => {
        const baseIdx = wfRun.steps.length;
        for (let i = 0; i < specs.length; i++) {
          const s = specs[i]!;
          wfRun.steps.push({
            agent: s.agent ?? 'worker',
            label: s.key ?? s.agent ?? `step-${baseIdx + i + 1}`,
            workflowKey: s.key ?? `step-${baseIdx + i + 1}`,
            status: 'running',
          });
        }
        this.persistStatus(wfRun);
        const results = await Promise.all(
          specs.map((s, i) => this.runWorkflowChildStep(wfRun, s, baseIdx + i, defaults, outerSignal)),
        );
        for (const r of results) seenKeys.set(r.key, r);
        return results;
      },
    };

    const ret = await fn(runsApi, { cwd: defaults.cwd, sharedContext: defaults.sharedContext });
    if (typeof ret === 'string') return ret;
    if (ret === undefined) {
      return `Workflow completed (${wfRun.steps.length} step(s)).\n\n` +
        [...seenKeys.values()].map((r) => `### [${r.key}]\n${r.output || r.error || ''}`).join('\n\n');
    }
    return JSON.stringify(ret, null, 2);
  }

  // ---------------- Child Agent Execution Loop ----------------

  private async executeChildLoop(cfg: {
    agent: string;
    goal: string;
    cwd: string;
    outputFile?: string;
    modelOverride?: string;
    signal?: AbortSignal;
    tracked?: ActiveSubagentRun;
    stepIndex?: number;
    transcriptFile?: string;
    resumeFrom?: ActiveSubagentRun;
  }): Promise<string> {
    const { agent, goal, cwd, signal, tracked, transcriptFile, resumeFrom } = cfg;
    const step = tracked?.steps[cfg.stepIndex ?? 0];
    const profiles = discoverAgentProfiles(cwd, this.opts.agentDir);
    const profile = profiles.get(agent);
    const model = this.pickSubagentModel(cfg.modelOverride ?? profile?.model);
    const thinking = this.opts.getThinking();

    const tools = [
      ...createCoreCodingTools(cwd),
      createBrowserTool({
        nopearHome: this.opts.nopearHome,
        clientBrowser: this.opts.clientBrowser,
        workerId: this.opts.workerId,
        sessionId: this.opts.sessionId,
      }),
    ];
    const toolByName = new Map(tools.map((t) => [t.name, t]));
    const llmTools = tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    const roleSection = profile
      ? `\n\n# Subagent Role: ${profile.name}\n${profile.systemPrompt}`
      : `\n\nYou are running as focused subagent "${agent}" in ${cwd}. Complete the delegated goal concisely and return a clear final summary.`;
    const sysPrompt = `${this.opts.getSystemPrompt()}${roleSection}`;

    const llmMessages: LlmMessage[] = resumeFrom?.savedLlmMessages
      ? [...resumeFrom.savedLlmMessages, { role: 'user', content: [{ type: 'text', text: goal }] }]
      : [{ role: 'user', content: [{ type: 'text', text: goal }] }];

    const transcript: Message[] = resumeFrom?.savedTranscript ? [...resumeFrom.savedTranscript] : [];
    transcript.push({
      id: shortHexId(),
      sessionId: this.opts.sessionId,
      role: 'user',
      blocks: [{ type: 'text', text: goal }],
      ts: new Date().toISOString(),
      status: 'complete',
    });

    const syncSaved = async () => {
      if (tracked) {
        tracked.savedLlmMessages = llmMessages;
        tracked.savedTranscript = transcript;
      }
      if (transcriptFile) {
        mkdirSync(dirname(transcriptFile), { recursive: true });
        await writeNativeTranscript(transcriptFile, transcript).catch(() => {});
      }
    };
    await syncSaved();

    let lastText = '';

    for (let turn = 0; turn < MAX_SUBAGENT_TURNS; turn++) {
      if (signal?.aborted) throw new Error('aborted');

      // Drain any mid-run steering messages queued via `subagent({ action: "steer", id, message })`
      if (tracked && tracked.steerQueue.length > 0) {
        const steered = tracked.steerQueue.splice(0).join('\n\n');
        llmMessages.push({ role: 'user', content: [{ type: 'text', text: steered }] });
        transcript.push({
          id: shortHexId(),
          sessionId: this.opts.sessionId,
          role: 'user',
          blocks: [{ type: 'text', text: steered }],
          ts: new Date().toISOString(),
          status: 'complete',
        });
        await syncSaved();
      }

      if (tracked && step) {
        step.turnCount = (step.turnCount ?? 0) + 1;
        step.lastActivityAt = Date.now();
        this.persistStatus(tracked);
      }

      // Stream child turn so `recentOutput` updates live and aborts take effect immediately
      const contentParts: LlmContentPart[] = [];
      let streamError: string | null = null;
      let streamAborted = false;

      const stream = this.opts.models.streamSimple(
        model,
        { systemPrompt: sysPrompt, messages: llmMessages, tools: llmTools },
        {
          ...(model.reasoning && thinking !== 'off' ? { reasoning: thinking } : {}),
          signal,
        },
      );

      let liveText = '';
      let lastLivePersist = 0;
      for await (const ev of stream) {
        if (ev.type === 'text_delta') {
          liveText += ev.delta;
          if (tracked && step && Date.now() - lastLivePersist > 400 && liveText.trim()) {
            lastLivePersist = Date.now();
            step.lastActivityAt = Date.now();
            step.recentOutput = [...(step.recentOutput ?? []).slice(-2), liveText.trim().slice(-240)];
            this.persistStatus(tracked);
          }
        } else if (ev.type === 'done') {
          contentParts.splice(0, contentParts.length, ...ev.message.content);
        } else if (ev.type === 'error') {
          if (ev.reason === 'aborted') streamAborted = true;
          else streamError = ev.error.errorMessage;
        }
      }

      if (streamAborted || signal?.aborted) throw new Error('aborted');
      if (streamError) throw new Error(streamError);

      llmMessages.push({
        role: 'assistant',
        content: contentParts,
        stopReason: contentParts.some((c) => c.type === 'toolCall') ? 'toolUse' : 'stop',
      });

      const blocks: Block[] = [];
      const toolCalls: Array<Extract<LlmContentPart, { type: 'toolCall' }>> = [];
      let turnText = '';
      for (const c of contentParts) {
        if (c.type === 'thinking' && c.thinking) blocks.push({ type: 'thinking', text: c.thinking });
        else if (c.type === 'text' && c.text) {
          blocks.push({ type: 'text', text: c.text });
          turnText += c.text;
        } else if (c.type === 'toolCall') {
          blocks.push({ type: 'tool_call', id: c.id, name: c.name, input: c.arguments });
          toolCalls.push(c);
        }
      }
      if (turnText.trim()) lastText = turnText.trim();

      transcript.push({
        id: shortHexId(),
        sessionId: this.opts.sessionId,
        role: 'assistant',
        blocks,
        ts: new Date().toISOString(),
        status: 'complete',
        model: `${model.provider}/${model.id}`,
      });
      await syncSaved();

      if (tracked && step && turnText.trim()) {
        step.recentOutput = [...(step.recentOutput ?? []).slice(-3), turnText.trim().slice(0, 240)];
        this.persistStatus(tracked);
      }

      if (toolCalls.length === 0) {
        // Check one final time if a steer message arrived right as the turn finished
        if (tracked && tracked.steerQueue.length > 0) continue;
        const finalOut = lastText || '(subagent completed with no text output)';
        if (cfg.outputFile) {
          try {
            mkdirSync(dirname(cfg.outputFile), { recursive: true });
            writeFileSync(cfg.outputFile, finalOut, 'utf8');
          } catch {
            // Non-fatal if output path cannot be written
          }
        }
        return finalOut;
      }

      for (const tc of toolCalls) {
        if (signal?.aborted) throw new Error('aborted');
        const tool = toolByName.get(tc.name);
        if (tracked && step) {
          step.currentTool = tc.name;
          step.currentToolArgs = JSON.stringify(tc.arguments ?? {}).slice(0, 160);
          step.toolCount = (step.toolCount ?? 0) + 1;
          step.lastActivityAt = Date.now();
          this.persistStatus(tracked);
        }

        let textOut = '';
        let isError = false;
        let resultParts: LlmContentPart[] = [];
        if (!tool) {
          isError = true;
          textOut = `Unknown tool: ${tc.name}`;
          resultParts = [{ type: 'text', text: textOut }];
        } else {
          try {
            const execRes = await tool.execute(tc.id, tc.arguments ?? {}, signal, undefined, {
              cwd,
              sessionId: this.opts.sessionId,
              signal: signal ?? new AbortController().signal,
            });
            const normalized = await normalizeImageBlocks(execRes.content);
            isError = Boolean(execRes.isError);
            textOut = normalized
              .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
              .map((p) => p.text)
              .join('\n');
            resultParts = normalized.map((p) =>
              p.type === 'image' ? { type: 'image', data: p.data, mimeType: p.mimeType } : { type: 'text', text: p.text },
            );
          } catch (err) {
            if (signal?.aborted) throw new Error('aborted');
            isError = true;
            textOut = err instanceof Error ? err.message : String(err);
            resultParts = [{ type: 'text', text: textOut }];
          }
        }

        if (tracked && step) {
          step.recentTools = [...(step.recentTools ?? []).slice(-5), { tool: tc.name, args: step.currentToolArgs }];
          delete step.currentTool;
          delete step.currentToolArgs;
          this.persistStatus(tracked);
        }

        llmMessages.push({
          role: 'toolResult',
          toolCallId: tc.id,
          toolName: tc.name,
          content: resultParts,
          isError,
        });

        transcript.push({
          id: shortHexId(),
          sessionId: this.opts.sessionId,
          role: 'tool',
          blocks: [{ type: 'tool_result', toolCallId: tc.id, toolName: tc.name, text: textOut, isError }],
          ts: new Date().toISOString(),
          status: 'complete',
        });
        await syncSaved();
      }
    }

    return lastText || '(subagent reached maximum turn limit)';
  }

  dispose(): void {
    this.unsubRpc();
    for (const r of this.runs.values()) {
      if (r.state === 'running') {
        r.state = 'stopped';
        r.ac.abort();
      }
    }
    this.runs.clear();
  }
}
