// Zero-dependency scripted test model provider (`NOPEAR_TEST_FAUX=1`: provider "faux", model "faux/echo").
// Also exports `fauxProvider` / helpers so existing test suites can script custom responses cleanly without @earendil-works/pi-ai.
import { randomId } from '@nopear/core/crypto';
import type {
  CustomProviderDriver,
  LlmAssistantOutput,
  LlmContentPart,
  LlmContext,
  LlmMessage,
  LlmStreamEvent,
  LlmStreamOptions,
  ModelRuntime,
  RegisteredModel,
} from './models';

const registered = new WeakSet<ModelRuntime>();

export type FauxResponseFactory = (
  context: LlmContext,
  options?: LlmStreamOptions,
) => LlmAssistantOutput | Promise<LlmAssistantOutput>;

export function fauxText(text: string): Extract<LlmContentPart, { type: 'text' }> {
  return { type: 'text', text };
}

export function fauxThinking(thinking: string): Extract<LlmContentPart, { type: 'thinking' }> {
  return { type: 'thinking', thinking };
}

export function fauxToolCall(
  name: string,
  args: Record<string, unknown> = {},
  id = `tc_${randomId(6)}`,
): Extract<LlmContentPart, { type: 'toolCall' }> {
  return { type: 'toolCall', id, name, arguments: args };
}

export function fauxAssistantMessage(
  content: string | LlmContentPart | LlmContentPart[],
  extra: Partial<Omit<LlmAssistantOutput, 'role' | 'content'>> = {},
): LlmAssistantOutput {
  const parts: LlmContentPart[] =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content
        : [content];
  const hasTool = parts.some((p) => p.type === 'toolCall');
  return {
    role: 'assistant',
    content: parts,
    stopReason: extra.stopReason ?? (hasTool ? 'toolUse' : 'stop'),
    ...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
    ...(extra.usage ? { usage: extra.usage } : {}),
  };
}

export function fauxProvider(cfg: {
  provider: string;
  models: Array<{
    id: string;
    name?: string;
    reasoning?: boolean;
    input?: Array<'text' | 'image'>;
    contextWindow?: number;
    maxTokens?: number;
  }>;
  tokensPerSecond?: number;
}): {
  provider: CustomProviderDriver;
  setResponses: (list: Array<LlmAssistantOutput | FauxResponseFactory>) => void;
  appendResponses: (list: Array<LlmAssistantOutput | FauxResponseFactory>) => void;
} {
  let queue: Array<LlmAssistantOutput | FauxResponseFactory> = [];

  const driver: CustomProviderDriver = {
    provider: cfg.provider,
    models: cfg.models,
    stream(model: RegisteredModel, context: LlmContext, options?: LlmStreamOptions): AsyncIterable<LlmStreamEvent> {
      return {
        async *[Symbol.asyncIterator]() {
          try {
            if (options?.signal?.aborted) {
              yield { type: 'error', reason: 'aborted', error: { errorMessage: 'aborted', stopReason: 'aborted' } };
              return;
            }
            const next = queue.shift();
            if (!next) {
              yield {
                type: 'error',
                reason: 'error',
                error: { errorMessage: `No scripted response left for ${cfg.provider}`, stopReason: 'error' },
              };
              return;
            }

            let aborted = false;
            const onAbort = () => { aborted = true; };
            options?.signal?.addEventListener('abort', onAbort, { once: true });

            let resolved: LlmAssistantOutput;
            try {
              resolved = typeof next === 'function' ? await next(context, options) : structuredClone(next);
            } finally {
              options?.signal?.removeEventListener('abort', onAbort);
            }

            if (aborted || options?.signal?.aborted) {
              yield { type: 'error', reason: 'aborted', error: { errorMessage: 'aborted', stopReason: 'aborted' } };
              return;
            }

            if (resolved.stopReason === 'error' || resolved.stopReason === 'aborted') {
              yield {
                type: 'error',
                reason: resolved.stopReason,
                error: {
                  errorMessage: resolved.errorMessage || resolved.stopReason,
                  stopReason: resolved.stopReason,
                },
              };
              return;
            }

            const partial: LlmAssistantOutput = {
              role: 'assistant',
              content: [],
              stopReason: resolved.stopReason,
              provider: model.provider,
              model: model.id,
              usage: resolved.usage ?? { input: 10, output: 10, cost: { total: 0 } },
            };

            for (const part of resolved.content) {
              if (options?.signal?.aborted) {
                yield { type: 'error', reason: 'aborted', error: { errorMessage: 'aborted', stopReason: 'aborted' } };
                return;
              }
              const idx = partial.content.length;
              if (part.type === 'thinking') {
                partial.content.push({ type: 'thinking', thinking: '' });
                const chunks = chunkString(part.thinking, 12);
                for (const ch of chunks) {
                  (partial.content[idx] as Extract<LlmContentPart, { type: 'thinking' }>).thinking += ch;
                  yield { type: 'thinking_delta', contentIndex: idx, delta: ch, partial };
                }
              } else if (part.type === 'text') {
                partial.content.push({ type: 'text', text: '' });
                const chunks = chunkString(part.text, 12);
                const paceMs = cfg.tokensPerSecond
                  ? Math.max(1, Math.round(1000 / cfg.tokensPerSecond))
                  : chunks.length > 4
                    ? 3
                    : 0;
                for (const ch of chunks) {
                  if (paceMs > 0) await sleepAbortable(paceMs, options?.signal);
                  (partial.content[idx] as Extract<LlmContentPart, { type: 'text' }>).text += ch;
                  yield { type: 'text_delta', contentIndex: idx, delta: ch, partial };
                }
                yield { type: 'text_end', contentIndex: idx, content: part.text, partial };
              } else if (part.type === 'toolCall') {
                const tc = structuredClone(part);
                partial.content.push(tc);
                yield { type: 'toolcall_start', contentIndex: idx, partial };
                yield { type: 'toolcall_end', contentIndex: idx, toolCall: tc, partial };
              }
            }

            yield { type: 'done', message: partial };
          } catch (err) {
            const isAbort = Boolean(options?.signal?.aborted);
            const reason = isAbort ? 'aborted' : 'error';
            yield {
              type: 'error',
              reason,
              error: {
                errorMessage: err instanceof Error ? err.message : String(err),
                stopReason: reason,
              },
            };
          }
        },
      };
    },
  };

  return {
    provider: driver,
    setResponses: (list) => { queue = [...list]; },
    appendResponses: (list) => { queue.push(...list); },
  };
}

function chunkString(s: string, size: number): string[] {
  if (!s) return [];
  if (s.length <= size) return [s];
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

const textOf = (m: LlmMessage | undefined): string => {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  return m.content
    .filter((c): c is Extract<LlmContentPart, { type: 'text' }> => c.type === 'text')
    .map((c) => c.text)
    .join('');
};

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function maybeRegisterFaux(rt: ModelRuntime, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NOPEAR_TEST_FAUX !== '1' || registered.has(rt)) return;
  registered.add(rt);
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'echo', name: 'Faux Echo', reasoning: true, input: ['text', 'image'] }],
  });
  const respond: FauxResponseFactory = async (context, options) => {
    faux.appendResponses([respond]);
    const msgs = context.messages;
    const last = msgs[msgs.length - 1];
    if (last?.role === 'toolResult') {
      return fauxAssistantMessage(
        last.toolName === 'ask_user_question' ? 'answered' : `answered: ${textOf(last).slice(0, 4000)}`,
      );
    }
    const user = [...msgs].reverse().find((m) => m.role === 'user');
    const text = textOf(user);
    if (text.startsWith('ask:')) {
      return fauxAssistantMessage(
        fauxToolCall('ask_user_question', {
          questions: [
            {
              question: 'Pick one?',
              header: 'Choice',
              multiSelect: false,
              options: [{ label: 'A' }, { label: 'B' }],
            },
          ],
        }),
        { stopReason: 'toolUse' },
      );
    }
    if (text.startsWith('tool:')) {
      const rest = text.slice('tool:'.length).trim();
      const sp = rest.indexOf(' ');
      const name = sp < 0 ? rest : rest.slice(0, sp);
      const json = sp < 0 ? '' : rest.slice(sp + 1).trim();
      return fauxAssistantMessage(fauxToolCall(name, JSON.parse(json || '{}')), { stopReason: 'toolUse' });
    }
    if (text.startsWith('sys:')) return fauxAssistantMessage(`system: ${context.systemPrompt ?? ''}`);
    if (text.startsWith('slow:')) await sleepAbortable(400, options?.signal);
    return fauxAssistantMessage([fauxThinking('thinking about it'), fauxText(`echo: ${text}`)]);
  };
  faux.setResponses([respond]);
  rt.registerNativeProvider(faux.provider);
}
