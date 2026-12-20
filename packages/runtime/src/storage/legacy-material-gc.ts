import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const output = new RegExp(`^mat_${uuid}\\.(?:png|jpg|jpeg|webp|mp4|mp3|wav|flac)$`, "i");
const staged = new RegExp(`^tmp/mat_${uuid}\\.part$`, "i");
const grace = 60 * 60 * 1000;
export type LegacyOrphanCandidate = { relative_path: string; size_bytes: number; modified_at_ms: number; sha256: string };
export type LegacyOrphanPlan = { root: string; referenced: number; recent: number; ignored: number; candidates: LegacyOrphanCandidate[] };
const digest = async (path: string) => { const hash = createHash("sha256"); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest("hex"); };

/** Offline sweep of recognizable legacy outputs, never arbitrary user files. */
export class LegacyMaterialGc {
  readonly root: string;
  constructor(private readonly db: DatabaseSync, root: string) {
    const stat = lstatSync(resolve(root));
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Legacy material root must be a real directory");
    this.root = realpathSync(resolve(root));
  }
  private path(key: string): string {
    if (!output.test(key) && !staged.test(key)) throw new Error("Invalid legacy orphan path");
    const path = resolve(this.root, ...key.split("/"));
    if (!path.startsWith(this.root + sep)) throw new Error("Unsafe legacy orphan path");
    const parent = lstatSync(dirname(path));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("Unsafe legacy material parent");
    return path;
  }
  private referenced(path: string): boolean {
    // Legacy records use absolute paths; normalize separators and case on Windows.
    const normalize = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
    const target = normalize(path);
    return (this.db.prepare("SELECT path FROM materials").all() as Array<{ path: string }>).some((entry) => normalize(entry.path) === target);
  }
  async plan(now = Date.now()): Promise<LegacyOrphanPlan> {
    const report: LegacyOrphanPlan = { root: this.root, referenced: 0, recent: 0, ignored: 0, candidates: [] };
    const files = readdirSync(this.root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
    try {
      const tmp = lstatSync(join(this.root, "tmp"));
      if (tmp.isDirectory() && !tmp.isSymbolicLink()) files.push(...readdirSync(join(this.root, "tmp"), { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `tmp/${entry.name}`));
    } catch { /* Legacy roots may have no staging directory. */ }
    for (const key of files.sort()) {
      if (!output.test(key) && !staged.test(key)) { report.ignored++; continue; }
      const path = this.path(key), stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) { report.ignored++; continue; }
      if (this.referenced(path)) { report.referenced++; continue; }
      if (now - stat.mtimeMs < grace) { report.recent++; continue; }
      report.candidates.push({ relative_path: key, size_bytes: stat.size, modified_at_ms: stat.mtimeMs, sha256: await digest(path) });
    }
    return report;
  }
  async execute(plan: LegacyOrphanPlan, owner: string, now = Date.now()): Promise<{ deleted: string[]; skipped: string[] }> {
    if (plan.root !== this.root) throw new Error("Legacy orphan plan targets another root");
    const requireOwner = () => {
      const lease = this.db.prepare("SELECT owner_id,expires_at_ms FROM runtime_host_leases WHERE resource='primary'").get() as { owner_id: string; expires_at_ms: number } | undefined;
      if (!lease || lease.owner_id !== owner || lease.expires_at_ms <= Math.max(now, Date.now())) throw new Error("Active offline Runtime lease required");
      for (const [table, states] of [["tasks", "'running'"], ["workitems", "'running','inspecting','unknown','reconciling'"], ["graph_node_runs", "'running'"], ["graph_jobs", "'running','reconciling'"]] as const) {
        if (this.db.prepare(`SELECT 1 FROM ${table} WHERE status IN (${states}) LIMIT 1`).get()) throw new Error("Legacy cleanup requires settled tasks");
      }
      if (this.db.prepare("SELECT 1 FROM graph_provider_tasks WHERE state IN ('submitting','submitted','unknown') LIMIT 1").get()) throw new Error("Legacy cleanup requires settled provider receipts");
    };
    // Validate every target before touching any file.
    const paths = plan.candidates.map((candidate) => this.path(candidate.relative_path));
    requireOwner();
    const deleted: string[] = [], skipped: string[] = [];
    for (const [index, candidate] of plan.candidates.entries()) {
      const path = paths[index]!;
      let stat; try { stat = lstatSync(path); } catch { skipped.push(candidate.relative_path); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== candidate.size_bytes || stat.mtimeMs !== candidate.modified_at_ms || now - stat.mtimeMs < grace || this.referenced(path) || await digest(path) !== candidate.sha256) {
        skipped.push(candidate.relative_path); continue;
      }
      requireOwner();
      if (this.referenced(path)) { skipped.push(candidate.relative_path); continue; }
      unlinkSync(path); deleted.push(candidate.relative_path);
    }
    return { deleted, skipped };
  }
}
