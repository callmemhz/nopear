// Native collaboration tools: one pi tool per TOOL_CATALOG entry, proxied to the SaaS executor over
// the tunnel (t:'tool' carrying the calling session's id). Results go back to the model as JSON text.
import { defineTool, type ToolDefinition } from '../agent/tools/types';
import { TOOL_CATALOG, type ToolOutcome } from '@nopear/protocol';
import { prepareLocalAppDeployArgs } from './app-bundler';
import type { CollabLink } from './link';

const UNREACHABLE: ToolOutcome = { ok: false, error: { code: 'saas_unreachable', message: 'SaaS 隧道未连接' } };

export function outcomeText(out: ToolOutcome): string {
  return out.ok ? JSON.stringify(out.result, null, 2) : JSON.stringify({ error: out.error });
}

export function createCollabTools(
  link: () => CollabLink | undefined,
  sessionId: string,
  sessionCwd?: string,
  onToolDone?: (name: (typeof TOOL_CATALOG)[number]['name'], out: ToolOutcome, args?: Record<string, unknown>) => void,
): ToolDefinition[] {
  return TOOL_CATALOG.map((def) => defineTool({
    name: def.name,
    label: def.name,
    description: def.description,
    parameters: def.parameters as unknown as Record<string, unknown>,
    async execute(_toolCallId, args) {
      const l = link();
      if (!l) {
        return { content: [{ type: 'text' as const, text: outcomeText(UNREACHABLE) }], details: {} };
      }
      let wireArgs = (args ?? {}) as Record<string, unknown>;
      if (def.name === 'app_deploy') {
        try {
          wireArgs = await prepareLocalAppDeployArgs(wireArgs, sessionCwd || process.cwd());
        } catch (err) {
          const out: ToolOutcome = {
            ok: false,
            error: { code: 'bad_request', message: err instanceof Error ? err.message : String(err) },
          };
          return { content: [{ type: 'text' as const, text: outcomeText(out) }], details: {} };
        }
      }
      const out = await l.callTool(def.name, wireArgs, sessionId);
      onToolDone?.(def.name, out, wireArgs);
      return { content: [{ type: 'text' as const, text: outcomeText(out) }], details: {} };
    },
  }) as unknown as ToolDefinition);
}
