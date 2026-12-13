// Built-in coding tool plugins (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`)
// written in pure TypeScript / Node.js with zero third-party agent framework dependencies.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, extname, join, relative, resolve } from 'node:path';
import { TOOL_PROGRESS_MAX_CHARS } from '@nopear/protocol';
import { toWebp } from '../image-normalize';
import { defineTool, type ToolDefinition } from './types';

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_BASH_TIMEOUT_SEC = 120;
const MAX_BASH_TIMEOUT_SEC = 600;
const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.turbo', '.cache', '.nopear']);

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function truncateMiddle(text: string, maxChars = MAX_OUTPUT_BYTES): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2) - 80;
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n\n... [truncated ${omitted} chars] ...\n\n${text.slice(-half)}`;
}

let cachedRgBin: string | null | undefined;
function resolveRgBin(): string | null {
  if (cachedRgBin !== undefined) return cachedRgBin;
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const d of dirs) {
    const p = join(d, 'rg');
    if (existsSync(p)) {
      cachedRgBin = p;
      return p;
    }
  }
  cachedRgBin = null;
  return null;
}

// ---------------- 1. bash ----------------

export function createBashTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'bash',
    label: 'Bash',
    description: 'Execute a shell command in the session working directory. Returns stdout and stderr.',
    promptSnippet: 'Execute shell commands (git, tests, builds, scripts)',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeout: { type: 'number', description: 'Optional timeout in seconds (default 120, max 600)' },
      },
    },
    async execute(_id, params, signal, onUpdate, ctx) {
      const command = String((params as { command?: unknown })?.command ?? '');
      if (!command.trim()) throw new Error('command is required');
      const rawTimeout = Number((params as { timeout?: unknown })?.timeout ?? DEFAULT_BASH_TIMEOUT_SEC);
      const timeoutMs = Math.min(
        MAX_BASH_TIMEOUT_SEC,
        Math.max(1, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_BASH_TIMEOUT_SEC),
      ) * 1000;
      const cwd = ctx?.cwd ?? defaultCwd;
      const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
      const shellArgs = shell.endsWith('bash') ? ['-lc', command] : ['-c', command];

      return new Promise((resolvePromise, rejectPromise) => {
        if (signal?.aborted) {
          rejectPromise(new Error('aborted'));
          return;
        }
        const child = spawn(shell, shellArgs, {
          cwd,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PAGER: 'cat', GIT_PAGER: 'cat' },
        });

        let combined = '';
        let timedOut = false;
        let aborted = false;

        const killTree = (sig: NodeJS.Signals) => {
          if (!child.pid) return;
          try {
            if (process.platform !== 'win32') process.kill(-child.pid, sig);
            else child.kill(sig);
          } catch {
            try { child.kill(sig); } catch { /* exited */ }
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killTree('SIGTERM');
          setTimeout(() => killTree('SIGKILL'), 1500).unref?.();
        }, timeoutMs);
        timer.unref?.();

        const onAbort = () => {
          aborted = true;
          killTree('SIGTERM');
          setTimeout(() => killTree('SIGKILL'), 1000).unref?.();
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const onChunk = (chunk: Buffer) => {
          combined += chunk.toString('utf8');
          if (combined.length > MAX_OUTPUT_BYTES * 2) {
            combined = truncateMiddle(combined, MAX_OUTPUT_BYTES * 1.5);
          }
          const tail = combined.slice(-TOOL_PROGRESS_MAX_CHARS);
          ctx?.onProgress?.(tail);
          onUpdate?.({ content: [{ type: 'text', text: tail }] });
        };

        child.stdout?.on('data', onChunk);
        child.stderr?.on('data', onChunk);

        child.on('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolvePromise({
            content: [{ type: 'text', text: `Failed to execute command: ${err.message}` }],
            isError: true,
          });
        });

        child.on('close', (code, exitSignal) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (aborted) {
            rejectPromise(new Error('aborted'));
            return;
          }
          let out = truncateMiddle(combined.trimEnd(), MAX_OUTPUT_BYTES);
          if (timedOut) {
            out = `${out}${out ? '\n\n' : ''}[Command timed out after ${Math.round(timeoutMs / 1000)}s]`;
            resolvePromise({ content: [{ type: 'text', text: out }], isError: true });
            return;
          }
          if (code !== 0) {
            const suffix = exitSignal ? `[terminated by ${exitSignal}]` : `[exit code: ${code ?? 1}]`;
            out = `${out}${out ? '\n' : ''}${suffix}`;
            resolvePromise({ content: [{ type: 'text', text: out }], isError: true });
            return;
          }
          resolvePromise({ content: [{ type: 'text', text: out || '(no output)' }] });
        });
      });
    },
  });
}

// ---------------- 2. read ----------------

export function createReadTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'read',
    label: 'Read',
    description: 'Read the contents of a text file (with 1-based line numbers) or an image file (png/jpg/gif/webp).',
    promptSnippet: 'Read file contents instead of cat/head/tail',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path to file (relative to cwd or absolute)' },
        offset: { type: 'number', description: '1-based starting line number (optional)' },
        limit: { type: 'number', description: 'Maximum number of lines to read (default 2000)' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as { path?: string; offset?: number; limit?: number };
      if (typeof p?.path !== 'string' || !p.path.trim()) throw new Error('path is required');
      const abs = resolve(ctx?.cwd ?? defaultCwd, p.path);
      const st = await stat(abs);
      if (st.isDirectory()) {
        throw new Error(`${abs} is a directory; use ls instead`);
      }

      const ext = extname(abs).toLowerCase();
      const imgMime = IMAGE_EXT_MIME[ext];
      if (imgMime) {
        const raw = await readFile(abs);
        const b64 = raw.toString('base64');
        const conv = await toWebp(b64, imgMime);
        return {
          content: [
            { type: 'text', text: `Read image file ${abs} (${raw.byteLength} bytes)` },
            conv
              ? { type: 'image', data: conv.data, mimeType: conv.mimeType }
              : { type: 'image', data: b64, mimeType: imgMime },
          ],
        };
      }

      const buf = await readFile(abs);
      // Simple binary check
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      for (let i = 0; i < sample.length; i++) {
        if (sample[i] === 0) {
          return {
            content: [{ type: 'text', text: `Binary file (${buf.byteLength} bytes): ${abs}` }],
          };
        }
      }

      const text = buf.toString('utf8');
      const lines = text.split('\n');
      const startIdx = Math.max(0, Math.trunc((p.offset ?? 1) - 1));
      const limit = Math.max(1, Math.min(5000, Math.trunc(p.limit ?? DEFAULT_READ_LIMIT)));
      const slice = lines.slice(startIdx, startIdx + limit);
      const numbered = slice
        .map((line, i) => {
          const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
          return `${startIdx + i + 1}: ${clipped}`;
        })
        .join('\n');
      const header = lines.length > startIdx + slice.length || startIdx > 0
        ? `[Showing lines ${startIdx + 1}-${startIdx + slice.length} of ${lines.length}]\n`
        : '';
      return { content: [{ type: 'text', text: `${header}${numbered}` }] };
    },
  });
}

// ---------------- 3. write ----------------

export function createWriteTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'write',
    label: 'Write',
    description: 'Create or overwrite a file with the given UTF-8 content (automatically creates parent directories).',
    promptSnippet: 'Create or overwrite complete files',
    parameters: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: 'Path to file (relative to cwd or absolute)' },
        content: { type: 'string', description: 'Full content to write to the file' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as { path?: string; content?: string };
      if (typeof p?.path !== 'string' || !p.path.trim()) throw new Error('path is required');
      if (typeof p?.content !== 'string') throw new Error('content must be a string');
      const abs = resolve(ctx?.cwd ?? defaultCwd, p.path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, p.content, 'utf8');
      const lines = p.content.split('\n').length;
      return {
        content: [{ type: 'text', text: `Wrote ${Buffer.byteLength(p.content, 'utf8')} bytes (${lines} lines) to ${abs}` }],
      };
    },
  });
}

// ---------------- 4. edit ----------------

export function createEditTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'edit',
    label: 'Edit',
    description:
      'Make exact text replacements in an existing file. Pass `edits: [{ oldText, newText }]` for one or multiple disjoint edits in the same file.',
    promptSnippet: 'Make precise surgical edits with exact oldText/newText replacement',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path to the existing file to modify' },
        edits: {
          type: 'array',
          description: 'List of disjoint { oldText, newText } replacements matched against the original file',
          items: {
            type: 'object',
            required: ['oldText', 'newText'],
            properties: {
              oldText: { type: 'string', description: 'Exact text to find (must match uniquely)' },
              newText: { type: 'string', description: 'Replacement text' },
            },
          },
        },
        oldText: { type: 'string', description: 'Single replacement oldText shorthand (when edits[] is omitted)' },
        newText: { type: 'string', description: 'Single replacement newText shorthand (when edits[] is omitted)' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as {
        path?: string;
        edits?: Array<{ oldText: string; newText: string }>;
        oldText?: string;
        newText?: string;
      };
      if (typeof p?.path !== 'string' || !p.path.trim()) throw new Error('path is required');
      const rawEdits = Array.isArray(p.edits) && p.edits.length > 0
        ? p.edits
        : typeof p.oldText === 'string' && typeof p.newText === 'string'
          ? [{ oldText: p.oldText, newText: p.newText }]
          : [];
      if (rawEdits.length === 0) throw new Error('edits (non-empty array of { oldText, newText }) is required');

      const abs = resolve(ctx?.cwd ?? defaultCwd, p.path);
      const original = await readFile(abs, 'utf8');

      // Normalize CRLF vs LF transparently if file uses CRLF
      const usesCrlf = original.includes('\r\n') && !original.replace(/\r\n/g, '').includes('\n');
      const normSource = usesCrlf ? original.replace(/\r\n/g, '\n') : original;

      interface LocatedEdit {
        start: number;
        end: number;
        oldText: string;
        newText: string;
      }
      const located: LocatedEdit[] = [];

      for (let idx = 0; idx < rawEdits.length; idx++) {
        const item = rawEdits[idx]!;
        if (typeof item.oldText !== 'string' || !item.oldText) {
          throw new Error(`edits[${idx}].oldText must be a non-empty string`);
        }
        if (typeof item.newText !== 'string') {
          throw new Error(`edits[${idx}].newText must be a string`);
        }
        const needle = usesCrlf ? item.oldText.replace(/\r\n/g, '\n') : item.oldText;
        const repl = usesCrlf ? item.newText.replace(/\r\n/g, '\n') : item.newText;
        const first = normSource.indexOf(needle);
        if (first < 0) {
          throw new Error(`edits[${idx}].oldText was not found in ${p.path}. Read the file again to get exact lines.`);
        }
        const second = normSource.indexOf(needle, first + 1);
        if (second >= 0) {
          throw new Error(`edits[${idx}].oldText matched multiple locations in ${p.path}; include more surrounding context to make it unique.`);
        }
        located.push({ start: first, end: first + needle.length, oldText: needle, newText: repl });
      }

      located.sort((a, b) => a.start - b.start);
      for (let i = 1; i < located.length; i++) {
        if (located[i]!.start < located[i - 1]!.end) {
          throw new Error('edits overlap; merge adjacent changes into a single edit entry.');
        }
      }

      let updated = normSource;
      for (let i = located.length - 1; i >= 0; i--) {
        const e = located[i]!;
        updated = updated.slice(0, e.start) + e.newText + updated.slice(e.end);
      }

      const finalOut = usesCrlf ? updated.replace(/\n/g, '\r\n') : updated;
      await writeFile(abs, finalOut, 'utf8');

      const firstLine = normSource.slice(0, located[0]!.start).split('\n').length;
      return {
        content: [
          {
            type: 'text',
            text: `Applied ${located.length} edit${located.length > 1 ? 's' : ''} in ${abs} (starting at line ${firstLine}).`,
          },
        ],
      };
    },
  });
}

// ---------------- 5. grep ----------------

async function walkFilesFallback(rootDir: string, maxFiles = 3000): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        out.push(full);
      }
    }
  }
  await walk(rootDir);
  return out;
}

export function createGrepTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'grep',
    label: 'Grep',
    description: 'Search file contents using regular expressions or literal strings (respects .gitignore).',
    promptSnippet: 'Search code and text patterns across files',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Regex or literal pattern to search for' },
        path: { type: 'string', description: 'Directory or file to search in (default: cwd)' },
        glob: { type: 'string', description: 'Optional file glob filter, e.g. "*.ts"' },
        ignoreCase: { type: 'boolean', description: 'Case-insensitive search' },
        literal: { type: 'boolean', description: 'Treat pattern as literal string instead of regex' },
        context: { type: 'number', description: 'Lines of surrounding context (optional)' },
        limit: { type: 'number', description: 'Maximum matches to return (default 100)' },
      },
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const p = params as {
        pattern?: string;
        path?: string;
        glob?: string;
        ignoreCase?: boolean;
        literal?: boolean;
        context?: number;
        limit?: number;
      };
      if (typeof p?.pattern !== 'string' || !p.pattern) throw new Error('pattern is required');
      const baseCwd = ctx?.cwd ?? defaultCwd;
      const target = p.path ? resolve(baseCwd, p.path) : baseCwd;
      const limit = Math.max(1, Math.min(500, Math.trunc(p.limit ?? 100)));
      const rg = resolveRgBin();

      if (rg) {
        const args = ['--line-number', '--no-heading', '--color=never', `--max-count=${limit}`];
        if (p.ignoreCase) args.push('-i');
        if (p.literal) args.push('-F');
        if (p.glob) args.push('-g', p.glob);
        if (typeof p.context === 'number' && p.context > 0) args.push('-C', String(Math.min(10, Math.trunc(p.context))));
        args.push('--', p.pattern, target);

        const out = await new Promise<string>((res, rej) => {
          const child = spawn(rg, args, { cwd: baseCwd, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          const onAbort = () => child.kill('SIGTERM');
          signal?.addEventListener('abort', onAbort, { once: true });
          child.stdout.on('data', (d: Buffer) => { if (stdout.length < MAX_OUTPUT_BYTES * 2) stdout += d.toString('utf8'); });
          child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
          child.on('error', rej);
          child.on('close', (code) => {
            signal?.removeEventListener('abort', onAbort);
            if (code === 0 || code === 1) res(stdout);
            else rej(new Error(stderr.trim() || `rg exited with code ${code}`));
          });
        });
        const lines = out.split('\n').filter(Boolean).slice(0, limit * 3);
        return {
          content: [{ type: 'text', text: lines.length ? truncateMiddle(lines.join('\n')) : 'No matches found.' }],
        };
      }

      // Pure-Node fallback when ripgrep is not installed
      const flags = p.ignoreCase ? 'i' : '';
      const escaped = p.literal ? p.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : p.pattern;
      const re = new RegExp(escaped, flags);
      const st = await stat(target);
      const files = st.isFile() ? [target] : await walkFilesFallback(target);
      const matches: string[] = [];
      for (const f of files) {
        if (matches.length >= limit) break;
        if (p.glob) {
          const globRe = new RegExp('^' + p.glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
          if (!globRe.test(f.split('/').pop() ?? '')) continue;
        }
        let buf: Buffer;
        try { buf = await readFile(f); } catch { continue; }
        if (buf.subarray(0, 1024).includes(0)) continue;
        const lines = buf.toString('utf8').split('\n');
        const rel = relative(baseCwd, f) || f;
        for (let i = 0; i < lines.length && matches.length < limit; i++) {
          if (re.test(lines[i]!)) {
            matches.push(`${rel}:${i + 1}:${lines[i]!.slice(0, 300)}`);
          }
        }
      }
      return {
        content: [{ type: 'text', text: matches.length ? matches.join('\n') : 'No matches found.' }],
      };
    },
  });
}

// ---------------- 6. find ----------------

export function createFindTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'find',
    label: 'Find',
    description: 'Find files by glob or substring pattern under a directory.',
    promptSnippet: 'Find files by name or glob pattern',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Glob or filename substring (e.g. "*.swift" or "Session")' },
        path: { type: 'string', description: 'Directory to search in (default: cwd)' },
        limit: { type: 'number', description: 'Maximum results (default 200)' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as { pattern?: string; path?: string; limit?: number };
      const pattern = String(p?.pattern ?? '').trim();
      if (!pattern) throw new Error('pattern is required');
      const baseCwd = ctx?.cwd ?? defaultCwd;
      const root = p.path ? resolve(baseCwd, p.path) : baseCwd;
      const limit = Math.max(1, Math.min(1000, Math.trunc(p.limit ?? 200)));

      const allFiles = await walkFilesFallback(root, 10_000);
      const hasWildcard = pattern.includes('*') || pattern.includes('?');
      const globRe = hasWildcard
        ? new RegExp(pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.'), 'i')
        : null;
      const lower = pattern.toLowerCase();

      const hits: string[] = [];
      for (const f of allFiles) {
        if (hits.length >= limit) break;
        const rel = relative(root, f);
        if (globRe ? globRe.test(rel) || globRe.test(rel.split('/').pop() ?? '') : rel.toLowerCase().includes(lower)) {
          hits.push(rel);
        }
      }
      return {
        content: [{ type: 'text', text: hits.length ? hits.join('\n') : 'No matching files found.' }],
      };
    },
  });
}

// ---------------- 7. ls ----------------

export function createLsTool(defaultCwd: string): ToolDefinition {
  return defineTool({
    name: 'ls',
    label: 'List directory',
    description: 'List files and directories inside a directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (default: cwd)' },
        limit: { type: 'number', description: 'Maximum entries (default 300)' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as { path?: string; limit?: number };
      const baseCwd = ctx?.cwd ?? defaultCwd;
      const target = p?.path ? resolve(baseCwd, p.path) : baseCwd;
      const limit = Math.max(1, Math.min(1000, Math.trunc(p?.limit ?? 300)));
      const entries = await readdir(target, { withFileTypes: true });
      const formatted = entries
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort((a, b) => a.localeCompare(b))
        .slice(0, limit);
      return {
        content: [{ type: 'text', text: formatted.length ? formatted.join('\n') : '(empty directory)' }],
      };
    },
  });
}

export function createCoreCodingTools(cwd: string): ToolDefinition[] {
  return [
    createReadTool(cwd),
    createWriteTool(cwd),
    createEditTool(cwd),
    createBashTool(cwd),
    createGrepTool(cwd),
    createFindTool(cwd),
    createLsTool(cwd),
  ];
}
