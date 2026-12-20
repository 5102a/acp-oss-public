import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Append-only SQL migrations. SQL must not contain its own transaction control. */
export interface SqlMigration {
  version: number;
  name: string;
  sql: string;
}

export type MigrationErrorCode = "INVALID_PLAN" | "UNVERSIONED_DATABASE" | "SCHEMA_MISMATCH" | "VERSION_DRIFT" | "CHECKSUM_DRIFT" | "APPLY_FAILED";

export class MigrationError extends Error {
  constructor(readonly code: MigrationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MigrationError";
  }
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

const MARKER_TABLE = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

export function migrationChecksum(migration: SqlMigration): string {
  return createHash("sha256")
    .update(`${migration.version}\0${migration.name}\0${migration.sql}`)
    .digest("hex");
}

/** Exact original/LF pairs verified from the retained database and SQL bytes; no general newline normalization. */
export function matchesRecordedMigrationChecksum(current: string, recorded: string): boolean {
  if (current === recorded) return true;
  const pairs = [
    ['04bfb2e18881eb3e38c8891812c56929bb654b4364b259e62f28ea3d1f5c93ee', '32b2a5d55fd8f41dfce108dd03ad45a9a9c6dca12bf8c6a0734eff74c6df15f8'],
    ['017634db3f0f86af3b3a0932671ec773bfa355918c60c16d5bc66184aad460ec', '536e9d2410cebcad83b4f5cd234cd608003e74e5883794bce261da7c067455fb'],
    ['c4a7215355365364c36a3db9d6fb318957d2c8e4dae71416676a4112d0198536', 'd3374c91097289819d8ed1037ff9388b30406d03d1493756b4dcd466288a6a9a'],
    ['dbafddf4729e97b676917e64ba71bb983564596773af22283b131ec22768563f', '4a25ddc879ca2f5cffb5672d27549a804589468df823653cfa4e929a22ad3c87'],
  ];
  return pairs.some(([original, lf]) => (current === original && recorded === lf) || (current === lf && recorded === original));
}

function validatePlan(migrations: readonly SqlMigration[]): void {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== index + 1 || !/^[a-z][a-z0-9_-]*$/i.test(migration.name) || !migration.sql.trim()) {
      throw new MigrationError("INVALID_PLAN", `Migration at index ${index} must have sequential version, stable name and non-empty SQL.`);
    }
    // Prompt/catalog strings may contain words such as "commit". Only SQL
    // tokens outside quoted literals and comments may control the transaction.
    const executableSql = migration.sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:[^\]])*\]|--[^\r\n]*|\/\*[\s\S]*?\*\//g, " ");
    // A CREATE TRIGGER body uses BEGIN as SQLite syntax, not a transaction.
    // Remove only that header's first BEGIN; controls inside its body or after
    // the trigger remain subject to the same rejection and atomic engine.
    const transactionSql = executableSql.replace(/(?:^|;)\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b[^;]*?\bBEGIN\b/gi, header => header.replace(/\bBEGIN\b$/i, " "));
    if (/\b(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(transactionSql)) {
      throw new MigrationError("INVALID_PLAN", `Migration ${migration.version} contains transaction control; the engine owns the transaction.`);
    }
  }
}

/** Fingerprint business schema SQL, excluding SQLite internals and migration metadata. */
export function schemaFingerprint(db: DatabaseSync): string {
  const rows = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*' AND name != 'schema_migrations'
    ORDER BY type, name`).all();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/**
 * Adopt an unversioned legacy database only when its exact schema matches the
 * first migration applied to an empty SQLite database. Caller must back up
 * the database before invoking this mutating operation.
 */
export function adoptLegacyDatabaseAtVersion(db: DatabaseSync, migrations: readonly SqlMigration[], version: 1 | 2): { version: number; schemaFingerprint: string } {
  validatePlan(migrations);
  if (version > migrations.length || (version === 2 && (migrations[0]?.name !== "legacy_baseline" || migrations[1]?.name !== "skill_catalog"))) {
    throw new MigrationError("INVALID_PLAN", "Only the verified baseline and skill catalogue schemas can be explicitly adopted.");
  }
  const markerExists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get());
  const userVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (markerExists || userVersion !== 0) {
    throw new MigrationError("VERSION_DRIFT", "Legacy adoption requires no migration marker and PRAGMA user_version=0.");
  }
  const businessTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all();
  if (!businessTables.length) throw new MigrationError("UNVERSIONED_DATABASE", "Empty databases must run the numbered migrations normally.");

  const reference = new DatabaseSync(":memory:");
  let expected: string;
  try {
    for (const migration of migrations.slice(0, version)) reference.exec(migration.sql);
    const referenceTables = reference.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all();
    if (!referenceTables.length) throw new MigrationError("INVALID_PLAN", "The baseline migration must create business tables.");
    expected = schemaFingerprint(reference);
  } catch (cause) {
    if (cause instanceof MigrationError) throw cause;
    throw new MigrationError("INVALID_PLAN", "The baseline migration cannot create a reference schema.", { cause });
  } finally {
    reference.close();
  }
  if (schemaFingerprint(db) !== expected) {
    throw new MigrationError("SCHEMA_MISMATCH", "Legacy schema differs from the numbered baseline; adoption requires a reviewed migration.");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (schemaFingerprint(db) !== expected) throw new MigrationError("SCHEMA_MISMATCH", "Legacy schema changed while waiting for adoption lock.");
    db.exec(MARKER_TABLE);
    const insert = db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)");
    for (const migration of migrations.slice(0, version)) insert.run(migration.version, migration.name, migrationChecksum(migration), new Date().toISOString());
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    if (cause instanceof MigrationError) throw cause;
    throw new MigrationError("APPLY_FAILED", "Legacy adoption was rolled back.", { cause });
  }
  return { version, schemaFingerprint: expected };
}

export function adoptLegacyDatabase(db: DatabaseSync, baseline: SqlMigration): { version: 1; schemaFingerprint: string } {
  return adoptLegacyDatabaseAtVersion(db, [baseline], 1) as { version: 1; schemaFingerprint: string };
}

/**
 * Apply pending migrations in one SQLite transaction. Existing unversioned
 * databases must first be adopted by a separately verified legacy migration.
 */
export function applySqlMigrations(db: DatabaseSync, migrations: readonly SqlMigration[]): { fromVersion: number; toVersion: number; appliedVersions: number[] } {
  validatePlan(migrations);
  const markerExists = Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get());
  const userVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (!markerExists) {
    const businessTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    if (businessTables.length || userVersion !== 0) {
      throw new MigrationError("UNVERSIONED_DATABASE", "Existing unversioned SQLite data requires verified legacy adoption before numbered migrations.");
    }
  }

  const applied = markerExists
    ? db.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as unknown as AppliedRow[]
    : [];
  if (markerExists && applied.length === 0) {
    const unrecordedTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'").all();
    if (unrecordedTables.length) {
      throw new MigrationError("UNVERSIONED_DATABASE", "Business tables exist without any recorded migration; refuse implicit adoption.");
    }
  }
  const fromVersion = applied.at(-1)?.version ?? 0;
  if (userVersion !== fromVersion) {
    throw new MigrationError("VERSION_DRIFT", `PRAGMA user_version=${userVersion} differs from schema_migrations=${fromVersion}.`);
  }
  for (const [index, row] of applied.entries()) {
    const expected = migrations[index];
    if (row.version !== index + 1 || !expected) {
      throw new MigrationError("VERSION_DRIFT", `Applied migration ${row.version} is missing from the append-only plan.`);
    }
    if (row.name !== expected.name || !matchesRecordedMigrationChecksum(migrationChecksum(expected), row.checksum)) {
      throw new MigrationError("CHECKSUM_DRIFT", `Applied migration ${row.version} no longer matches the recorded SQL.`);
    }
  }

  const pending = migrations.slice(fromVersion);
  if (!pending.length) return { fromVersion, toVersion: fromVersion, appliedVersions: [] };

  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT runtime_migrations" : "BEGIN IMMEDIATE");
  try {
    if (!markerExists) db.exec(MARKER_TABLE);
    const insert = db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)");
    for (const migration of pending) {
      db.exec(migration.sql);
      insert.run(migration.version, migration.name, migrationChecksum(migration), new Date().toISOString());
    }
    db.exec(`PRAGMA user_version = ${migrations.length}`);
    db.exec(nested ? "RELEASE SAVEPOINT runtime_migrations" : "COMMIT");
  } catch (cause) {
    if (nested) { db.exec("ROLLBACK TO SAVEPOINT runtime_migrations"); db.exec("RELEASE SAVEPOINT runtime_migrations"); }
    else db.exec("ROLLBACK");
    throw new MigrationError("APPLY_FAILED", `SQLite migration failed; versions ${fromVersion + 1}-${migrations.length} were rolled back.`, { cause });
  }
  return { fromVersion, toVersion: migrations.length, appliedVersions: pending.map(({ version }) => version) };
}
