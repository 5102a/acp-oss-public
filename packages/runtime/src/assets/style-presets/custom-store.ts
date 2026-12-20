import { randomUUID } from 'node:crypto';
import { StylePresetDefinition, StylePresetProvenance, type StylePresetSource, type StyleStackItem } from '@acp/contract';
import type { Store } from '../../db.ts';
import { definitionSha256 } from './compose.ts';
import type { CatalogRow } from './catalog.ts';

/**
 * SQL side of the custom 风格预设 (migration 0081): the presets with their append-only versions, the on/off state of every preset, and the 常用组合. Pure persistence:
 * no rule lives here. Reads rebuild catalog rows (`CatalogRow`) so a custom preset travels the same road as a built-in one through resolve, freeze and the snapshot.
 */
type PresetRow = { preset_id: string; request_key: string | null; dimension: string; name: string; current_revision: number; source: string; copy_of: string | null; status: string; created_at: string; updated_at: string };
type RevisionRow = { preset_id: string; revision: number; definition_json: string; definition_sha256: string; provenance_json: string | null; created_at: string };
export type StackRow = { stack_id: string; name: string; category: string; items: StyleStackItem[]; created_at: string; updated_at: string };

const TABLES = ['style_presets', 'style_preset_revisions', 'style_preset_states', 'style_stacks'];

export class CustomStyleStore {
  constructor(private readonly store: Store) {}
  /** False on a database that has not run migration 0081 (the Runtime then serves the built-in catalog only). */
  available(): boolean { return TABLES.every(name => Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))); }
  transaction<T>(work: () => T): T { return this.store.transaction(work); }

  states(): Map<string, { disabled: boolean; pinned: boolean }> {
    const rows = this.store.db.prepare('SELECT preset_id,disabled,pinned FROM style_preset_states').all() as Array<{ preset_id: string; disabled: number; pinned: number }>;
    return new Map(rows.map(row => [row.preset_id, { disabled: row.disabled === 1, pinned: row.pinned === 1 }]));
  }
  setDisabled(presetId: string, disabled: boolean, now: string): void {
    this.store.db.prepare(`INSERT INTO style_preset_states (preset_id,disabled,pinned,updated_at) VALUES (?,?,0,?)
      ON CONFLICT(preset_id) DO UPDATE SET disabled=excluded.disabled, updated_at=excluded.updated_at`).run(presetId, disabled ? 1 : 0, now);
  }

  private revision(presetId: string, revision: number): RevisionRow | undefined {
    return this.store.db.prepare('SELECT * FROM style_preset_revisions WHERE preset_id=? AND revision=?').get(presetId, revision) as RevisionRow | undefined;
  }
  private rowOf(preset: PresetRow, revision: RevisionRow, disabled: boolean): CatalogRow {
    const archived = preset.status === 'archived';
    return { preset_id: preset.preset_id, revision: revision.revision, origin: 'custom', definition: StylePresetDefinition.parse(JSON.parse(revision.definition_json)), definition_sha256: revision.definition_sha256,
      verified_at: null, status: archived || disabled ? 'disabled' : 'active', source: preset.source as StylePresetSource, archived, ...(preset.copy_of ? { copy_of: preset.copy_of } : {}), updated_at: preset.updated_at };
  }
  /** Every custom preset at its current version (archived ones included, marked), keyed by id. A row that no longer parses is skipped, never fatal. */
  customRows(states = this.states()): Map<string, CatalogRow> {
    const out = new Map<string, CatalogRow>();
    const presets = this.store.db.prepare('SELECT * FROM style_presets ORDER BY created_at, preset_id').all() as unknown as PresetRow[];
    for (const preset of presets) {
      const revision = this.revision(preset.preset_id, preset.current_revision);
      if (!revision) continue;
      try { out.set(preset.preset_id, this.rowOf(preset, revision, states.get(preset.preset_id)?.disabled === true)); } catch { /* an unreadable definition stays out of the catalog */ }
    }
    return out;
  }
  customRow(presetId: string, revisionNumber?: number): CatalogRow | undefined {
    const preset = this.store.db.prepare('SELECT * FROM style_presets WHERE preset_id=?').get(presetId) as PresetRow | undefined;
    if (!preset) return undefined;
    const revision = this.revision(presetId, revisionNumber ?? preset.current_revision);
    if (!revision) return undefined;
    return this.rowOf(preset, revision, this.states().get(presetId)?.disabled === true);
  }
  preset(presetId: string): PresetRow | undefined { return this.store.db.prepare('SELECT * FROM style_presets WHERE preset_id=?').get(presetId) as PresetRow | undefined; }
  byRequestKey(key: string): PresetRow | undefined { return this.store.db.prepare('SELECT * FROM style_presets WHERE request_key=?').get(key) as PresetRow | undefined; }
  activeNames(): Map<string, string> {
    const rows = this.store.db.prepare("SELECT preset_id,name FROM style_presets WHERE status='active'").all() as Array<{ preset_id: string; name: string }>;
    return new Map(rows.map(row => [row.name, row.preset_id]));
  }
  revisions(presetId: string): Array<{ revision: number; definition_sha256: string; created_at: string; definition: StylePresetDefinition; provenance: StylePresetProvenance | null }> {
    const rows = this.store.db.prepare('SELECT * FROM style_preset_revisions WHERE preset_id=? ORDER BY revision').all(presetId) as unknown as RevisionRow[];
    return rows.map(row => ({ revision: row.revision, definition_sha256: row.definition_sha256, created_at: row.created_at,
      definition: StylePresetDefinition.parse(JSON.parse(row.definition_json)), provenance: row.provenance_json ? StylePresetProvenance.parse(JSON.parse(row.provenance_json)) : null }));
  }

  insert(input: { definition: StylePresetDefinition; source: StylePresetSource; copy_of?: string | undefined; request_key?: string | undefined; provenance?: StylePresetProvenance | undefined; now: string }): string {
    const id = `sp_${randomUUID()}`;
    this.store.db.prepare(`INSERT INTO style_presets (preset_id,request_key,dimension,name,current_revision,source,copy_of,status,created_at,updated_at) VALUES (?,?,?,?,1,?,?,'active',?,?)`)
      .run(id, input.request_key ?? null, input.definition.dimension, input.definition.name, input.source, input.copy_of ?? null, input.now, input.now);
    this.store.db.prepare('INSERT INTO style_preset_revisions (preset_id,revision,definition_json,definition_sha256,provenance_json,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, 1, JSON.stringify(input.definition), definitionSha256(input.definition), input.provenance ? JSON.stringify(input.provenance) : null, input.now);
    return id;
  }
  appendRevision(presetId: string, revision: number, definition: StylePresetDefinition, now: string): void {
    this.store.db.prepare('INSERT INTO style_preset_revisions (preset_id,revision,definition_json,definition_sha256,provenance_json,created_at) VALUES (?,?,?,?,NULL,?)')
      .run(presetId, revision, JSON.stringify(definition), definitionSha256(definition), now);
    this.store.db.prepare('UPDATE style_presets SET current_revision=?, dimension=?, name=?, updated_at=? WHERE preset_id=?').run(revision, definition.dimension, definition.name, now, presetId);
  }
  setStatus(presetId: string, status: 'active' | 'archived', now: string): void { this.store.db.prepare('UPDATE style_presets SET status=?, updated_at=? WHERE preset_id=?').run(status, now, presetId); }

  // ---- stacks
  private stackOf(row: Record<string, unknown>): StackRow {
    return { stack_id: String(row.stack_id), name: String(row.name), category: String(row.category), items: JSON.parse(String(row.items_json)) as StyleStackItem[], created_at: String(row.created_at), updated_at: String(row.updated_at) };
  }
  stacks(category?: string): StackRow[] {
    const rows = category
      ? this.store.db.prepare('SELECT * FROM style_stacks WHERE deleted_at IS NULL AND category=? ORDER BY created_at, stack_id').all(category)
      : this.store.db.prepare('SELECT * FROM style_stacks WHERE deleted_at IS NULL ORDER BY created_at, stack_id').all();
    return rows.map(row => this.stackOf(row));
  }
  stack(stackId: string): StackRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM style_stacks WHERE stack_id=? AND deleted_at IS NULL').get(stackId);
    return row ? this.stackOf(row) : undefined;
  }
  /** True when the id belongs to a stack that was deleted: a soft delete keeps the row, so that id can never be inserted again. */
  stackDeleted(stackId: string): boolean { return Boolean(this.store.db.prepare('SELECT 1 FROM style_stacks WHERE stack_id=? AND deleted_at IS NOT NULL').get(stackId)); }
  stackByName(category: string, name: string): StackRow | undefined {
    const row = this.store.db.prepare('SELECT * FROM style_stacks WHERE category=? AND name=? AND deleted_at IS NULL').get(category, name);
    return row ? this.stackOf(row) : undefined;
  }
  insertStack(input: { name: string; category: string; items: StyleStackItem[]; now: string; stack_id?: string }): string {
    const id = input.stack_id ?? `stack_${randomUUID()}`;
    this.store.db.prepare('INSERT INTO style_stacks (stack_id,name,category,items_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, input.name, input.category, JSON.stringify(input.items), input.now, input.now);
    return id;
  }
  updateStack(stackId: string, input: { name: string; category: string; items: StyleStackItem[]; now: string }): void {
    this.store.db.prepare('UPDATE style_stacks SET name=?, category=?, items_json=?, updated_at=? WHERE stack_id=?').run(input.name, input.category, JSON.stringify(input.items), input.now, stackId);
  }
  deleteStack(stackId: string, now: string): boolean {
    return Number(this.store.db.prepare('UPDATE style_stacks SET deleted_at=?, updated_at=? WHERE stack_id=? AND deleted_at IS NULL').run(now, now, stackId).changes) > 0;
  }
}
