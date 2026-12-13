// Decoupled, framework-independent plugin tool definitions for @nopear/worker.
// Every tool uses plain JSON Schema parameters so the exact same tool registry powers
// both the built-in TypeScript Agent Loop and external CLI agents via LocalMcpBridge.

export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface TextContent {
  type: 'text';
  text: string;
}

export type ToolContentPart = TextContent | ImageContent;

export interface ToolExecuteResult<TDetails = Record<string, unknown>> {
  content: ToolContentPart[];
  details?: TDetails;
  isError?: boolean;
}

export interface ToolExecuteContext {
  cwd: string;
  sessionId?: string;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
}

export interface ToolDefinition<TParams = any, TDetails = any> {
  name: string;
  label?: string;
  description: string;
  /** Standard JSON Schema object (`{ type: 'object', properties: ..., required?: ... }`). */
  parameters: Record<string, unknown>;
  /** Optional system-prompt guideline contributed when this tool plugin is active. */
  promptSnippet?: string;
  execute: (
    toolCallId: string,
    params: TParams,
    signal?: AbortSignal,
    onUpdate?: (partial: { content: ToolContentPart[] }) => void,
    ctx?: ToolExecuteContext,
  ) => Promise<ToolExecuteResult<TDetails>>;
}

export function defineTool<TParams = Record<string, unknown>, TDetails = Record<string, unknown>>(
  def: ToolDefinition<TParams, TDetails>,
): ToolDefinition<TParams, TDetails> {
  return def;
}

export function toMcpToolSchema(tool: ToolDefinition): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  };
}
