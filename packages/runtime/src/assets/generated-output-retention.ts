import {imageVersionCtes} from './asset-image-versions.ts';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { RuntimeService } from '../store.ts';
import type { Store } from '../db.ts';
import { isRuntimeDraining } from '../runtime-maintenance.ts';
import { MATERIAL_TOKEN } from '../projects/purge-references.ts';
import { readReleaseFacts } from '../projects/purge-protection.ts';

export function generatedOutputExpired(store: Store, id: string): boolean {
  return store.hasTable('generated_output_retention') && Boolean(store.db.prepare('SELECT 1 FROM generated_output_retention WHERE material_id=? AND expired_at IS NOT NULL').get(id));
}

// Receipts and execution history keep their descriptors; only unsaved media bytes expire.
const USE_TABLES = ['material_asset_selections', 'material_pack_members', 'material_bindings', 'subjects', 'subject_versions',
  'singer_image_confirmations', 'singer_cards', 'songs', 'song_human_acceptances', 'song_release_authorizations',
  'song_release_choices', 'video_sample_approvals', 'video_final_stage_gates', 'canvas_documents', 'workflow_documents'] as const;

/** New outputs only; runs under the same host lease and maintenance fence as the Runtime. */
export class GeneratedOutputRetention {
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<{ expired: number; bytes_deleted: number }> | null = null;
  private readonly store: Store;
  constructor(private readonly runtime: RuntimeService, private readonly options: { now?: () => number; beforeRun?: () => void; log?: (message: string) => void } = {}) { this.store = runtime.getStore(); }
  private async references(): Promise<Set<string> | null> {
    const db = this.store.db;
    const revision = () => JSON.stringify([db.prepare('SELECT total_changes() n').get()!.n, db.prepare('PRAGMA data_version').get()!.data_version]);
    const before = revision(), ids = new Set<string>(), versions = new Set<string>();
    const queries = USE_TABLES.filter(table => this.store.hasTable(table)).map(table => ['canvas_documents','workflow_documents'].includes(table)
      ? `SELECT d.* FROM ${table} d LEFT JOIN generated_output_project_policies p ON p.project_id=d.project_id WHERE p.project_id IS NULL` : `SELECT * FROM ${table}`);
    queries.push('SELECT r.* FROM graph_revisions r JOIN project_graphs g ON g.project_id=r.project_id AND g.current_revision=r.revision LEFT JOIN generated_output_project_policies p ON p.project_id=r.project_id WHERE p.project_id IS NULL');
    let rows = 0;
    for (const query of queries) {
      for (const row of db.prepare(query).iterate()) {
        for (const value of Object.values(row)) if (typeof value === 'string') {
          for (const match of value.matchAll(MATERIAL_TOKEN)) ids.add(match[0]);
          for (const match of value.matchAll(/songver_[A-Za-z0-9_-]+/g)) versions.add(match[0]);
        }
        if (++rows % 100 === 0) await new Promise<void>(done => setImmediate(done));
      }
      await new Promise<void>(done => setImmediate(done));
    }
    if (this.store.hasTable('song_version_materials')) for (const row of db.prepare('SELECT version_id,material_id FROM song_version_materials').iterate()) if (versions.has(String(row.version_id))) ids.add(String(row.material_id));
    if(this.store.hasTable('asset_generation_profiles'))for(const row of db.prepare(`WITH RECURSIVE ${imageVersionCtes(this.store)} SELECT DISTINCT material_id FROM owned_images`).iterate())ids.add(String(row.material_id));
    // A save/binding made while this yielding scan ran invalidates the pass; retry next time.
    return before === revision() ? ids : null;
  }
  private active(id: string): boolean {
    const db = this.store.db;
    const material = this.store.getMaterialV2(id);
    if (material?.project_id) {
      if (db.prepare("SELECT 1 FROM graph_jobs WHERE project_id=? AND status IN ('queued','running','reconciling') LIMIT 1").get(material.project_id)) return true;
      if (db.prepare("SELECT 1 FROM graph_node_runs WHERE project_id=? AND status IN ('running','unknown','reconciling') LIMIT 1").get(material.project_id)) return true;
      if (db.prepare("SELECT 1 FROM workitems WHERE project_id=? AND status IN ('queued','running','unknown','reconciling') LIMIT 1").get(material.project_id)) return true;
    }
    return false;
  }
  private assertOwner(): boolean { this.options.beforeRun?.(); return !isRuntimeDraining(this.store); }
  private hasLiveAlias(key: string): boolean {
    return Boolean(this.store.db.prepare(`SELECT 1 FROM materials_v2 m LEFT JOIN generated_output_retention r ON r.material_id=m.material_id
      WHERE m.storage_object_id=? AND r.expired_at IS NULL LIMIT 1`).get(key));
  }
  start(): void {
    if (this.timer) return;
    this.first = setTimeout(() => { void this.runOnce().catch(error => this.options.log?.(String(error))); }, 60_000);
    this.timer = setInterval(() => { void this.runOnce().catch(error => this.options.log?.(String(error))); }, 3_600_000);
    this.first.unref(); this.timer.unref();
  }
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); if (this.first) clearTimeout(this.first); this.timer = null; this.first = null; await this.running; }
  runOnce(): Promise<{ expired: number; bytes_deleted: number }> {
    if (this.running) return this.running;
    this.running = this.sweep().finally(() => { this.running = null; });
    return this.running;
  }
  private async sweep() {
    let expired = 0, bytesDeleted = 0, cursor = '';
    const db = this.store.db, now = new Date((this.options.now ?? Date.now)()).toISOString();
    if (!this.store.hasTable('generated_output_retention')) return { expired, bytes_deleted: bytesDeleted };
    const releases = readReleaseFacts(this.store, process.env.ACP_RELEASES_DIR);
    if (releases.unreadable) throw new Error(releases.unreadable);
    while (this.assertOwner()) {
      const rows = db.prepare(`SELECT material_id FROM generated_output_retention WHERE material_id>? AND preserved_at IS NULL AND expired_at IS NULL AND expires_at<=? ORDER BY material_id LIMIT 50`).all(cursor, now);
      if (!rows.length) break;
      const used = await this.references();
      if (!used) return { expired, bytes_deleted: bytesDeleted };
      for (const row of rows) {
        cursor = String(row.material_id);
        if (!this.assertOwner()) return { expired, bytes_deleted: bytesDeleted };
        const project = this.store.getMaterialV2(cursor)?.project_id;
        if (!used.has(cursor) && !(project && releases.projects.has(project)) && !this.active(cursor)) expired += Number(db.prepare('UPDATE generated_output_retention SET expired_at=? WHERE material_id=? AND preserved_at IS NULL AND expired_at IS NULL').run(now, cursor).changes);
      }
      await new Promise<void>(done => setImmediate(done));
    }
    cursor = '';
    const configuredRoot = resolve(this.runtime.getMaterialStorageRoot()), rootStat = lstatSync(configuredRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe generated output object root');
    const root = realpathSync(configuredRoot);
    while (this.assertOwner()) {
      const rows = db.prepare(`SELECT r.material_id,m.storage_object_id,m.sha256 FROM generated_output_retention r JOIN materials_v2 m ON m.material_id=r.material_id
        WHERE r.material_id>? AND r.expired_at IS NOT NULL AND r.files_removed_at IS NULL ORDER BY r.material_id LIMIT 50`).all(cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = String(row.material_id);
        if (!this.assertOwner()) return { expired, bytes_deleted: bytesDeleted };
        const key = String(row.storage_object_id);
        if (!/^[a-f0-9]{2}\/[a-f0-9]{64}$/.test(key) || key.slice(0, 2) !== key.slice(3, 5) || key.slice(3) !== row.sha256) throw new Error('Unsafe generated output object key');
        const path = resolve(root, key);
        if (!path.startsWith(root + sep)) throw new Error('Generated output is outside its object root');
        if (!this.hasLiveAlias(key)) {
          try {
            const parent = lstatSync(resolve(root, key.slice(0, 2))), stat = lstatSync(path);
            if (!parent.isDirectory() || parent.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe generated output object path');
            const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk);
            if (hash.digest('hex') !== row.sha256) throw new Error('Generated output bytes changed');
            if (!this.assertOwner()) return { expired, bytes_deleted: bytesDeleted };
            // Recheck after asynchronous hashing: a saved/imported alias may now own the same bytes.
            if (!this.hasLiveAlias(key)) {
              const fresh = lstatSync(path), directory = lstatSync(resolve(root, key.slice(0, 2)));
              if (directory.isSymbolicLink() || !directory.isDirectory() || fresh.isSymbolicLink() || !fresh.isFile() || fresh.ino !== stat.ino || fresh.dev !== stat.dev || fresh.size !== stat.size || fresh.mtimeMs !== stat.mtimeMs) throw new Error('Generated output changed during cleanup');
              unlinkSync(path); bytesDeleted += stat.size;
            }
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        db.prepare('UPDATE generated_output_retention SET files_removed_at=? WHERE material_id=? AND expired_at IS NOT NULL').run(now, cursor);
      }
      await new Promise<void>(done => setImmediate(done));
    }
    this.trashSpentDebugProjects(now);
    return { expired, bytes_deleted: bytesDeleted };
  }
  /**
   * A debug project (hidden from every list) goes to the recycle bin once it is 7 days old and none of its unsaved outputs is still live;
   * the project retention then deletes it for good like any other binned project. A project with running work is left for the next pass.
   */
  private trashSpentDebugProjects(now: string): number {
    if (!this.store.hasTable('generated_output_project_policies') || !this.assertOwner()) return 0;
    const cutoff = new Date(Date.parse(now) - 7 * 86_400_000).toISOString();
    const rows = this.store.db.prepare(`SELECT p.project_id FROM projects p JOIN generated_output_project_policies d ON d.project_id=p.project_id
      WHERE p.status='active' AND p.created_at<=? AND NOT EXISTS (SELECT 1 FROM materials_v2 m JOIN generated_output_retention r ON r.material_id=m.material_id
        WHERE m.project_id=p.project_id AND r.expired_at IS NULL AND r.preserved_at IS NULL) ORDER BY p.created_at LIMIT 200`).all(cutoff);
    let trashed = 0;
    for (const row of rows) {
      if (!this.assertOwner()) break;
      try { this.runtime.trashProject(String(row.project_id)); trashed++; }
      catch (error) { if (!(error instanceof Error && 'code' in error && (error as { code?: string }).code === 'TASK_NOT_RUNNABLE')) throw error; }
    }
    if (trashed) this.options.log?.(`debug projects moved to the recycle bin: ${trashed}`);
    return trashed;
  }
}
