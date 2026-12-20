import { createHash } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../db.ts";
import { adoptLegacyDatabaseAtVersion, schemaFingerprint } from "./migration-engine.ts";
import { loadStoreMigrations, openVersionedStore } from "./versioned-store.ts";

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The caller must stop the Runtime and constrain all paths before entering here. */
export async function migrateLiveStoreWithRollback(input: {
  targetFile: string;
  recoveryDir: string;
  expectedSchemaFingerprint: string;
  expectedSnapshotSha256: string;
  verifyFinal: (store: Store) => void;
}): Promise<{ adopted_version: 2; schema_version: number; recovery_snapshot_sha256: string; failed_state_archived: false }> {
  mkdirSync(input.recoveryDir, { recursive: true });
  const snapshotPath = join(input.recoveryDir, "pre-migration.sqlite");
  if (existsSync(snapshotPath)) throw new Error("Recovery snapshot already exists; use a fresh recovery directory.");
  const source = new DatabaseSync(input.targetFile, { readOnly: true });
  try {
    if (schemaFingerprint(source) !== input.expectedSchemaFingerprint ||
      (source.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== 0 ||
      source.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get()) {
      throw new Error("Live database is not the reviewed unversioned second schema.");
    }
    if ((source.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check !== "ok") throw new Error("Live database integrity check failed.");
    await backup(source, snapshotPath);
  } finally { source.close(); }
  const recoveryHash = sha256(snapshotPath);
  if (recoveryHash !== input.expectedSnapshotSha256) throw new Error("Live database changed since the approved backup; migration has not started.");

  try {
    const adopted = new DatabaseSync(input.targetFile);
    try { adoptLegacyDatabaseAtVersion(adopted, loadStoreMigrations(), 2); }
    finally { adopted.close(); }
    const versioned = openVersionedStore(input.targetFile);
    try {
      if ((versioned.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== loadStoreMigrations().length) throw new Error("Live database did not reach the current numbered schema.");
      input.verifyFinal(versioned);
    } finally { versioned.close(); }
    return { adopted_version: 2, schema_version: loadStoreMigrations().length, recovery_snapshot_sha256: recoveryHash, failed_state_archived: false };
  } catch (cause) {
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const livePath = `${input.targetFile}${suffix}`;
        if (existsSync(livePath)) renameSync(livePath, join(input.recoveryDir, `failed-migration.sqlite${suffix}`));
      }
      copyFileSync(snapshotPath, input.targetFile);
      const restored = new DatabaseSync(input.targetFile, { readOnly: true });
      try {
        if (schemaFingerprint(restored) !== input.expectedSchemaFingerprint ||
          (restored.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== 0 ||
          (restored.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check !== "ok") {
          throw new Error("Restored database did not match the reviewed legacy schema.");
        }
      } finally { restored.close(); }
    } catch (rollbackError) {
      throw new Error("Versioned migration failed and automatic rollback was incomplete; keep Runtime stopped and inspect the recovery directory.",
        { cause: new AggregateError([cause, rollbackError]) });
    }
    throw new Error("Versioned migration failed; the original unversioned database was restored from the verified snapshot.", { cause });
  }
}
