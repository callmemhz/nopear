// Per-session Design Canvas storage & Agent tool (`design_canvas`):
// Persists multi-artboard interactive HTML prototypes in `<nopearHome>/designs/<safeSessionId>.json`
// so `DesignPane` (macOS split pane & Web right dock) can display live side-by-side variants and
// circle-to-modify pin annotations across all Agent runtimes (`Claude Code`, `Codex`, `Antigravity`, `Grok`, `NoPear API`).
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesignArtboard, SessionDesignDoc } from '@nopear/protocol';
import { defineTool, type ToolDefinition } from './types';

function safeFileId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'default';
}

function designFilePath(nopearHome: string, sessionId: string): string {
  return join(nopearHome, 'designs', `${safeFileId(sessionId)}.json`);
}

export async function readSessionDesignDoc(nopearHome: string, sessionId: string): Promise<SessionDesignDoc> {
  const file = designFilePath(nopearHome, sessionId);
  if (!existsSync(file)) {
    return { sessionId, artboards: [], updatedAt: new Date(0).toISOString() };
  }
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<SessionDesignDoc>;
    return {
      sessionId,
      ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
      artboards: Array.isArray(raw.artboards) ? raw.artboards : [],
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return { sessionId, artboards: [], updatedAt: new Date(0).toISOString() };
  }
}

export async function writeSessionDesignDoc(
  nopearHome: string,
  sessionId: string,
  patch: { title?: string; artboards: DesignArtboard[] },
): Promise<SessionDesignDoc> {
  const dir = join(nopearHome, 'designs');
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const doc: SessionDesignDoc = {
    sessionId,
    ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
    artboards: patch.artboards,
    updatedAt: now,
  };
  const file = designFilePath(nopearHome, sessionId);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
  await rename(tmp, file);
  return doc;
}

const DESIGN_PARAMS: Record<string, unknown> = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['present', 'upsert', 'remove', 'get', 'clear'],
      description:
        '`present`: replace canvas with a fresh set of artboards; `upsert`: update matching artboard `id`s or add new ones; `remove`: delete artboards in `removeIds`; `get`: read current artboards; `clear`: clear canvas.',
    },
    title: {
      type: 'string',
      description: 'Optional canvas title (e.g. "Studio 素材库改版对比").',
    },
    artboards: {
      type: 'array',
      description: 'Artboards to render side-by-side on the infinite canvas (for `present` / `upsert`).',
      items: {
        type: 'object',
        required: ['title', 'html'],
        properties: {
          id: { type: 'string', description: 'Stable artboard ID (e.g. "variant-a", "variant-b", "mobile").' },
          title: { type: 'string', description: 'Human-readable artboard title (e.g. "方案 A · 紧凑侧栏").' },
          subtitle: { type: 'string', description: 'Optional 1-line rationale or viewport label.' },
          width: { type: 'number', description: 'Viewport width in px (default 1200 for desktop, use 390 for mobile).' },
          height: { type: 'number', description: 'Viewport height in px (default 800, use 844 for mobile).' },
          html: {
            type: 'string',
            description:
              'Interactive HTML prototype (either a full `<!doctype html>` document or a body fragment; fragments automatically get Tailwind CSS loaded).',
          },
        },
      },
    },
    removeIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Artboard IDs to remove when `action` is `"remove"`.',
    },
  },
};

export function createDesignCanvasTool(opts: {
  nopearHome: string;
  sessionId: string | undefined;
}): ToolDefinition {
  return defineTool({
    name: 'design_canvas',
    label: 'Design Canvas',
    promptSnippet:
      'Present or update side-by-side interactive UI/UX HTML artboards on the right-hand infinite Design Canvas (`present`, `upsert`, `remove`, `get`, `clear`).',
    description:
      '在客户端右侧的无限 Design 画布上并排展示或更新多个可交互 UI/UX 方案画板（支持用户在画布上缩放对比、真实点击体验、以及圈选局部区域打点提修改意见）。',
    parameters: DESIGN_PARAMS,
    async execute(_toolCallId, rawArgs) {
      const sid = opts.sessionId || 'default';
      const args = (rawArgs ?? {}) as {
        action?: string;
        title?: string;
        artboards?: Array<{
          id?: string;
          title?: string;
          subtitle?: string;
          width?: number;
          height?: number;
          html?: string;
        }>;
        removeIds?: string[];
      };
      const action = args.action ?? 'upsert';
      const cur = await readSessionDesignDoc(opts.nopearHome, sid);

      if (action === 'get') {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  title: cur.title,
                  artboards: cur.artboards.map((a) => ({
                    id: a.id,
                    title: a.title,
                    subtitle: a.subtitle,
                    width: a.width,
                    height: a.height,
                    htmlLength: a.html.length,
                  })),
                },
                null,
                2,
              ),
            },
          ],
          details: {},
        };
      }

      if (action === 'clear') {
        const cleared = await writeSessionDesignDoc(opts.nopearHome, sid, { artboards: [] });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, count: cleared.artboards.length }) }],
          details: {},
        };
      }

      if (action === 'remove') {
        const rm = new Set((args.removeIds ?? []).map((x) => String(x)));
        const next = cur.artboards.filter((a) => !rm.has(a.id));
        const saved = await writeSessionDesignDoc(opts.nopearHome, sid, {
          title: args.title ?? cur.title,
          artboards: next,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, count: saved.artboards.length }) }],
          details: {},
        };
      }

      const incoming = Array.isArray(args.artboards) ? args.artboards : [];
      if (incoming.length === 0) {
        throw new Error('artboards array is required for present / upsert');
      }

      const now = new Date().toISOString();
      const normalized: DesignArtboard[] = incoming.map((item, idx) => {
        const title = (typeof item.title === 'string' && item.title.trim()) || `方案 ${String.fromCharCode(65 + idx)}`;
        const id =
          (typeof item.id === 'string' && item.id.trim()) ||
          `artboard-${idx + 1}`;
        const width = Math.max(240, Math.min(2560, Math.round(Number(item.width) || 1200)));
        const height = Math.max(240, Math.min(2400, Math.round(Number(item.height) || 800)));
        const html = typeof item.html === 'string' ? item.html : '';
        return {
          id,
          title,
          ...(typeof item.subtitle === 'string' && item.subtitle.trim() ? { subtitle: item.subtitle.trim() } : {}),
          width,
          height,
          html,
          updatedAt: now,
        };
      });

      let finalArtboards: DesignArtboard[];
      if (action === 'present') {
        finalArtboards = normalized;
      } else {
        const byId = new Map(cur.artboards.map((a) => [a.id, a]));
        for (const a of normalized) {
          byId.set(a.id, a);
        }
        finalArtboards = [...byId.values()];
      }

      const saved = await writeSessionDesignDoc(opts.nopearHome, sid, {
        title: args.title ?? cur.title,
        artboards: finalArtboards,
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                ok: true,
                title: saved.title,
                artboards: saved.artboards.map((a) => ({ id: a.id, title: a.title, width: a.width, height: a.height })),
              },
              null,
              2,
            ),
          },
        ],
        details: {},
      };
    },
  }) as unknown as ToolDefinition;
}
