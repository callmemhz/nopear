import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  AccessRequest, AccessRequestStatus, AccountApiProviderSecret, AccountApiProviderView,
  AccountSettings, AgentRuntime, AllowlistRole, ApprovalMode, AppVisibility, Card, CardState, HostedAppRelease,
  MemoryDoc, MemoryScope, Project, ProjectActivityCommit, ProjectActivityEvent, ProjectActivityKind,
  RoutineRunStatus, RoutineSessionMode, RoutineTriggerKind,
  SessionIndexEntry, SessionStatus, ThinkingLevel,
} from '@nopear/protocol';
import { DEFAULT_AUTO_COMPACT, normalizeAutoCompact, toApiProviderView } from '@nopear/protocol';
import type {
  AllowlistRow, ApiTokenRow, ClientRow, HostedAppRow, InstallCodeRow, ProjectActivityInsert, RegisterWithCodeResult,
  RoutineRow, RoutineRunRow, SaasStore, UserRow, WorkerRow,
} from './store';

type Row = Record<string, unknown>;
const now = (): string => new Date().toISOString();

const shortId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

/** MIGRATIONS[v - 1] upgrades a database from user_version v-1 to v. v3 databases (no user_version) are at 0;
 *  migration 1 is the original v3 DDL (IF NOT EXISTS, so it is a no-op on them). Append only — never edit. */
const MIGRATIONS: string[] = [
  `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, google_sub TEXT UNIQUE, dev_email TEXT UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS clients (
  user_id TEXT NOT NULL, client_pub TEXT NOT NULL, label TEXT NOT NULL, sig TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, client_pub));
CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY, worker_pub TEXT NOT NULL, secret_hash TEXT NOT NULL, user_id TEXT, label TEXT NOT NULL DEFAULT '',
  claim_token_hash TEXT, claim_expires_at INTEGER, last_seen_at TEXT, version TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS workers_user ON workers(user_id);
`,
  `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  paths_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX projects_user ON projects(user_id);
CREATE TABLE cards (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL, worker_id TEXT, session_id TEXT, ord REAL NOT NULL, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX cards_user ON cards(user_id);
CREATE INDEX cards_worker_state ON cards(worker_id, state);
CREATE TABLE memories (
  user_id TEXT NOT NULL, scope TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, scope, project_id));
CREATE TABLE session_index (
  worker_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL, preview TEXT NOT NULL,
  status TEXT NOT NULL, project_id TEXT, cwd TEXT NOT NULL, created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, session_id));
CREATE INDEX session_index_user ON session_index(user_id, last_activity_at);
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_used_at TEXT);
CREATE TABLE install_codes (
  code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT, expires_at INTEGER NOT NULL, used_by TEXT, created_at TEXT NOT NULL);
CREATE TABLE settings (
  user_id TEXT PRIMARY KEY, e2e INTEGER NOT NULL DEFAULT 0);
`,
  `
CREATE TABLE allowlist (email TEXT PRIMARY KEY, role TEXT NOT NULL, added_by TEXT NOT NULL, created_at TEXT NOT NULL);
`,
  // 4: account auto-compaction. Existing rows take the protocol defaults.
  `
ALTER TABLE settings ADD COLUMN auto_compact_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN auto_compact_threshold_tokens INTEGER NOT NULL DEFAULT 300000;
ALTER TABLE settings ADD COLUMN auto_compact_keep_recent_tokens INTEGER NOT NULL DEFAULT 20000;
`,
  // 5: admin console — disabled accounts, last activity, sign-in requests from outside the allowlist.
  `
ALTER TABLE users ADD COLUMN disabled_at TEXT;
ALTER TABLE users ADD COLUMN last_seen_at TEXT;
CREATE TABLE access_requests (
  email TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
  requested_at TEXT NOT NULL, updated_at TEXT NOT NULL);
`,
  // 6: project archiving (hide inactive projects into a collapsible sidebar section).
  `
ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
`,
  // 7: cross-machine session_start toggle (default off) + parent-child session linkage.
  `
ALTER TABLE settings ADD COLUMN cross_machine_spawn INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_index ADD COLUMN parent_session_id TEXT;
ALTER TABLE session_index ADD COLUMN parent_worker_id TEXT;
`,
  // 8: account-level NoPear API model providers & keys (pushed to claimed workers via authz; masked in /api/settings).
  `
ALTER TABLE settings ADD COLUMN api_providers_json TEXT NOT NULL DEFAULT '[]';
`,
  // 9: NoPear Hosted Apps (<app>-<space>.nopear.dev) — personal space_slug + hosted_apps metadata.
  `
ALTER TABLE users ADD COLUMN space_slug TEXT;
CREATE UNIQUE INDEX users_space_slug ON users(space_slug) WHERE space_slug IS NOT NULL;
CREATE TABLE hosted_apps (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'owner',
  allow_workspace_members INTEGER NOT NULL DEFAULT 0,
  allowed_emails_json TEXT NOT NULL DEFAULT '[]',
  secrets_enc TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  active_version_id TEXT,
  has_api INTEGER NOT NULL DEFAULT 0,
  releases_json TEXT NOT NULL DEFAULT '[]',
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, slug)
);
CREATE INDEX hosted_apps_user ON hosted_apps(user_id, updated_at DESC);
`,
  // 10: Linked Sessions metadata in session_index (runtime, model, short handle link_name, recap, git_branch).
  `
ALTER TABLE session_index ADD COLUMN runtime TEXT;
ALTER TABLE session_index ADD COLUMN model TEXT;
ALTER TABLE session_index ADD COLUMN link_name TEXT;
ALTER TABLE session_index ADD COLUMN recap TEXT;
ALTER TABLE session_index ADD COLUMN git_branch TEXT;
`,
  // 11: NoPear Routines / Automations (24/7 Cloud Cron + Webhook + Linked Daily Iteration Runs).
  `
CREATE TABLE routines (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cron_expr TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  worker_id TEXT NOT NULL,
  project_id TEXT,
  cwd TEXT NOT NULL DEFAULT '',
  runtime TEXT NOT NULL DEFAULT 'claude',
  model TEXT NOT NULL DEFAULT '',
  thinking TEXT NOT NULL DEFAULT 'medium',
  approval_mode TEXT NOT NULL DEFAULT 'yolo',
  session_mode TEXT NOT NULL DEFAULT 'spawn_child',
  anchor_session_id TEXT,
  last_session_id TEXT,
  use_worktree INTEGER NOT NULL DEFAULT 0,
  catch_up_offline INTEGER NOT NULL DEFAULT 1,
  webhook_token TEXT NOT NULL UNIQUE,
  next_run_at TEXT,
  last_run_at TEXT,
  last_run_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX routines_user ON routines(user_id, updated_at DESC);
CREATE INDEX routines_due ON routines(enabled, next_run_at);
CREATE TABLE routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  session_id TEXT,
  session_title TEXT,
  summary TEXT,
  error TEXT,
  payload TEXT,
  triggered_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX routine_runs_routine ON routine_runs(routine_id, triggered_at DESC);
CREATE INDEX routine_runs_active ON routine_runs(worker_id, status);
`,
  // 12: Cross-session project activity & delta change feed ring store.
  `
CREATE TABLE project_activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  project_id TEXT,
  kind TEXT NOT NULL,
  worker_id TEXT,
  session_id TEXT,
  session_title TEXT,
  link_name TEXT,
  cwd TEXT,
  git_branch TEXT,
  commits_json TEXT,
  touched_paths_json TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX project_activity_user_proj_seq ON project_activity(user_id, project_id, seq DESC);
CREATE INDEX project_activity_user_seq ON project_activity(user_id, seq DESC);
`,
];
/** Target schema version = number of migrations applied. */
export const MIGRATIONS_COUNT = MIGRATIONS.length;

function user(r: Row): UserRow {
  return {
    id: String(r.id), email: String(r.email), googleSub: (r.google_sub as string | null) ?? null, createdAt: String(r.created_at),
    disabledAt: (r.disabled_at as string | null) ?? null, lastSeenAt: (r.last_seen_at as string | null) ?? null,
    spaceSlug: (r.space_slug as string | null) ?? null,
  };
}

function hostedApp(r: Row): HostedAppRow {
  let allowedEmails: string[] = [];
  let releases: HostedAppRelease[] = [];
  try { allowedEmails = JSON.parse(String(r.allowed_emails_json ?? '[]')) as string[]; } catch { allowedEmails = []; }
  try { releases = JSON.parse(String(r.releases_json ?? '[]')) as HostedAppRelease[]; } catch { releases = []; }
  return {
    id: String(r.id),
    userId: String(r.user_id),
    slug: String(r.slug),
    title: String(r.title),
    description: String(r.description ?? ''),
    visibility: String(r.visibility || 'owner') as AppVisibility,
    allowWorkspaceMembers: Number(r.allow_workspace_members) !== 0,
    allowedEmails: Array.isArray(allowedEmails) ? allowedEmails : [],
    secretsEnc: String(r.secrets_enc ?? ''),
    enabled: Number(r.enabled) !== 0,
    activeVersionId: (r.active_version_id as string | null) ?? null,
    hasApi: Number(r.has_api) !== 0,
    releases: Array.isArray(releases) ? releases : [],
    storageBytes: Number(r.storage_bytes ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function routineRow(r: Row): RoutineRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    name: String(r.name),
    prompt: String(r.prompt),
    enabled: Number(r.enabled) !== 0,
    cronExpr: (r.cron_expr as string | null) ?? null,
    timezone: String(r.timezone || 'Asia/Shanghai'),
    workerId: String(r.worker_id),
    projectId: (r.project_id as string | null) ?? null,
    cwd: String(r.cwd ?? ''),
    runtime: String(r.runtime || 'claude') as AgentRuntime,
    model: String(r.model ?? ''),
    thinking: String(r.thinking || 'medium') as ThinkingLevel,
    approvalMode: String(r.approval_mode || 'yolo') as ApprovalMode,
    sessionMode: String(r.session_mode || 'spawn_child') as RoutineSessionMode,
    anchorSessionId: (r.anchor_session_id as string | null) ?? null,
    lastSessionId: (r.last_session_id as string | null) ?? null,
    useWorktree: Number(r.use_worktree) !== 0,
    catchUpOffline: Number(r.catch_up_offline) !== 0,
    webhookToken: String(r.webhook_token),
    nextRunAt: (r.next_run_at as string | null) ?? null,
    lastRunAt: (r.last_run_at as string | null) ?? null,
    lastRunStatus: ((r.last_run_status as string | null) ?? null) as RoutineRunStatus | null,
    lastError: (r.last_error as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function routineRunRow(r: Row): RoutineRunRow {
  return {
    id: String(r.id),
    routineId: String(r.routine_id),
    userId: String(r.user_id),
    trigger: String(r.trigger_kind || 'schedule') as RoutineTriggerKind,
    status: String(r.status || 'running') as RoutineRunStatus,
    workerId: String(r.worker_id),
    sessionId: (r.session_id as string | null) ?? null,
    sessionTitle: (r.session_title as string | null) ?? null,
    summary: (r.summary as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    payload: (r.payload as string | null) ?? null,
    triggeredAt: String(r.triggered_at),
    startedAt: (r.started_at as string | null) ?? null,
    finishedAt: (r.finished_at as string | null) ?? null,
  };
}

const RESERVED_SPACE_SLUGS = new Set(['www', 'api', 'auth', 'admin', 'app', 'apps', 'mail', 'static', 'cdn', 'mcp']);

function deriveSpaceBaseFromEmail(email: string, fallbackId: string): string {
  const local = (email.split('@')[0] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const base = local.slice(0, 16);
  if (base.length >= 2 && !RESERVED_SPACE_SLUGS.has(base)) return base;
  const suffix = fallbackId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6) || 'user01';
  const combined = `${base || 'space'}${suffix}`.slice(0, 16);
  return combined.length >= 2 ? combined : 'space01';
}
function accessRequest(r: Row): AccessRequest {
  return {
    email: String(r.email), status: String(r.status) as AccessRequestStatus, attempts: Number(r.attempts),
    requestedAt: String(r.requested_at), updatedAt: String(r.updated_at),
  };
}
function client(r: Row): ClientRow {
  return { userId: String(r.user_id), clientPub: String(r.client_pub), label: String(r.label), sig: String(r.sig), createdAt: String(r.created_at) };
}
function worker(r: Row): WorkerRow {
  return {
    workerId: String(r.worker_id), workerPub: String(r.worker_pub), secretHash: String(r.secret_hash),
    userId: (r.user_id as string | null) ?? null, label: String(r.label ?? ''),
    claimTokenHash: (r.claim_token_hash as string | null) ?? null,
    claimExpiresAt: r.claim_expires_at == null ? null : Number(r.claim_expires_at),
    lastSeenAt: (r.last_seen_at as string | null) ?? null, version: String(r.version ?? ''), createdAt: String(r.created_at),
  };
}

function project(r: Row): Project {
  return {
    id: String(r.id), name: String(r.name), description: String(r.description ?? ''),
    paths: JSON.parse(String(r.paths_json ?? '{}')) as Record<string, string>,
    ...(r.archived ? { archived: true } : {}),
    createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  };
}
function card(r: Row): Card {
  const c: Card = {
    id: String(r.id), projectId: (r.project_id as string | null) ?? null, title: String(r.title), body: String(r.body ?? ''),
    state: String(r.state) as CardState, workerId: (r.worker_id as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null, order: Number(r.ord),
    createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  };
  if (r.error != null) c.error = String(r.error);
  return c;
}
function memory(r: Row): MemoryDoc {
  const scope = String(r.scope) as MemoryScope;
  return { scope, projectId: scope === 'global' ? null : String(r.project_id), content: String(r.content), updatedAt: String(r.updated_at) };
}
function indexEntry(r: Row): SessionIndexEntry {
  return {
    workerId: String(r.worker_id), sessionId: String(r.session_id), title: String(r.title), preview: String(r.preview),
    status: String(r.status) as SessionStatus, projectId: (r.project_id as string | null) ?? null, cwd: String(r.cwd),
    ...(r.runtime ? { runtime: String(r.runtime) as SessionIndexEntry['runtime'] } : {}),
    ...(r.model ? { model: String(r.model) } : {}),
    ...(r.parent_session_id ? { parentSessionId: String(r.parent_session_id) } : {}),
    ...(r.parent_worker_id ? { parentWorkerId: String(r.parent_worker_id) } : {}),
    ...(r.link_name ? { linkName: String(r.link_name) } : {}),
    ...(r.recap ? { recap: String(r.recap) } : {}),
    ...(r.git_branch ? { gitBranch: String(r.git_branch) } : {}),
    createdAt: String(r.created_at), lastActivityAt: String(r.last_activity_at),
  };
}
function apiToken(r: Row): ApiTokenRow {
  return {
    id: String(r.id), userId: String(r.user_id), label: String(r.label), tokenHash: String(r.token_hash),
    createdAt: String(r.created_at), lastUsedAt: (r.last_used_at as string | null) ?? null,
  };
}
function installCode(r: Row): InstallCodeRow {
  return {
    codeHash: String(r.code_hash), userId: String(r.user_id), label: (r.label as string | null) ?? null,
    expiresAt: Number(r.expires_at), usedBy: (r.used_by as string | null) ?? null, createdAt: String(r.created_at),
  };
}
function allowlistRow(r: Row): AllowlistRow {
  return { email: String(r.email), role: String(r.role) as AllowlistRole, addedBy: String(r.added_by), createdAt: String(r.created_at) };
}
const memoryProjectKey = (scope: MemoryScope, projectId: string | null): string => {
  if (scope === 'global') return '';
  if (!projectId) throw new Error("memory scope 'project' requires a non-empty projectId");
  return projectId;
};

export class SqliteSaasStore implements SaasStore {
  private db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.migrate();
  }
  private migrate(): void {
    const version = Number((this.one('PRAGMA user_version') ?? {}).user_version ?? 0);
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  private one(sql: string, ...args: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  private all(sql: string, ...args: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private run(sql: string, ...args: (string | number | null)[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  users = {
    upsertGoogle: async (sub: string, email: string): Promise<UserRow> => {
      const ex = this.one('SELECT * FROM users WHERE google_sub = ?', sub);
      if (ex) {
        this.run('UPDATE users SET email = ? WHERE id = ?', email, String(ex.id));
        return user({ ...ex, email });
      }
      const id = `u_${randomUUID()}`;
      this.run('INSERT INTO users (id, email, google_sub, created_at) VALUES (?, ?, ?, ?)', id, email, sub, now());
      return user(this.one('SELECT * FROM users WHERE id = ?', id)!);
    },
    upsertDev: async (email: string): Promise<UserRow> => {
      const ex = this.one('SELECT * FROM users WHERE dev_email = ?', email);
      if (ex) return user(ex);
      const id = `u_${randomUUID()}`;
      this.run('INSERT INTO users (id, email, dev_email, created_at) VALUES (?, ?, ?, ?)', id, email, email, now());
      return user(this.one('SELECT * FROM users WHERE id = ?', id)!);
    },
    get: async (id: string): Promise<UserRow | null> => {
      const r = this.one('SELECT * FROM users WHERE id = ?', id);
      return r ? user(r) : null;
    },
    list: async (): Promise<UserRow[]> => this.all('SELECT * FROM users ORDER BY created_at, rowid').map(user),
    setDisabled: async (id: string, disabled: boolean): Promise<UserRow | null> => {
      if (this.run('UPDATE users SET disabled_at = ? WHERE id = ?', disabled ? now() : null, id) === 0) return null;
      return user(this.one('SELECT * FROM users WHERE id = ?', id)!);
    },
    touch: async (id: string, at: string): Promise<void> => {
      this.run('UPDATE users SET last_seen_at = ? WHERE id = ?', at, id);
    },
  };

  tokens = {
    create: async (userId: string, tokenHash: string, expiresAt: number): Promise<void> => {
      this.run('INSERT INTO tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)', tokenHash, userId, expiresAt);
    },
    get: async (tokenHash: string): Promise<{ userId: string; expiresAt: number } | null> => {
      const r = this.one('SELECT * FROM tokens WHERE token_hash = ?', tokenHash);
      return r ? { userId: String(r.user_id), expiresAt: Number(r.expires_at) } : null;
    },
    delete: async (tokenHash: string): Promise<void> => {
      this.run('DELETE FROM tokens WHERE token_hash = ?', tokenHash);
    },
    deleteByUser: async (userId: string): Promise<void> => {
      this.run('DELETE FROM tokens WHERE user_id = ?', userId);
    },
  };

  clients = {
    upsert: async (userId: string, clientPub: string, label: string, sig: string): Promise<ClientRow> => {
      this.run(
        `INSERT INTO clients (user_id, client_pub, label, sig, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, client_pub) DO UPDATE SET label = excluded.label, sig = excluded.sig`,
        userId, clientPub, label, sig, now(),
      );
      return client(this.one('SELECT * FROM clients WHERE user_id = ? AND client_pub = ?', userId, clientPub)!);
    },
    list: async (userId: string): Promise<ClientRow[]> =>
      this.all('SELECT * FROM clients WHERE user_id = ? ORDER BY created_at', userId).map(client),
    delete: async (userId: string, clientPub: string): Promise<boolean> =>
      this.run('DELETE FROM clients WHERE user_id = ? AND client_pub = ?', userId, clientPub) > 0,
  };

  workers = {
    register: async (workerId: string, workerPub: string, secretHash: string): Promise<'ok' | 'exists'> => {
      const changes = this.run(
        'INSERT OR IGNORE INTO workers (worker_id, worker_pub, secret_hash, created_at) VALUES (?, ?, ?, ?)',
        workerId, workerPub, secretHash, now(),
      );
      if (changes > 0) return 'ok';
      // Idempotent re-register (e.g. the first response was lost): same identity → ok; mismatch → exists.
      const ex = this.one('SELECT worker_pub, secret_hash FROM workers WHERE worker_id = ?', workerId);
      return ex && ex.worker_pub === workerPub && ex.secret_hash === secretHash ? 'ok' : 'exists';
    },
    get: async (workerId: string): Promise<WorkerRow | null> => {
      const r = this.one('SELECT * FROM workers WHERE worker_id = ?', workerId);
      return r ? worker(r) : null;
    },
    setClaimTokenHash: async (workerId: string, hash: string, expiresAt: number): Promise<void> => {
      this.run('UPDATE workers SET claim_token_hash = ?, claim_expires_at = ? WHERE worker_id = ?', hash, expiresAt, workerId);
    },
    claim: async (workerId: string, tokenHash: string, userId: string, label: string | undefined, nowMs: number): Promise<WorkerRow | null> => {
      const changes = this.run(
        `UPDATE workers SET user_id = ?, label = COALESCE(?, label), claim_token_hash = NULL, claim_expires_at = NULL
         WHERE worker_id = ? AND user_id IS NULL AND claim_token_hash = ? AND claim_expires_at > ?`,
        userId, label ?? null, workerId, tokenHash, nowMs,
      );
      if (changes === 0) return null;
      return worker(this.one('SELECT * FROM workers WHERE worker_id = ?', workerId)!);
    },
    listByUser: async (userId: string): Promise<WorkerRow[]> =>
      this.all('SELECT * FROM workers WHERE user_id = ? ORDER BY created_at', userId).map(worker),
    listAll: async (): Promise<WorkerRow[]> => this.all('SELECT * FROM workers ORDER BY created_at, rowid').map(worker),
    delete: async (workerId: string): Promise<boolean> => this.run('DELETE FROM workers WHERE worker_id = ?', workerId) > 0,
    update: async (workerId: string, patch: { label?: string; lastSeenAt?: string; version?: string }): Promise<void> => {
      if (patch.label !== undefined) this.run('UPDATE workers SET label = ? WHERE worker_id = ?', patch.label, workerId);
      if (patch.lastSeenAt !== undefined) this.run('UPDATE workers SET last_seen_at = ? WHERE worker_id = ?', patch.lastSeenAt, workerId);
      if (patch.version !== undefined) this.run('UPDATE workers SET version = ? WHERE worker_id = ?', patch.version, workerId);
    },
    unclaim: async (workerId: string): Promise<void> => {
      this.run('UPDATE workers SET user_id = NULL, claim_token_hash = NULL, claim_expires_at = NULL WHERE worker_id = ?', workerId);
    },
    claimDirect: async (workerId: string, userId: string, label: string | null): Promise<WorkerRow | null> => {
      const changes = this.run(
        `UPDATE workers SET user_id = ?, label = COALESCE(?, label), claim_token_hash = NULL, claim_expires_at = NULL
         WHERE worker_id = ? AND (user_id IS NULL OR user_id = ?)`,
        userId, label, workerId, userId,
      );
      if (changes === 0) return null;
      return worker(this.one('SELECT * FROM workers WHERE worker_id = ?', workerId)!);
    },
    registerWithInstallCode: async (
      workerId: string, workerPub: string, secretHash: string, codeHash: string, nowMs: number,
    ): Promise<RegisterWithCodeResult> =>
      this.tx((): RegisterWithCodeResult => {
        const c = this.one('SELECT * FROM install_codes WHERE code_hash = ?', codeHash);
        const code = c ? installCode(c) : null;
        if (!code || code.expiresAt <= nowMs || (code.usedBy !== null && code.usedBy !== workerId)) return { status: 'invalid_code' };
        const ex = this.one('SELECT * FROM workers WHERE worker_id = ?', workerId);
        if (ex) {
          if (ex.worker_pub !== workerPub || ex.secret_hash !== secretHash) return { status: 'exists' };
          if (ex.user_id != null && ex.user_id !== code.userId) return { status: 'owned_elsewhere' };
        } else {
          this.run(
            'INSERT INTO workers (worker_id, worker_pub, secret_hash, created_at) VALUES (?, ?, ?, ?)',
            workerId, workerPub, secretHash, now(),
          );
        }
        this.run('UPDATE install_codes SET used_by = ? WHERE code_hash = ?', workerId, codeHash);
        this.run(
          `UPDATE workers SET user_id = ?, label = COALESCE(?, label), claim_token_hash = NULL, claim_expires_at = NULL
           WHERE worker_id = ?`,
          code.userId, code.label, workerId,
        );
        return {
          status: 'ok',
          worker: worker(this.one('SELECT * FROM workers WHERE worker_id = ?', workerId)!),
          code: { ...code, usedBy: workerId },
        };
      }),
  };

  projects = {
    list: async (userId: string): Promise<Project[]> =>
      this.all('SELECT * FROM projects WHERE user_id = ? ORDER BY created_at, rowid', userId).map(project),
    get: async (userId: string, id: string): Promise<Project | null> => {
      const r = this.one('SELECT * FROM projects WHERE user_id = ? AND id = ?', userId, id);
      return r ? project(r) : null;
    },
    create: async (userId: string, p: { name: string; description: string; paths: Record<string, string> }): Promise<Project> => {
      const id = shortId('p');
      const t = now();
      this.run(
        'INSERT INTO projects (id, user_id, name, description, paths_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, userId, p.name, p.description, JSON.stringify(p.paths), t, t,
      );
      return project(this.one('SELECT * FROM projects WHERE id = ?', id)!);
    },
    update: async (
      userId: string, id: string, patch: { name?: string; description?: string; paths?: Record<string, string>; archived?: boolean },
    ): Promise<Project | null> => {
      const changes = this.run(
        `UPDATE projects SET name = COALESCE(?, name), description = COALESCE(?, description),
         paths_json = COALESCE(?, paths_json), archived = COALESCE(?, archived), updated_at = ? WHERE user_id = ? AND id = ?`,
        patch.name ?? null,
        patch.description ?? null,
        patch.paths === undefined ? null : JSON.stringify(patch.paths),
        patch.archived === undefined ? null : (patch.archived ? 1 : 0),
        now(),
        userId,
        id,
      );
      if (changes === 0) return null;
      return project(this.one('SELECT * FROM projects WHERE id = ?', id)!);
    },
    delete: async (userId: string, id: string): Promise<boolean> =>
      this.run('DELETE FROM projects WHERE user_id = ? AND id = ?', userId, id) > 0,
    removeWorkerPaths: async (userId: string, workerId: string): Promise<Project[]> =>
      this.tx(() => {
        const changed: Project[] = [];
        const t = now();
        for (const r of this.all('SELECT * FROM projects WHERE user_id = ? ORDER BY created_at, rowid', userId)) {
          const p = project(r);
          if (!Object.prototype.hasOwnProperty.call(p.paths, workerId)) continue;
          delete p.paths[workerId];
          this.run('UPDATE projects SET paths_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(p.paths), t, p.id);
          changed.push({ ...p, updatedAt: t });
        }
        return changed;
      }),
  };

  cards = {
    list: async (userId: string, f: { projectId?: string; state?: CardState; workerId?: string }): Promise<Card[]> => {
      let sql = 'SELECT * FROM cards WHERE user_id = ?';
      const args: string[] = [userId];
      if (f.projectId !== undefined) { sql += ' AND project_id = ?'; args.push(f.projectId); }
      if (f.state !== undefined) { sql += ' AND state = ?'; args.push(f.state); }
      if (f.workerId !== undefined) { sql += ' AND worker_id = ?'; args.push(f.workerId); }
      return this.all(`${sql} ORDER BY ord, created_at, rowid`, ...args).map(card);
    },
    get: async (userId: string, id: string): Promise<Card | null> => {
      const r = this.one('SELECT * FROM cards WHERE user_id = ? AND id = ?', userId, id);
      return r ? card(r) : null;
    },
    create: async (userId: string, c: { title: string; body: string; projectId: string | null; order: number }): Promise<Card> => {
      const id = shortId('c');
      const t = now();
      this.run(
        `INSERT INTO cards (id, user_id, project_id, title, body, state, worker_id, session_id, ord, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'inbox', NULL, NULL, ?, NULL, ?, ?)`,
        id, userId, c.projectId, c.title, c.body, c.order, t, t,
      );
      return card(this.one('SELECT * FROM cards WHERE id = ?', id)!);
    },
    update: async (userId: string, id: string, patch: {
      title?: string; body?: string; projectId?: string | null; state?: CardState;
      workerId?: string | null; sessionId?: string | null; order?: number; error?: string | null;
    }): Promise<Card | null> => {
      const cols: Record<string, string | number | null | undefined> = {
        title: patch.title, body: patch.body, project_id: patch.projectId, state: patch.state,
        worker_id: patch.workerId, session_id: patch.sessionId, ord: patch.order, error: patch.error,
      };
      const sets: string[] = [];
      const args: (string | number | null)[] = [];
      for (const [col, v] of Object.entries(cols)) {
        if (v === undefined) continue;
        sets.push(`${col} = ?`);
        args.push(v);
      }
      sets.push('updated_at = ?');
      args.push(now());
      const changes = this.run(`UPDATE cards SET ${sets.join(', ')} WHERE user_id = ? AND id = ?`, ...args, userId, id);
      if (changes === 0) return null;
      return card(this.one('SELECT * FROM cards WHERE id = ?', id)!);
    },
    delete: async (userId: string, id: string): Promise<boolean> =>
      this.run('DELETE FROM cards WHERE user_id = ? AND id = ?', userId, id) > 0,
    maxOrder: async (userId: string, state: CardState, workerId: string | null): Promise<number> => {
      const r = workerId === null
        ? this.one('SELECT MAX(ord) AS m FROM cards WHERE user_id = ? AND state = ?', userId, state)
        : this.one('SELECT MAX(ord) AS m FROM cards WHERE user_id = ? AND state = ? AND worker_id = ?', userId, state, workerId);
      return r?.m == null ? -1 : Number(r.m);
    },
    deleteByProject: async (userId: string, projectId: string): Promise<Card[]> =>
      this.tx(() => {
        const rows = this.all('SELECT * FROM cards WHERE user_id = ? AND project_id = ? ORDER BY ord, created_at, rowid', userId, projectId);
        this.run('DELETE FROM cards WHERE user_id = ? AND project_id = ?', userId, projectId);
        return rows.map(card);
      }),
    forWorker: async (workerId: string, userId: string): Promise<Card[]> =>
      this.all(
        "SELECT * FROM cards WHERE worker_id = ? AND user_id = ? AND state IN ('queued', 'running') ORDER BY ord, created_at, rowid",
        workerId, userId,
      ).map(card),
    byWorker: async (workerId: string): Promise<Card[]> =>
      this.all('SELECT * FROM cards WHERE worker_id = ? ORDER BY ord, created_at, rowid', workerId).map(card),
  };

  memories = {
    get: async (userId: string, scope: MemoryScope, projectId: string | null): Promise<MemoryDoc | null> => {
      const r = this.one(
        'SELECT * FROM memories WHERE user_id = ? AND scope = ? AND project_id = ?', userId, scope, memoryProjectKey(scope, projectId),
      );
      return r ? memory(r) : null;
    },
    put: async (userId: string, scope: MemoryScope, projectId: string | null, content: string): Promise<MemoryDoc> => {
      const key = memoryProjectKey(scope, projectId);
      this.run(
        `INSERT INTO memories (user_id, scope, project_id, content, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, scope, project_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
        userId, scope, key, content, now(),
      );
      return memory(this.one('SELECT * FROM memories WHERE user_id = ? AND scope = ? AND project_id = ?', userId, scope, key)!);
    },
    deleteProject: async (userId: string, projectId: string): Promise<void> => {
      this.run("DELETE FROM memories WHERE user_id = ? AND scope = 'project' AND project_id = ?", userId, projectId);
    },
  };

  private upsertIndex(userId: string, entries: SessionIndexEntry[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO session_index (worker_id, session_id, user_id, title, preview, status, project_id, cwd, runtime, model, parent_session_id, parent_worker_id, link_name, recap, git_branch, created_at, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(worker_id, session_id) DO UPDATE SET user_id = excluded.user_id, title = excluded.title,
         preview = excluded.preview, status = excluded.status, project_id = excluded.project_id, cwd = excluded.cwd,
         runtime = excluded.runtime, model = excluded.model,
         parent_session_id = excluded.parent_session_id, parent_worker_id = excluded.parent_worker_id,
         link_name = excluded.link_name, recap = excluded.recap, git_branch = excluded.git_branch,
         created_at = excluded.created_at, last_activity_at = excluded.last_activity_at`,
    );
    for (const e of entries) {
      stmt.run(
        e.workerId, e.sessionId, userId, e.title, e.preview, e.status, e.projectId, e.cwd,
        e.runtime ?? null, e.model ?? null,
        e.parentSessionId ?? null, e.parentWorkerId ?? null,
        e.linkName ?? null, e.recap ?? null, e.gitBranch ?? null,
        e.createdAt, e.lastActivityAt,
      );
    }
  }

  sessionIndex = {
    replaceWorker: async (userId: string, workerId: string, entries: SessionIndexEntry[]): Promise<void> => {
      this.tx(() => {
        this.run('DELETE FROM session_index WHERE worker_id = ?', workerId);
        this.upsertIndex(userId, entries.map((e) => ({ ...e, workerId })));
      });
    },
    upsert: async (userId: string, entries: SessionIndexEntry[]): Promise<void> => {
      this.tx(() => this.upsertIndex(userId, entries));
    },
    remove: async (workerId: string, sessionIds: string[]): Promise<void> => {
      this.tx(() => {
        const stmt = this.db.prepare('DELETE FROM session_index WHERE worker_id = ? AND session_id = ?');
        for (const id of sessionIds) stmt.run(workerId, id);
      });
    },
    query: async (userId: string, f: { projectId?: string; workerId?: string; q?: string; limit: number }): Promise<SessionIndexEntry[]> => {
      let sql = 'SELECT * FROM session_index WHERE user_id = ?';
      const args: (string | number)[] = [userId];
      if (f.projectId !== undefined) { sql += ' AND project_id = ?'; args.push(f.projectId); }
      if (f.workerId !== undefined) { sql += ' AND worker_id = ?'; args.push(f.workerId); }
      if (f.q) {
        sql += ' AND (instr(lower(title), lower(?)) > 0 OR instr(lower(preview), lower(?)) > 0)';
        args.push(f.q, f.q);
      }
      sql += ' ORDER BY last_activity_at DESC, rowid DESC LIMIT ?';
      args.push(f.limit);
      return this.all(sql, ...args).map(indexEntry);
    },
    clearProject: async (userId: string, projectId: string): Promise<void> => {
      this.run('UPDATE session_index SET project_id = NULL WHERE user_id = ? AND project_id = ?', userId, projectId);
    },
    deleteWorker: async (workerId: string): Promise<void> => {
      this.run('DELETE FROM session_index WHERE worker_id = ?', workerId);
    },
  };

  apiTokens = {
    create: async (userId: string, label: string, tokenHash: string): Promise<ApiTokenRow> => {
      const id = shortId('t');
      this.run(
        'INSERT INTO api_tokens (id, user_id, label, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, NULL)',
        id, userId, label, tokenHash, now(),
      );
      return apiToken(this.one('SELECT * FROM api_tokens WHERE id = ?', id)!);
    },
    list: async (userId: string): Promise<ApiTokenRow[]> =>
      this.all('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at, rowid', userId).map(apiToken),
    get: async (tokenHash: string): Promise<ApiTokenRow | null> => {
      const r = this.one('SELECT * FROM api_tokens WHERE token_hash = ?', tokenHash);
      return r ? apiToken(r) : null;
    },
    touch: async (id: string): Promise<void> => {
      this.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), id);
    },
    delete: async (userId: string, id: string): Promise<boolean> =>
      this.run('DELETE FROM api_tokens WHERE user_id = ? AND id = ?', userId, id) > 0,
  };

  installCodes = {
    create: async (userId: string, codeHash: string, label: string | null, expiresAt: number): Promise<void> => {
      this.run(
        'INSERT INTO install_codes (code_hash, user_id, label, expires_at, used_by, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
        codeHash, userId, label, expiresAt, now(),
      );
    },
    get: async (codeHash: string): Promise<InstallCodeRow | null> => {
      const r = this.one('SELECT * FROM install_codes WHERE code_hash = ?', codeHash);
      return r ? installCode(r) : null;
    },
    consume: async (codeHash: string, workerId: string, nowMs: number): Promise<InstallCodeRow | null> => {
      const changes = this.run(
        'UPDATE install_codes SET used_by = ? WHERE code_hash = ? AND expires_at > ? AND (used_by IS NULL OR used_by = ?)',
        workerId, codeHash, nowMs, workerId,
      );
      if (changes === 0) return null;
      return installCode(this.one('SELECT * FROM install_codes WHERE code_hash = ?', codeHash)!);
    },
  };

  allowlist = {
    list: async (): Promise<AllowlistRow[]> => this.all('SELECT * FROM allowlist ORDER BY email').map(allowlistRow),
    get: async (email: string): Promise<AllowlistRow | null> => {
      const r = this.one('SELECT * FROM allowlist WHERE email = ?', email);
      return r ? allowlistRow(r) : null;
    },
    count: async (): Promise<number> => Number(this.one('SELECT COUNT(*) AS n FROM allowlist')!.n),
    bootstrap: async (email: string): Promise<boolean> =>
      this.tx(() => {
        if (Number(this.one('SELECT COUNT(*) AS n FROM allowlist')!.n) > 0) return false;
        this.run('INSERT INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, ?, ?)', email, 'admin', 'bootstrap', now());
        return true;
      }),
    put: async (email: string, role: AllowlistRole, addedBy: string): Promise<AllowlistRow | 'last_admin'> =>
      this.tx((): AllowlistRow | 'last_admin' => {
        const ex = this.one('SELECT * FROM allowlist WHERE email = ?', email);
        if (!ex) {
          this.run('INSERT INTO allowlist (email, role, added_by, created_at) VALUES (?, ?, ?, ?)', email, role, addedBy, now());
        } else {
          if (ex.role === 'admin' && role !== 'admin' && this.adminCount() <= 1) return 'last_admin';
          this.run('UPDATE allowlist SET role = ? WHERE email = ?', role, email);
        }
        return allowlistRow(this.one('SELECT * FROM allowlist WHERE email = ?', email)!);
      }),
    delete: async (email: string): Promise<'ok' | 'not_found' | 'last_admin'> =>
      this.tx((): 'ok' | 'not_found' | 'last_admin' => {
        const ex = this.one('SELECT role FROM allowlist WHERE email = ?', email);
        if (!ex) return 'not_found';
        if (ex.role === 'admin' && this.adminCount() <= 1) return 'last_admin';
        this.run('DELETE FROM allowlist WHERE email = ?', email);
        return 'ok';
      }),
  };
  private adminCount(): number {
    return Number(this.one("SELECT COUNT(*) AS n FROM allowlist WHERE role = 'admin'")!.n);
  }

  accessRequests = {
    record: async (email: string): Promise<AccessRequest> => {
      const t = now();
      this.run(
        `INSERT INTO access_requests (email, status, attempts, requested_at, updated_at) VALUES (?, 'pending', 1, ?, ?)
         ON CONFLICT(email) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at`,
        email, t, t,
      );
      return accessRequest(this.one('SELECT * FROM access_requests WHERE email = ?', email)!);
    },
    get: async (email: string): Promise<AccessRequest | null> => {
      const r = this.one('SELECT * FROM access_requests WHERE email = ?', email);
      return r ? accessRequest(r) : null;
    },
    list: async (): Promise<AccessRequest[]> =>
      this.all('SELECT * FROM access_requests ORDER BY updated_at DESC, rowid DESC').map(accessRequest),
    setStatus: async (email: string, status: AccessRequestStatus): Promise<AccessRequest | null> => {
      if (this.run('UPDATE access_requests SET status = ?, updated_at = ? WHERE email = ?', status, now(), email) === 0) return null;
      return accessRequest(this.one('SELECT * FROM access_requests WHERE email = ?', email)!);
    },
    delete: async (email: string): Promise<boolean> => this.run('DELETE FROM access_requests WHERE email = ?', email) > 0,
  };

  admin = {
    counts: async () => {
      const by = (sql: string) => Object.fromEntries(this.all(sql).map((r) => [String(r.user_id), Number(r.n)]));
      return {
        sessionsByUser: by('SELECT user_id, COUNT(*) AS n FROM session_index GROUP BY user_id'),
        apiTokensByUser: by('SELECT user_id, COUNT(*) AS n FROM api_tokens GROUP BY user_id'),
        sessions: Number(this.one('SELECT COUNT(*) AS n FROM session_index')!.n),
        cards: Number(this.one('SELECT COUNT(*) AS n FROM cards')!.n),
      };
    },
  };

  settings = {
    get: async (userId: string): Promise<AccountSettings> => {
      const r = this.one(
        'SELECT e2e, auto_compact_enabled, auto_compact_threshold_tokens, auto_compact_keep_recent_tokens, cross_machine_spawn, api_providers_json FROM settings WHERE user_id = ?',
        userId,
      );
      let secrets: AccountApiProviderSecret[] = [];
      if (r && typeof r.api_providers_json === 'string' && r.api_providers_json) {
        try { secrets = JSON.parse(r.api_providers_json) as AccountApiProviderSecret[]; } catch { secrets = []; }
      }
      const views = Array.isArray(secrets) ? secrets.map(toApiProviderView) : [];
      const uRow = this.one('SELECT space_slug FROM users WHERE id = ?', userId);
      const spaceSlug = typeof uRow?.space_slug === 'string' && uRow.space_slug ? uRow.space_slug : undefined;
      return {
        e2e: r ? Number(r.e2e) !== 0 : false,
        crossMachineSpawn: r ? Number(r.cross_machine_spawn) !== 0 : false,
        autoCompact: r
          ? normalizeAutoCompact({
            enabled: Number(r.auto_compact_enabled) !== 0,
            thresholdTokens: Number(r.auto_compact_threshold_tokens),
            keepRecentTokens: Number(r.auto_compact_keep_recent_tokens),
          })
          : { ...DEFAULT_AUTO_COMPACT },
        ...(spaceSlug ? { spaceSlug } : {}),
        ...(views.length > 0 ? { apiProviders: views } : {}),
      };
    },
    put: async (userId: string, s: AccountSettings): Promise<AccountSettings> => {
      const a = normalizeAutoCompact(s.autoCompact);
      const cms = Boolean(s.crossMachineSpawn);
      this.run(
        'INSERT INTO settings (user_id, e2e, auto_compact_enabled, auto_compact_threshold_tokens, auto_compact_keep_recent_tokens, cross_machine_spawn) '
        + 'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET e2e = excluded.e2e, '
        + 'auto_compact_enabled = excluded.auto_compact_enabled, auto_compact_threshold_tokens = excluded.auto_compact_threshold_tokens, '
        + 'auto_compact_keep_recent_tokens = excluded.auto_compact_keep_recent_tokens, cross_machine_spawn = excluded.cross_machine_spawn',
        userId, s.e2e ? 1 : 0, a.enabled ? 1 : 0, a.thresholdTokens, a.keepRecentTokens, cms ? 1 : 0,
      );
      return this.settings.get(userId);
    },
    getApiProviders: async (userId: string): Promise<AccountApiProviderSecret[]> => {
      const r = this.one('SELECT api_providers_json FROM settings WHERE user_id = ?', userId);
      if (!r || typeof r.api_providers_json !== 'string' || !r.api_providers_json) return [];
      try {
        const parsed = JSON.parse(r.api_providers_json);
        return Array.isArray(parsed) ? (parsed as AccountApiProviderSecret[]) : [];
      } catch {
        return [];
      }
    },
    putApiProviders: async (userId: string, list: AccountApiProviderSecret[]): Promise<AccountApiProviderView[]> => {
      const json = JSON.stringify(list);
      this.run(
        'INSERT INTO settings (user_id, api_providers_json) VALUES (?, ?) '
        + 'ON CONFLICT(user_id) DO UPDATE SET api_providers_json = excluded.api_providers_json',
        userId, json,
      );
      return list.map(toApiProviderView);
    },
  };

  apps: SaasStore['apps'] = {
    ensureSpaceSlug: async (userId: string): Promise<string> =>
      this.tx(() => {
        const u = this.one('SELECT id, email, space_slug FROM users WHERE id = ?', userId);
        if (!u) throw new Error(`user ${userId} not found`);
        if (typeof u.space_slug === 'string' && u.space_slug.length >= 2) {
          return u.space_slug;
        }
        const base = deriveSpaceBaseFromEmail(String(u.email), String(u.id));
        let candidate = base;
        for (let i = 2; i < 1000; i++) {
          const taken = this.one('SELECT id FROM users WHERE space_slug = ?', candidate);
          if (!taken) break;
          const suffix = String(i);
          candidate = `${base.slice(0, 20 - suffix.length)}${suffix}`;
        }
        this.run('UPDATE users SET space_slug = ? WHERE id = ?', candidate, userId);
        return candidate;
      }),

    setSpaceSlug: async (userId: string, slug: string): Promise<string | 'conflict'> =>
      this.tx(() => {
        const clean = slug.trim().toLowerCase();
        if (!/^[a-z0-9]{2,20}$/.test(clean) || RESERVED_SPACE_SLUGS.has(clean)) {
          throw new Error('spaceSlug must be 2-20 lowercase letters or digits (no hyphens)');
        }
        const existing = this.one('SELECT id FROM users WHERE space_slug = ?', clean);
        if (existing && String(existing.id) !== userId) return 'conflict';
        this.run('UPDATE users SET space_slug = ? WHERE id = ?', clean, userId);
        return clean;
      }),

    findUserBySpaceSlug: async (spaceSlug: string): Promise<UserRow | null> => {
      const r = this.one('SELECT * FROM users WHERE space_slug = ?', spaceSlug.trim().toLowerCase());
      return r ? user(r) : null;
    },

    listByUser: async (userId: string): Promise<HostedAppRow[]> =>
      this.all('SELECT * FROM hosted_apps WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC', userId).map(hostedApp),

    getById: async (userId: string, id: string): Promise<HostedAppRow | null> => {
      const r = this.one('SELECT * FROM hosted_apps WHERE user_id = ? AND id = ?', userId, id);
      return r ? hostedApp(r) : null;
    },

    getBySlug: async (userId: string, slug: string): Promise<HostedAppRow | null> => {
      const r = this.one('SELECT * FROM hosted_apps WHERE user_id = ? AND slug = ?', userId, slug.trim().toLowerCase());
      return r ? hostedApp(r) : null;
    },

    upsert: async (userId, input): Promise<HostedAppRow> =>
      this.tx(() => {
        const t = now();
        const slug = input.slug.trim().toLowerCase();
        const existing = this.one('SELECT id FROM hosted_apps WHERE user_id = ? AND slug = ?', userId, slug);
        if (existing) {
          const id = String(existing.id);
          this.run(
            `UPDATE hosted_apps SET
              title = ?, description = ?, visibility = ?, allow_workspace_members = ?,
              allowed_emails_json = ?, secrets_enc = ?, enabled = ?, active_version_id = ?,
              has_api = ?, releases_json = ?, storage_bytes = ?, updated_at = ?
             WHERE id = ? AND user_id = ?`,
            input.title,
            input.description,
            input.visibility,
            input.allowWorkspaceMembers ? 1 : 0,
            JSON.stringify(input.allowedEmails),
            input.secretsEnc,
            input.enabled ? 1 : 0,
            input.activeVersionId,
            input.hasApi ? 1 : 0,
            JSON.stringify(input.releases),
            input.storageBytes,
            t,
            id,
            userId,
          );
          return hostedApp(this.one('SELECT * FROM hosted_apps WHERE id = ?', id)!);
        }
        const id = shortId('app');
        this.run(
          `INSERT INTO hosted_apps (
            id, user_id, slug, title, description, visibility, allow_workspace_members,
            allowed_emails_json, secrets_enc, enabled, active_version_id, has_api,
            releases_json, storage_bytes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          userId,
          slug,
          input.title,
          input.description,
          input.visibility,
          input.allowWorkspaceMembers ? 1 : 0,
          JSON.stringify(input.allowedEmails),
          input.secretsEnc,
          input.enabled ? 1 : 0,
          input.activeVersionId,
          input.hasApi ? 1 : 0,
          JSON.stringify(input.releases),
          input.storageBytes,
          t,
          t,
        );
        return hostedApp(this.one('SELECT * FROM hosted_apps WHERE id = ?', id)!);
      }),

    update: async (userId, id, patch): Promise<HostedAppRow | null> =>
      this.tx(() => {
        const curRow = this.one('SELECT * FROM hosted_apps WHERE user_id = ? AND id = ?', userId, id);
        if (!curRow) return null;
        const cur = hostedApp(curRow);
        const t = now();
        this.run(
          `UPDATE hosted_apps SET
            title = ?, description = ?, visibility = ?, allow_workspace_members = ?,
            allowed_emails_json = ?, secrets_enc = ?, enabled = ?, active_version_id = ?,
            has_api = ?, releases_json = ?, storage_bytes = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
          patch.title ?? cur.title,
          patch.description ?? cur.description,
          patch.visibility ?? cur.visibility,
          (patch.allowWorkspaceMembers ?? cur.allowWorkspaceMembers) ? 1 : 0,
          JSON.stringify(patch.allowedEmails ?? cur.allowedEmails),
          patch.secretsEnc ?? cur.secretsEnc,
          (patch.enabled ?? cur.enabled) ? 1 : 0,
          patch.activeVersionId !== undefined ? patch.activeVersionId : cur.activeVersionId,
          (patch.hasApi ?? cur.hasApi) ? 1 : 0,
          JSON.stringify(patch.releases ?? cur.releases),
          patch.storageBytes ?? cur.storageBytes,
          t,
          id,
          userId,
        );
        return hostedApp(this.one('SELECT * FROM hosted_apps WHERE id = ?', id)!);
      }),

    delete: async (userId: string, id: string): Promise<boolean> =>
      this.run('DELETE FROM hosted_apps WHERE user_id = ? AND id = ?', userId, id) > 0,
  };

  routines: SaasStore['routines'] = {
    listByUser: async (userId: string): Promise<RoutineRow[]> =>
      this.all('SELECT * FROM routines WHERE user_id = ? ORDER BY created_at DESC', userId).map(routineRow),

    getById: async (userId: string, id: string): Promise<RoutineRow | null> => {
      const r = this.one('SELECT * FROM routines WHERE user_id = ? AND id = ?', userId, id);
      return r ? routineRow(r) : null;
    },

    getByWebhookToken: async (webhookToken: string): Promise<RoutineRow | null> => {
      const r = this.one('SELECT * FROM routines WHERE webhook_token = ?', webhookToken);
      return r ? routineRow(r) : null;
    },

    listDue: async (nowIso: string): Promise<RoutineRow[]> =>
      this.all(
        'SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC',
        nowIso,
      ).map(routineRow),

    create: async (userId, input): Promise<RoutineRow> =>
      this.tx(() => {
        const id = shortId('rtn');
        const t = now();
        this.run(
          `INSERT INTO routines (
            id, user_id, name, prompt, enabled, cron_expr, timezone, worker_id, project_id,
            cwd, runtime, model, thinking, approval_mode, session_mode, anchor_session_id,
            last_session_id, use_worktree, catch_up_offline, webhook_token, next_run_at,
            last_run_at, last_run_status, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          userId,
          input.name,
          input.prompt,
          input.enabled ? 1 : 0,
          input.cronExpr,
          input.timezone,
          input.workerId,
          input.projectId,
          input.cwd,
          input.runtime,
          input.model,
          input.thinking,
          input.approvalMode,
          input.sessionMode,
          input.anchorSessionId,
          input.lastSessionId,
          input.useWorktree ? 1 : 0,
          input.catchUpOffline ? 1 : 0,
          input.webhookToken,
          input.nextRunAt,
          input.lastRunAt,
          input.lastRunStatus,
          input.lastError,
          t,
          t,
        );
        return routineRow(this.one('SELECT * FROM routines WHERE id = ?', id)!);
      }),

    update: async (userId, id, patch): Promise<RoutineRow | null> =>
      this.tx(() => {
        const curRow = this.one('SELECT * FROM routines WHERE user_id = ? AND id = ?', userId, id);
        if (!curRow) return null;
        const cur = routineRow(curRow);
        const t = now();
        this.run(
          `UPDATE routines SET
            name = ?, prompt = ?, enabled = ?, cron_expr = ?, timezone = ?, worker_id = ?,
            project_id = ?, cwd = ?, runtime = ?, model = ?, thinking = ?, approval_mode = ?,
            session_mode = ?, anchor_session_id = ?, last_session_id = ?, use_worktree = ?,
            catch_up_offline = ?, webhook_token = ?, next_run_at = ?, last_run_at = ?,
            last_run_status = ?, last_error = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
          patch.name ?? cur.name,
          patch.prompt ?? cur.prompt,
          (patch.enabled ?? cur.enabled) ? 1 : 0,
          patch.cronExpr !== undefined ? patch.cronExpr : cur.cronExpr,
          patch.timezone ?? cur.timezone,
          patch.workerId ?? cur.workerId,
          patch.projectId !== undefined ? patch.projectId : cur.projectId,
          patch.cwd ?? cur.cwd,
          patch.runtime ?? cur.runtime,
          patch.model ?? cur.model,
          patch.thinking ?? cur.thinking,
          patch.approvalMode ?? cur.approvalMode,
          patch.sessionMode ?? cur.sessionMode,
          patch.anchorSessionId !== undefined ? patch.anchorSessionId : cur.anchorSessionId,
          patch.lastSessionId !== undefined ? patch.lastSessionId : cur.lastSessionId,
          (patch.useWorktree ?? cur.useWorktree) ? 1 : 0,
          (patch.catchUpOffline ?? cur.catchUpOffline) ? 1 : 0,
          patch.webhookToken ?? cur.webhookToken,
          patch.nextRunAt !== undefined ? patch.nextRunAt : cur.nextRunAt,
          patch.lastRunAt !== undefined ? patch.lastRunAt : cur.lastRunAt,
          patch.lastRunStatus !== undefined ? patch.lastRunStatus : cur.lastRunStatus,
          patch.lastError !== undefined ? patch.lastError : cur.lastError,
          t,
          id,
          userId,
        );
        return routineRow(this.one('SELECT * FROM routines WHERE id = ?', id)!);
      }),

    delete: async (userId: string, id: string): Promise<boolean> =>
      this.tx(() => {
        const deleted = this.run('DELETE FROM routines WHERE user_id = ? AND id = ?', userId, id) > 0;
        if (deleted) {
          this.run('DELETE FROM routine_runs WHERE routine_id = ? AND user_id = ?', id, userId);
        }
        return deleted;
      }),

    createRun: async (input): Promise<RoutineRunRow> =>
      this.tx(() => {
        const id = shortId('rrun');
        this.run(
          `INSERT INTO routine_runs (
            id, routine_id, user_id, trigger_kind, status, worker_id, session_id, session_title,
            summary, error, payload, triggered_at, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          input.routineId,
          input.userId,
          input.trigger,
          input.status,
          input.workerId,
          input.sessionId,
          input.sessionTitle,
          input.summary,
          input.error,
          input.payload,
          input.triggeredAt,
          input.startedAt,
          input.finishedAt,
        );
        return routineRunRow(this.one('SELECT * FROM routine_runs WHERE id = ?', id)!);
      }),

    updateRun: async (id, patch): Promise<RoutineRunRow | null> =>
      this.tx(() => {
        const curRow = this.one('SELECT * FROM routine_runs WHERE id = ?', id);
        if (!curRow) return null;
        const cur = routineRunRow(curRow);
        this.run(
          `UPDATE routine_runs SET
            status = ?, session_id = ?, session_title = ?, summary = ?, error = ?,
            payload = ?, triggered_at = ?, started_at = ?, finished_at = ?
           WHERE id = ?`,
          patch.status ?? cur.status,
          patch.sessionId !== undefined ? patch.sessionId : cur.sessionId,
          patch.sessionTitle !== undefined ? patch.sessionTitle : cur.sessionTitle,
          patch.summary !== undefined ? patch.summary : cur.summary,
          patch.error !== undefined ? patch.error : cur.error,
          patch.payload !== undefined ? patch.payload : cur.payload,
          patch.triggeredAt ?? cur.triggeredAt,
          patch.startedAt !== undefined ? patch.startedAt : cur.startedAt,
          patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
          id,
        );
        return routineRunRow(this.one('SELECT * FROM routine_runs WHERE id = ?', id)!);
      }),

    listRuns: async (userId: string, routineId: string, limit = 30): Promise<RoutineRunRow[]> =>
      this.all(
        'SELECT * FROM routine_runs WHERE user_id = ? AND routine_id = ? ORDER BY triggered_at DESC LIMIT ?',
        userId,
        routineId,
        Math.max(1, Math.min(200, limit)),
      ).map(routineRunRow),

    listOfflineRunsForWorker: async (workerId: string): Promise<RoutineRunRow[]> =>
      this.all(
        "SELECT * FROM routine_runs WHERE worker_id = ? AND status = 'queued_offline' ORDER BY triggered_at ASC",
        workerId,
      ).map(routineRunRow),

    listRunningRunsForWorker: async (workerId: string): Promise<RoutineRunRow[]> =>
      this.all(
        "SELECT * FROM routine_runs WHERE worker_id = ? AND status = 'running' ORDER BY triggered_at DESC",
        workerId,
      ).map(routineRunRow),
  };

  projectActivity: SaasStore['projectActivity'] = {
    append: async (userId: string, input: ProjectActivityInsert): Promise<ProjectActivityEvent> =>
      this.tx(() => {
        const t = now();
        const commitsJson = input.commits && input.commits.length > 0 ? JSON.stringify(input.commits) : null;
        const pathsJson = input.touchedPaths && input.touchedPaths.length > 0 ? JSON.stringify(input.touchedPaths) : null;
        const stmt = this.db.prepare(
          `INSERT INTO project_activity (
            user_id, project_id, kind, worker_id, session_id, session_title, link_name,
            cwd, git_branch, commits_json, touched_paths_json, summary, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const res = stmt.run(
          userId,
          input.projectId ?? null,
          input.kind,
          input.workerId ?? null,
          input.sessionId ?? null,
          input.sessionTitle ?? null,
          input.linkName ?? null,
          input.cwd ?? null,
          input.gitBranch ?? null,
          commitsJson,
          pathsJson,
          input.summary,
          t,
        );
        const seq = Number(res.lastInsertRowid);
        // Keep ring buffer bounded to newest 200 events per (userId, projectId/global)
        if (input.projectId) {
          this.run(
            `DELETE FROM project_activity
             WHERE user_id = ? AND project_id = ?
               AND seq NOT IN (
                 SELECT seq FROM project_activity WHERE user_id = ? AND project_id = ? ORDER BY seq DESC LIMIT 200
               )`,
            userId,
            input.projectId,
            userId,
            input.projectId,
          );
        } else {
          this.run(
            `DELETE FROM project_activity
             WHERE user_id = ? AND project_id IS NULL
               AND seq NOT IN (
                 SELECT seq FROM project_activity WHERE user_id = ? AND project_id IS NULL ORDER BY seq DESC LIMIT 100
               )`,
            userId,
            userId,
          );
        }
        return projectActivityRow(this.one('SELECT * FROM project_activity WHERE seq = ?', seq)!);
      }),

    query: async (userId, opts) => {
      const maxRow = this.one('SELECT COALESCE(MAX(seq), 0) AS m FROM project_activity WHERE user_id = ?', userId);
      const latestSeq = Number(maxRow?.m ?? 0);
      const afterSeq = typeof opts.afterSeq === 'number' && Number.isFinite(opts.afterSeq) ? Math.max(0, Math.floor(opts.afterSeq)) : 0;
      const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.max(1, Math.min(100, Math.floor(opts.limit))) : 25;

      let rows: Row[];
      if (opts.projectId === undefined) {
        rows = this.all(
          'SELECT * FROM project_activity WHERE user_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?',
          userId,
          afterSeq,
          limit + 1,
        );
      } else if (opts.projectId === null) {
        rows = this.all(
          'SELECT * FROM project_activity WHERE user_id = ? AND project_id IS NULL AND seq > ? ORDER BY seq DESC LIMIT ?',
          userId,
          afterSeq,
          limit + 1,
        );
      } else if (opts.includeGlobal !== false) {
        rows = this.all(
          'SELECT * FROM project_activity WHERE user_id = ? AND (project_id = ? OR project_id IS NULL) AND seq > ? ORDER BY seq DESC LIMIT ?',
          userId,
          opts.projectId,
          afterSeq,
          limit + 1,
        );
      } else {
        rows = this.all(
          'SELECT * FROM project_activity WHERE user_id = ? AND project_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?',
          userId,
          opts.projectId,
          afterSeq,
          limit + 1,
        );
      }

      const hasMore = rows.length > limit;
      const trimmed = (hasMore ? rows.slice(0, limit) : rows).reverse();
      return {
        latestSeq,
        events: trimmed.map(projectActivityRow),
        hasMore,
      };
    },

    deleteProject: async (userId: string, projectId: string): Promise<void> => {
      this.run('DELETE FROM project_activity WHERE user_id = ? AND project_id = ?', userId, projectId);
    },
  };

  async close(): Promise<void> {
    this.db.close();
  }
}

function projectActivityRow(r: Row): ProjectActivityEvent {
  let commits: ProjectActivityCommit[] | undefined;
  if (typeof r.commits_json === 'string' && r.commits_json) {
    try {
      const parsed = JSON.parse(r.commits_json);
      if (Array.isArray(parsed) && parsed.length > 0) commits = parsed as ProjectActivityCommit[];
    } catch {
      // ignore malformed JSON
    }
  }
  let touchedPaths: string[] | undefined;
  if (typeof r.touched_paths_json === 'string' && r.touched_paths_json) {
    try {
      const parsed = JSON.parse(r.touched_paths_json);
      if (Array.isArray(parsed) && parsed.length > 0) touchedPaths = parsed as string[];
    } catch {
      // ignore malformed JSON
    }
  }
  return {
    seq: Number(r.seq),
    projectId: (r.project_id as string | null) ?? null,
    kind: r.kind as ProjectActivityKind,
    workerId: (r.worker_id as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    ...(typeof r.session_title === 'string' && r.session_title ? { sessionTitle: r.session_title } : {}),
    ...(typeof r.link_name === 'string' && r.link_name ? { linkName: r.link_name } : {}),
    ...(typeof r.cwd === 'string' && r.cwd ? { cwd: r.cwd } : {}),
    ...(typeof r.git_branch === 'string' && r.git_branch ? { gitBranch: r.git_branch } : {}),
    ...(commits ? { commits } : {}),
    ...(touchedPaths ? { touchedPaths } : {}),
    summary: String(r.summary ?? ''),
    createdAt: String(r.created_at ?? ''),
  };
}
