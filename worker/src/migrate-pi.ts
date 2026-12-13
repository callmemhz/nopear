// Idempotent, backup-first migration of Pi sessions into NoPear's native `Message` JSONL format:
// 1) Materializes ~/.nopear/agent/{models.json,auth.json} as standalone files (detaching any symlink to ~/.pi)
// 2) Optionally imports any unimported local ~/.pi/agent/sessions/*.jsonl files via `importPiSessions`
// 3) Backs up `sessions.json` and every raw Pi DAG `*.jsonl` file under `$NOPEAR_HOME/backups/pi-migration-<ts>/`
// 4) Converts every Pi DAG transcript in `sessions.json` to NoPear Native `Message` JSONL (extracting inline
//    base64 images into `BlobStore`, linearizing rewound `leafId` branches, and backfilling empty previews).
//
//   npm run migrate-pi -w @nopear/worker -- [--dry-run] [--pi-sessions <dir>] [--skip-import]
import { existsSync, lstatSync } from 'node:fs';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BlobStore } from './agent/blobs';
import { previewOf } from './agent/mapping';
import { MetaStore } from './agent/meta-store';
import { convertPiRawToMessages, isPiTranscriptContent, writeNativeTranscript } from './agent/transcript';
import { loadLocalConfig, type LocalConfig } from './config';
import { importPiSessions, type ImportSummary } from './import-pi';

export interface MigratePiSummary {
  importedFromPiCli: ImportSummary | null;
  totalExamined: number;
  converted: number;
  alreadyNative: number;
  missingOrEmpty: number;
  totalMessages: number;
  detachedCredentials: string[];
  backupDir: string | null;
}

function previewOfMessages(msgs: readonly import('@nopear/protocol').Message[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === 'tool') continue;
    const p = previewOf(m);
    if (p) return p;
  }
  return '';
}

async function detachPiCredentialSymlinks(
  home: string,
  piAgentDir: string,
  dryRun: boolean,
): Promise<string[]> {
  const agentDir = join(home, 'agent');
  const detached: string[] = [];
  for (const file of ['models.json', 'auth.json', 'AGENTS.md'] as const) {
    const dest = join(agentDir, file);
    const src = join(piAgentDir, file);
    let isLink = false;
    let exists = false;
    try {
      const st = lstatSync(dest);
      isLink = st.isSymbolicLink();
      exists = true;
    } catch {
      exists = false;
    }

    if (isLink) {
      let content: Buffer | null = null;
      try {
        content = await readFile(dest);
      } catch {
        if (existsSync(src)) content = await readFile(src);
      }
      if (content) {
        if (!dryRun) {
          await unlink(dest);
          await writeFile(dest, content, { mode: 0o600 });
        }
        detached.push(dest);
      }
    } else if (!exists && existsSync(src)) {
      if (!dryRun) {
        await mkdir(agentDir, { recursive: true });
        const content = await readFile(src);
        await writeFile(dest, content, { mode: 0o600 });
      }
      detached.push(dest);
    }
  }
  return detached;
}

export async function migratePiToNative(opts: {
  cfg: LocalConfig;
  piSessionsDir?: string;
  piAgentDir?: string;
  skipImport?: boolean;
  dryRun?: boolean;
  log?: (msg: string) => void;
}): Promise<MigratePiSummary> {
  const { cfg, dryRun = false, skipImport = false } = opts;
  const log = opts.log ?? ((s: string) => console.log(s));
  const piAgentDir = opts.piAgentDir ?? join(homedir(), '.pi', 'agent');
  const piSessionsDir = opts.piSessionsDir ?? join(piAgentDir, 'sessions');

  const detachedCredentials = await detachPiCredentialSymlinks(cfg.home, piAgentDir, dryRun);
  for (const d of detachedCredentials) {
    log(`${dryRun ? '[dry-run] 将固化独立凭证文件' : '已固化独立凭证文件'}: ${d}`);
  }

  let importedFromPiCli: ImportSummary | null = null;
  if (!skipImport && existsSync(piSessionsDir)) {
    importedFromPiCli = await importPiSessions({
      source: piSessionsDir,
      cfg,
      dryRun,
      log,
    });
  }

  const metaPath = join(cfg.home, 'sessions.json');
  const store = new MetaStore(metaPath);
  if (existsSync(metaPath)) {
    await store.load();
  }

  const blobs = new BlobStore(join(cfg.home, 'blobs'));
  const candidates = store.list().filter((m) => !m.runtime || m.runtime === 'pi');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(cfg.home, 'backups', `pi-migration-${stamp}`);
  let createdBackup = false;

  const ensureBackupInit = async () => {
    if (dryRun || createdBackup) return;
    await mkdir(backupDir, { recursive: true });
    if (existsSync(metaPath)) {
      await copyFile(metaPath, join(backupDir, 'sessions.json'));
    }
    createdBackup = true;
  };

  let converted = 0;
  let alreadyNative = 0;
  let missingOrEmpty = 0;
  let totalMessages = 0;

  for (const meta of candidates) {
    if (!meta.sessionFile || !existsSync(meta.sessionFile)) {
      missingOrEmpty++;
      continue;
    }
    const raw = await readFile(meta.sessionFile, 'utf8').catch(() => '');
    if (!raw.trim()) {
      missingOrEmpty++;
      continue;
    }
    if (!isPiTranscriptContent(raw)) {
      alreadyNative++;
      continue;
    }

    const messages = await convertPiRawToMessages({
      sessionId: meta.id,
      raw,
      leafId: meta.leafId,
      blobs,
      onWarn: (w) => log(`[warn] ${meta.id}: ${w}`),
    });
    totalMessages += messages.length;

    if (dryRun) {
      log(`[dry-run] 将转换 ${meta.id} (${messages.length} 条消息) 「${meta.title}」`);
      converted++;
      continue;
    }

    await ensureBackupInit();
    const relFromHome = meta.sessionFile.startsWith(cfg.home)
      ? relative(cfg.home, meta.sessionFile)
      : join('external', `${meta.id}.pi.jsonl`);
    const backupFile = join(backupDir, relFromHome);
    await mkdir(dirname(backupFile), { recursive: true });
    await copyFile(meta.sessionFile, backupFile);

    await writeNativeTranscript(meta.sessionFile, messages);

    const computedPreview = !meta.preview ? previewOfMessages(messages) : meta.preview;
    const unset: Array<'leafId'> = meta.leafId !== undefined ? ['leafId'] : [];
    if (computedPreview !== meta.preview || unset.length > 0) {
      await store.patch(meta.id, { preview: computedPreview }, unset);
    }
    converted++;
  }

  return {
    importedFromPiCli,
    totalExamined: candidates.length,
    converted,
    alreadyNative,
    missingOrEmpty,
    totalMessages,
    detachedCredentials,
    backupDir: createdBackup ? backupDir : null,
  };
}

async function main(argv: string[]): Promise<void> {
  let dryRun = false;
  let skipImport = false;
  let piSessionsDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--dry-run') dryRun = true;
    else if (a === '--skip-import') skipImport = true;
    else if (a === '--pi-sessions') {
      const v = argv[++i];
      if (!v) throw new Error('--pi-sessions needs a directory');
      piSessionsDir = resolve(v.startsWith('~') ? join(homedir(), v.slice(1)) : v);
    } else {
      throw new Error(`unknown argument: ${a}（用法：migrate-pi [--dry-run] [--skip-import] [--pi-sessions <dir>]）`);
    }
  }

  const cfg = loadLocalConfig();
  console.log(`NOPEAR_HOME: ${cfg.home}${dryRun ? ' (dry-run)' : ''}`);
  const summary = await migratePiToNative({ cfg, piSessionsDir, skipImport, dryRun });
  console.log(
    [
      `—— Pi 会话迁移汇总${dryRun ? '（dry-run）' : ''} ——`,
      summary.importedFromPiCli
        ? `从 ~/.pi 新导入会话：${summary.importedFromPiCli.imported}（跳过已存在 ${summary.importedFromPiCli.skipped.alreadyImported}）`
        : '从 ~/.pi 导入：跳过',
      `扫描内置会话总数：${summary.totalExamined}`,
      `${dryRun ? '将转换为原生格式' : '已转换为原生格式'}：${summary.converted}（共 ${summary.totalMessages} 条消息）`,
      `已是原生格式：${summary.alreadyNative}`,
      `空文件或缺失：${summary.missingOrEmpty}`,
      summary.backupDir ? `原始备份目录：${summary.backupDir}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
