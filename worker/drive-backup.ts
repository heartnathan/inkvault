/**
 * Built-in note backups into the drive's own folder (/筆記備份/).
 *
 * Manual by default: every account gets a backup config of type "drive" with no schedule, so
 * backups only run when the user presses "back up now". Automatic backups are opt-in: set the
 * schedule to "daily" (03:17 UTC) or "weekly" (Sundays 04:17 UTC), both run from the single every-minute trigger. Each run writes one gzipped JSON snapshot of all notes,
 * folders and tags into DRIVE_DB and keeps the newest DRIVE_BACKUP_KEEP copies (default 30).
 * External WebDAV / S3 backups (worker/backups.ts) remain optional extras.
 */
import { mkdirp, writeFile, listChildren, deleteNode, joinPath } from "./drive/store";

export const DRIVE_BACKUP_DIR = "/筆記備份";
export const DRIVE_BACKUP_PREFIX = "inkvault-backup-";
export const DEFAULT_DRIVE_BACKUP_KEEP = 30;
export const DRIVE_BACKUP_NAME = "Inkvault 雲端硬碟（內建）";

export const driveConfigId = (accountId: string) => `drive-${accountId}`;

export function backupKeep(env: { DRIVE_BACKUP_KEEP?: string }): number {
  const n = Number(env.DRIVE_BACKUP_KEEP);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : DEFAULT_DRIVE_BACKUP_KEEP;
}

const INSERT_SQL = `INSERT OR IGNORE INTO backup_configs
  (id, account_id, type, name, enabled, schedule, encryption_key_hash, config_json, created_at, updated_at)`;

/** Make sure one account has its built-in drive backup config (idempotent, one query). */
export async function ensureDriveBackupConfig(db: D1Database, accountId: string, ts = Date.now()): Promise<void> {
  await db
    .prepare(`${INSERT_SQL} VALUES (?1, ?2, 'drive', ?3, 1, NULL, 'none', '{}', ?4, ?4)`)
    .bind(driveConfigId(accountId), accountId, DRIVE_BACKUP_NAME, ts)
    .run();
}

/** Same for every account (cron). */
export async function ensureAllDriveBackupConfigs(db: D1Database, ts = Date.now()): Promise<void> {
  await db
    .prepare(`${INSERT_SQL} SELECT 'drive-' || id, id, 'drive', ?1, 1, NULL, 'none', '{}', ?2, ?2 FROM accounts`)
    .bind(DRIVE_BACKUP_NAME, ts)
    .run();
}

export function backupFileName(ts: number, backupId: string): string {
  const d = new Date(ts);
  const p2 = (n: number) => String(n).padStart(2, "0");
  // UTC, e.g. 2026-12-05-031700 (sorts chronologically)
  const stamp = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  return `${DRIVE_BACKUP_PREFIX}${stamp}-${backupId.slice(0, 8)}.json.gz`;
}

/** Write one snapshot and prune old ones. Returns the drive path written. */
export async function writeDriveBackup(
  driveDb: D1Database,
  fileName: string,
  gz: Uint8Array,
  keep: number,
): Promise<{ path: string; pruned: number }> {
  await mkdirp(driveDb, DRIVE_BACKUP_DIR);
  const path = joinPath(DRIVE_BACKUP_DIR, fileName);
  await writeFile(driveDb, path, gz, "application/gzip");
  const pruned = await pruneDriveBackups(driveDb, keep);
  return { path, pruned };
}

/** Keep the newest `keep` snapshot files (names sort chronologically); other files are left alone. */
export async function pruneDriveBackups(driveDb: D1Database, keep: number): Promise<number> {
  const items = (await listChildren(driveDb, DRIVE_BACKUP_DIR))
    .filter((n) => !n.is_folder && n.name.startsWith(DRIVE_BACKUP_PREFIX) && n.name.endsWith(".json.gz"))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  let pruned = 0;
  for (const old of items.slice(keep)) {
    await deleteNode(driveDb, old.path, { force: true });
    pruned++;
  }
  return pruned;
}
