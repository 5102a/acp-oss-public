import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const MIN_AGE_MS = 60 * 60 * 1000;
const SHARD = /^[0-9a-f]{2}$/;
const HASH = /^[0-9a-f]{64}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TEMP = new RegExp(`^(?:upload-${UUID}|[0-9a-f]{64}-${UUID})\\.part$`);

export interface OrphanObjectCandidate {
  storage_object_id: string;
  size_bytes: number;
  modified_at_ms: number;
  sha256: string;
}

export interface StaleTempCandidate {
  name: string;
  size_bytes: number;
  modified_at_ms: number;
}

export interface OrphanObjectPlan {
  root: string;
  scanned_files: number;
  referenced_files: number;
  recent_files: number;
  invalid_files: string[];
  candidates: OrphanObjectCandidate[];
  temporary_candidates: StaleTempCandidate[];
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Offline, lease-protected sweep for content-addressed v2 files only. */
export class MaterialObjectGc {
  readonly root: string;
  constructor(private readonly db: DatabaseSync, root: string) {
    const absolute = resolve(root);
    const stat = lstatSync(absolute);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Material object root must be a real directory");
    this.root = realpathSync(absolute);
  }

  private pathFor(key: string): string {
    const [shard, hash, extra] = key.split("/");
    if (extra !== undefined || !shard || !hash || !SHARD.test(shard) || !HASH.test(hash) || hash.slice(0, 2) !== shard) {
      throw new Error("Invalid content-addressed object key");
    }
    const path = resolve(this.root, shard, hash);
    if (!path.startsWith(this.root + sep) || basename(path) !== hash) throw new Error("Unsafe material object path");
    const parent = lstatSync(resolve(this.root, shard));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("Unsafe material shard directory");
    return path;
  }

  private referenced(key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM materials_v2 WHERE storage_object_id=? LIMIT 1").get(key));
  }

  async plan(options: { nowMs?: number; minAgeMs?: number } = {}): Promise<OrphanObjectPlan> {
    const now = options.nowMs ?? Date.now();
    const minAge = options.minAgeMs ?? MIN_AGE_MS;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(minAge) || minAge < MIN_AGE_MS) throw new Error("Orphan scan requires at least one hour of grace");
    const report: OrphanObjectPlan = { root: this.root, scanned_files: 0, referenced_files: 0, recent_files: 0, invalid_files: [], candidates: [], temporary_candidates: [] };
    for (const shardEntry of readdirSync(this.root, { withFileTypes: true })) {
      if (!shardEntry.isDirectory() || !SHARD.test(shardEntry.name)) continue;
      const shardPath = join(this.root, shardEntry.name);
      if (lstatSync(shardPath).isSymbolicLink()) continue;
      for (const entry of readdirSync(shardPath, { withFileTypes: true })) {
        if (!entry.isFile() || !HASH.test(entry.name) || entry.name.slice(0, 2) !== shardEntry.name) continue;
        const key = `${shardEntry.name}/${entry.name}`;
        const path = this.pathFor(key);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        report.scanned_files++;
        if (this.referenced(key)) { report.referenced_files++; continue; }
        if (now - stat.mtimeMs < minAge) { report.recent_files++; continue; }
        if (await sha256File(path) !== entry.name) { report.invalid_files.push(key); continue; }
        report.candidates.push({ storage_object_id: key, size_bytes: stat.size, modified_at_ms: stat.mtimeMs, sha256: entry.name });
      }
    }
    const tmpPath = join(this.root, "tmp");
    let tmpStat;
    try { tmpStat = lstatSync(tmpPath); } catch { tmpStat = null; }
    if (tmpStat?.isDirectory() && !tmpStat.isSymbolicLink()) {
      for (const entry of readdirSync(tmpPath, { withFileTypes: true })) {
        if (!entry.isFile() || !TEMP.test(entry.name)) continue;
        const path = resolve(tmpPath, entry.name);
        if (!path.startsWith(tmpPath + sep)) continue;
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (now - stat.mtimeMs < minAge) { report.recent_files++; continue; }
        report.temporary_candidates.push({ name: entry.name, size_bytes: stat.size, modified_at_ms: stat.mtimeMs });
      }
    }
    return report;
  }

  /** Requires the caller to own the active versioned Runtime lease. */
  async execute(plan: OrphanObjectPlan, leaseOwner: string, options: { nowMs?: number; minAgeMs?: number } = {}): Promise<{ deleted: string[]; skipped: string[] }> {
    const currentNow = () => options.nowMs ?? Date.now();
    const now = currentNow();
    const minAge = options.minAgeMs ?? MIN_AGE_MS;
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(minAge) || minAge < MIN_AGE_MS) throw new Error("Orphan deletion requires at least one hour of grace");
    if (plan.root !== this.root) throw new Error("Orphan plan targets a different material root");
    const requireLease = () => {
      const lease = this.db.prepare("SELECT owner_id,expires_at_ms FROM runtime_host_leases WHERE resource='primary'")
        .get() as { owner_id: string; expires_at_ms: number } | undefined;
      if (!lease || lease.owner_id !== leaseOwner || lease.expires_at_ms <= currentNow()) throw new Error("Active Runtime lease is required for orphan deletion");
    };
    requireLease();
    const deleted: string[] = [];
    const skipped: string[] = [];
    for (const candidate of plan.candidates) {
      const path = this.pathFor(candidate.storage_object_id);
      let stat;
      try { stat = lstatSync(path); } catch { skipped.push(candidate.storage_object_id); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== candidate.size_bytes || stat.mtimeMs !== candidate.modified_at_ms ||
          currentNow() - stat.mtimeMs < minAge || this.referenced(candidate.storage_object_id) ||
          await sha256File(path) !== candidate.sha256) {
        skipped.push(candidate.storage_object_id);
        continue;
      }
      requireLease();
      if (this.referenced(candidate.storage_object_id)) { skipped.push(candidate.storage_object_id); continue; }
      unlinkSync(path);
      deleted.push(candidate.storage_object_id);
    }
    const tmpPath = join(this.root, "tmp");
    if (plan.temporary_candidates.length) {
      const tmpStat = lstatSync(tmpPath);
      if (!tmpStat.isDirectory() || tmpStat.isSymbolicLink()) throw new Error("Unsafe staged upload directory");
    }
    for (const candidate of plan.temporary_candidates) {
      if (!TEMP.test(candidate.name)) throw new Error("Invalid staged upload name");
      const path = resolve(tmpPath, candidate.name);
      if (!path.startsWith(tmpPath + sep)) throw new Error("Unsafe staged upload path");
      let stat;
      try { stat = lstatSync(path); } catch { skipped.push(`tmp/${candidate.name}`); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== candidate.size_bytes ||
          stat.mtimeMs !== candidate.modified_at_ms || currentNow() - stat.mtimeMs < minAge) {
        skipped.push(`tmp/${candidate.name}`);
        continue;
      }
      requireLease();
      unlinkSync(path);
      deleted.push(`tmp/${candidate.name}`);
    }
    return { deleted, skipped };
  }
}
