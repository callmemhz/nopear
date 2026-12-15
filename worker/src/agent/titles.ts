// Session titles. A new session starts with its first prompt cut to 40 characters (`prompt`). After the first completed
// reply the worker asks a fast credentialed model (or the session's own runtime) for a short topic title (`auto`).
// The agent can rename its session with the `session_rename` tool (`agent`), and a rename from a client is `user`.
// Precedence: user > agent > auto > prompt; a lower source never overwrites a higher one.
import type { ModelRuntime, RegisteredModel } from './models';
import { defineTool, type ToolDefinition } from './tools/types';

export type TitleSource = 'prompt' | 'auto' | 'agent' | 'user';
const RANK: Record<TitleSource, number> = { prompt: 0, auto: 1, agent: 2, user: 3 };
export const TITLE_MAX_CHARS = 40;
export const SESSION_RENAME_TOOL = 'session_rename';

/** Whether a title from `next` may replace the current one (missing source = a legacy first-prompt title). */
export function canRetitle(current: TitleSource | undefined, next: TitleSource): boolean {
  return RANK[next] >= RANK[current ?? 'prompt'];
}

/** Only sessions still showing their first prompt get an automatic title. */
export function wantsAutoTitle(current: TitleSource | undefined): boolean {
  return (current ?? 'prompt') === 'prompt';
}

/** Model output / agent input → a one-line title: no quotes, markdown or trailing punctuation; '' if nothing usable. */
export function cleanTitle(raw: string): string {
  const line = raw.split('\n').map((l) => l.trim()).find((l) => l) ?? '';
  const Q = '"\'“”‘’「」『』《》';
  const PUNCT = '。.!！?？,，;；:：、';
  let t = line.replace(/[*_`]/g, '').replace(/^[#>\-\s]+/, '').trim();
  t = t.replace(/^(?:title|标题)\s*[:：]\s*/i, '');
  // quotes and trailing punctuation can wrap each other ("「标题」。"): peel both until stable
  for (let prev = ''; prev !== t;) {
    prev = t;
    t = t.trim();
    while (t && Q.includes(t[0]!)) t = t.slice(1);
    while (t && (Q.includes(t.at(-1)!) || PUNCT.includes(t.at(-1)!))) t = t.slice(0, -1);
  }
  return [...t].slice(0, TITLE_MAX_CHARS).join('');
}

export const AUTO_TITLE_SYSTEM = [
  'You name chat sessions. Reply with the title only — no quotes, no trailing punctuation, no explanation.',
  'At most 16 Chinese characters or 8 English words. Use the language of the user\'s message.',
  'Describe the task or topic concretely (e.g. "爬山游戏改赛璐璐画风", "Fix tunnel reconnect loop").',
].join(' ');

/** The single user turn sent to the title model: the opening exchange, both sides capped. */
export function autoTitlePrompt(firstUser: string, firstReply: string): string {
  const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const reply = firstReply.trim();
  // No reply yet (the run failed, or only called tools): the request alone names the task well enough.
  return `User:\n${cap(firstUser.trim(), 1500)}\n\n${reply ? `Assistant:\n${cap(reply, 1500)}\n\n` : ''}Title:`;
}

/** Agent tool: rename the current session. `rename` returns null when applied, or the reason it was refused. */
export function createSessionRenameTool(o: { rename: (title: string) => Promise<string | null> }): ToolDefinition {
  return defineTool({
    name: SESSION_RENAME_TOOL,
    label: 'Rename session',
    description: '修改当前会话的标题（显示在会话列表里）。在话题明确、或对话方向明显变了、而现标题不能概括时使用；'
      + '标题要短（不超过 16 个字），具体描述任务。用户手动改过的标题不会被覆盖。'
      + ' Rename this session (the title shown in the session list); keep it short and concrete.',
    parameters: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'New title, ≤16 Chinese characters / 8 English words' },
      },
    },
    async execute(_toolCallId, params) {
      const title = cleanTitle(String((params as { title?: unknown }).title ?? ''));
      if (!title) throw new Error('title is empty');
      const refused = await o.rename(title);
      return { content: [{ type: 'text', text: refused ?? `会话标题已改为「${title}」` }], details: {} };
    },
  }) as unknown as ToolDefinition;
}

const DEAD_MODEL_COOLDOWN_MS = 15 * 60_000;
const deadModelUntil = new Map<string, number>();

function modelKey(m: RegisteredModel): string {
  return `${m.provider}/${m.id}`;
}

function isPermanentModelFailure(errMessage: string | undefined): boolean {
  if (!errMessage) return false;
  return /HTTP (?:401|403|404)\b|no longer available|Invalid Authentication|ip_forbidden|not in the allowlist/i.test(
    errMessage,
  );
}

function scoreTitleCandidate(m: RegisteredModel): number {
  if (m.api === 'custom') return 100;
  const id = m.id.toLowerCase();
  const provider = m.provider.toLowerCase();
  if (id.includes('toolcall')) return -50;
  let score = 0;
  if (provider !== 'openrouter-free' && !id.endsWith(':free')) score += 40;
  if (/flash|haiku|fable|mini|gpt-4\.1|deepseek-chat|lightning|nano/.test(id)) score += 30;
  else if (/sonnet|gemma|v3/.test(id)) score += 15;
  if (m.api === 'openai-responses') score -= 25;
  return score;
}

/**
 * Order available authenticated models for fast, low-cost automatic session naming.
 * When `preferred` is given (e.g. a NoPear API session's active model), it is tried first,
 * followed by fast fallback models in case the primary model errors, rate-limits, or times out.
 */
export function rankAutoTitleModels(
  available: readonly RegisteredModel[],
  preferred?: RegisteredModel,
  now = Date.now(),
): RegisteredModel[] {
  const seen = new Set<string>();
  const out: RegisteredModel[] = [];

  if (preferred) {
    seen.add(modelKey(preferred));
    out.push(preferred);
  }

  const authed = available
    .filter((m) => m.hasAuth && !seen.has(modelKey(m)))
    .filter((m) => (deadModelUntil.get(modelKey(m)) ?? 0) <= now)
    .sort((a, b) => scoreTitleCandidate(b) - scoreTitleCandidate(a));

  for (const m of authed) {
    seen.add(modelKey(m));
    out.push(m);
  }
  return out;
}

export async function completeAutoTitle(
  models: ModelRuntime,
  firstUser: string,
  firstReply: string,
  opts: {
    preferredModel?: RegisteredModel;
    sessionId: string;
    tryNum: number;
    maxTries: number;
    maxTokens?: number;
    timeoutMs?: number;
    maxCandidates?: number;
  },
): Promise<string> {
  const candidates = rankAutoTitleModels(models.getAvailableSnapshot(), opts.preferredModel).slice(
    0,
    opts.maxCandidates ?? 3,
  );
  if (candidates.length === 0) return '';

  const prompt = autoTitlePrompt(firstUser, firstReply);
  const maxTokens = opts.maxTokens ?? 1024;
  const perCallTimeout = opts.timeoutMs ?? 18_000;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i]!;
    try {
      const res = await models.completeSimple(
        model,
        {
          systemPrompt: AUTO_TITLE_SYSTEM,
          messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
        },
        {
          maxTokens,
          reasoning: 'off',
          signal: AbortSignal.timeout(perCallTimeout),
        },
      );
      if (res.stopReason === 'error' || res.stopReason === 'aborted') {
        if (isPermanentModelFailure(res.errorMessage)) {
          deadModelUntil.set(modelKey(model), Date.now() + DEAD_MODEL_COOLDOWN_MS);
        }
        if (i === candidates.length - 1) {
          console.warn(
            `[nopear] auto title: no title from ${model.provider}/${model.id} (${opts.sessionId}, try ${opts.tryNum}/${opts.maxTries}): ${res.stopReason}${res.errorMessage ? ` ${res.errorMessage.slice(0, 200)}` : ''}`,
          );
        }
        continue;
      }
      const rawText = res.content
        .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
        .map((c) => c.text)
        .join('');
      const title = cleanTitle(rawText);
      if (title) return title;
      if (i === candidates.length - 1) {
        console.warn(
          `[nopear] auto title: no title from ${model.provider}/${model.id} (${opts.sessionId}, try ${opts.tryNum}/${opts.maxTries}): ${res.stopReason}`,
        );
      }
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (isPermanentModelFailure(msg)) {
        deadModelUntil.set(modelKey(model), Date.now() + DEAD_MODEL_COOLDOWN_MS);
      }
      if (i === candidates.length - 1) {
        console.warn(
          `[nopear] auto title failed (${opts.sessionId}, try ${opts.tryNum}/${opts.maxTries}): ${msg}`,
        );
      }
    }
  }
  return '';
}
