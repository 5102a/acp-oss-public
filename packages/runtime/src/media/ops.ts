import { createHash } from "node:crypto";
import { promises as fs, createReadStream } from "node:fs";
import { join } from "node:path";

/**
 * D05 Material GC + D06 backup / restore.
 *
 * GC is dry-run by default: it only reports deletable candidates (materials with
 * no active reference and older than retention). Actual deletion requires
 * apply=true and re-checks references. Backup exports a manifest (every material
 * path + sha256 + the run record); restore re-verifies every hash.
 */

export interface GcCandidate {
  material_id: string;
  path: string;
  sha256: string;
  ageDays: number;
}

export async function planMaterialGc(opts: {
  all: { id: string; path: string; sha256: string; mtimeMs: number }[];
  referencedIds: Set<string>;
  retentionDays: number;
  nowMs: number;
}): Promise<GcCandidate[]> {
  const out: GcCandidate[] = [];
  for (const m of opts.all) {
    if (opts.referencedIds.has(m.id)) continue;
    const ageDays = (opts.nowMs - m.mtimeMs) / 86_400_000;
    if (ageDays >= opts.retentionDays) out.push({ material_id: m.id, path: m.path, sha256: m.sha256, ageDays: Math.round(ageDays * 10) / 10 });
  }
  return out;
}

export async function applyGc(candidates: GcCandidate[], referencedIds: Set<string>): Promise<string[]> {
  const deleted: string[] = [];
  for (const c of candidates) {
    if (referencedIds.has(c.material_id)) continue; // re-check under apply
    await fs.rm(c.path, { force: true });
    deleted.push(c.material_id);
  }
  return deleted;
}

// ---------------------------------------------------------------------------

export interface BackupManifest {
  version: 1;
  created_at: string;
  materials: { id: string; sha256: string; rel: string }[];
  run_record: unknown;
}

export async function backup(opts: {
  outDir: string;
  materials: { id: string; path: string }[];
  runRecord: unknown;
}): Promise<BackupManifest> {
  await fs.mkdir(opts.outDir, { recursive: true });
  const manifest: BackupManifest = { version: 1, created_at: new Date().toISOString(), materials: [], run_record: opts.runRecord };
  for (const m of opts.materials) {
    const buf = await fs.readFile(m.path);
    const sha = createHash("sha256").update(buf).digest("hex");
    const rel = m.id.replace(/[^a-z0-9]/gi, "_") + "_" + sha.slice(0, 8);
    await fs.writeFile(join(opts.outDir, rel), buf);
    manifest.materials.push({ id: m.id, sha256: sha, rel });
  }
  await fs.writeFile(join(opts.outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

/** Restore: re-read manifest, re-hash every archived object, verify integrity. */
export async function verifyRestore(backupDir: string): Promise<{ ok: boolean; verified: number; failures: string[] }> {
  const manifest = JSON.parse(await fs.readFile(join(backupDir, "manifest.json"), "utf8")) as BackupManifest;
  const failures: string[] = [];
  let verified = 0;
  for (const m of manifest.materials) {
    const buf = await fs.readFile(join(backupDir, m.rel));
    const sha = createHash("sha256").update(buf).digest("hex");
    if (sha !== m.sha256) failures.push(`${m.id}: hash mismatch`);
    else verified += 1;
  }
  return { ok: failures.length === 0, verified, failures };
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}
