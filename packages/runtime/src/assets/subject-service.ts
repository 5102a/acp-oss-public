import { randomUUID } from "node:crypto";
import { generatedOutputExpired } from './generated-output-retention.ts';
import {
  PlatformError,
  Subject,
  CreateSubjectInput,
  UpdateSubjectInput,
  type SubjectKind,
} from "@acp/contract";
import { Store, type SubjectRow } from "../db.ts";

function toSubject(row: SubjectRow, decoration: { roles: string[]; deleted_at: string | null } = { roles: [], deleted_at: null }): Subject {
  let materialIds: string[] = [];
  try {
    materialIds = JSON.parse(row.material_ids_json || "[]");
  } catch {
    materialIds = [];
  }

  let traits: string[] = [];
  try {
    traits = JSON.parse(row.traits_json || "[]");
  } catch {
    traits = [];
  }

  return {
    subject_id: row.subject_id,
    name: row.name,
    kind: row.kind as SubjectKind,
    description: row.description ?? "",
    cover_material_id: row.cover_material_id ?? null,
    material_ids: materialIds,
    traits,
    voice_material_id: row.voice_material_id ?? null,
    version: row.version ?? 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    roles: decoration.roles,
    deleted_at: decoration.deleted_at,
  };
}
/** The stored version snapshot is the subject itself: roles and the soft-delete mark are about the subject now, not part of any frozen version. */
function snapshot(subject: Subject): string {
  const { roles: _roles, deleted_at: _deletedAt, ...rest } = subject;
  return JSON.stringify(rest);
}

export class SubjectService {
  constructor(private readonly store: Store) {}

  private hasTable(name: string): boolean { return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  /** Soft delete needs migration 0054; a store without it keeps the old hard delete. */
  private get softDeletes(): boolean { return this.hasTable("subject_soft_deletes"); }
  /** When the subject is currently soft-deleted (a delete row with no later restore), else null. */
  deletedAt(subjectId: string): string | null {
    if (!this.softDeletes) return null;
    const row = this.store.db.prepare("SELECT deleted_at,restored_at FROM subject_soft_deletes WHERE subject_id=?").get(subjectId) as { deleted_at: string; restored_at: string | null } | undefined;
    return row && row.restored_at === null ? row.deleted_at : null;
  }
  roles(subjectId: string): string[] {
    if (!this.hasTable("subject_roles")) return [];
    return (this.store.db.prepare("SELECT role FROM subject_roles WHERE subject_id=? ORDER BY role").all(subjectId) as Array<{ role: string }>).map(row => row.role);
  }
  private decorate(row: SubjectRow): Subject { return toSubject(row, { roles: this.roles(row.subject_id), deleted_at: this.deletedAt(row.subject_id) }); }
  /** The subject row whether or not it is soft-deleted (restore and the singer library need to see deleted ones). */
  getSubjectIncludingDeleted(subjectId: string): Subject {
    const row = this.store.getSubject(subjectId);
    if (!row) throw new PlatformError("SUBJECT_NOT_FOUND", `Subject '${subjectId}' not found`, "Check subject_id or create a new subject first.", 404);
    return this.decorate(row);
  }
  /** Takes a role off a subject (used to undo a half-made singer; roles are otherwise permanent). */
  removeRole(subjectId: string, role: string): void {
    if (!this.hasTable("subject_roles")) return;
    this.store.db.prepare("DELETE FROM subject_roles WHERE subject_id=? AND role=?").run(subjectId, role);
  }
  /** Gives the subject a role (idempotent). Roles are not part of a subject version. */
  addRole(subjectId: string, role: string): void {
    this.getSubjectIncludingDeleted(subjectId);
    if (!this.hasTable("subject_roles")) throw new PlatformError("ADAPTER_UNAVAILABLE", "主体角色持久层未迁移", "应用版本化迁移 0054 后使用歌手库。", 503);
    this.store.db.prepare("INSERT OR IGNORE INTO subject_roles (subject_id,role,created_at) VALUES (?,?,?)").run(subjectId, role, new Date().toISOString());
  }
  /** Soft delete: the subject is hidden from lists and from get, its rows and versions stay, and `restoreSubject` brings it back. */
  restoreSubject(subjectId: string): Subject {
    this.getSubjectIncludingDeleted(subjectId);
    if (!this.softDeletes) throw new PlatformError("ADAPTER_UNAVAILABLE", "主体软删除持久层未迁移", "应用版本化迁移 0054 后使用恢复。", 503);
    if (this.deletedAt(subjectId) === null) throw new PlatformError("VALIDATION_FAILED", `主体 ${subjectId} 没有被删除`, "只有已删除的主体可以恢复。", 409);
    this.store.db.prepare("UPDATE subject_soft_deletes SET restored_at=? WHERE subject_id=?").run(new Date().toISOString(), subjectId);
    return this.getSubject(subjectId);
  }
  listDeletedSubjects(kind?: string): Subject[] {
    if (!this.softDeletes) return [];
    return this.store.listSubjects(kind).map(row => this.decorate(row)).filter(subject => subject.deleted_at !== null);
  }

  private assertMaterials(cover: string | null, references: string[], voice: string | null): void {
    const entries: Array<[string, "image" | "image-or-video" | "audio"]> = [
      ...(cover ? [[cover, "image"]] as Array<[string, "image"]> : []),
      ...references.map((id): [string, "image-or-video"] => [id, "image-or-video"]),
      ...(voice ? [[voice, "audio"]] as Array<[string, "audio"]> : []),
    ];
    for (const [id, expected] of entries) {
      if (generatedOutputExpired(this.store, id)) throw new PlatformError('MATERIAL_NOT_FOUND', '生成产物已到期清理', '重新生成或选择已保存的资产。', 410);
      const material = this.store.getMaterialV2(id);
      const mime = material?.mime_type ?? this.store.getMaterial(id)?.kind ?? "";
      const valid = expected === "image-or-video" ? mime === "image" || mime === "video" || mime.startsWith("image/") || mime.startsWith("video/") : mime === expected || mime.startsWith(`${expected}/`);
      if (!valid) throw new PlatformError("VALIDATION_FAILED", `主体素材 ${id} 不符合 ${expected} 类型`, "从真实资产库选择对应类型的图片、视频或音频。", 422);
    }
  }

  createSubject(input: CreateSubjectInput): Subject {
    const validated = CreateSubjectInput.parse(input);
    const now = new Date().toISOString();
    const id = `subj_${randomUUID()}`;
    this.assertMaterials(validated.cover_material_id ?? null, validated.material_ids ?? [], validated.voice_material_id ?? null);

    const row: SubjectRow = {
      subject_id: id,
      name: validated.name,
      kind: validated.kind,
      description: validated.description ?? "",
      cover_material_id: validated.cover_material_id ?? null,
      material_ids_json: JSON.stringify(validated.material_ids ?? []),
      traits_json: JSON.stringify(validated.traits ?? []),
      voice_material_id: validated.voice_material_id ?? null,
      version: 1,
      created_at: now,
      updated_at: now,
    };

    const subject = toSubject(row);
    this.store.transaction(() => {
      this.store.insertSubject(row);
      this.store.insertSubjectVersion(id, 1, snapshot(subject), now);
    });
    return subject;
  }

  getSubject(subjectId: string): Subject {
    const row = this.store.getSubject(subjectId);
    if (!row || this.deletedAt(subjectId) !== null) {
      throw new PlatformError(
        "SUBJECT_NOT_FOUND",
        `Subject '${subjectId}' not found`,
        "Check subject_id or create a new subject first.",
        404,
      );
    }
    return this.decorate(row);
  }

  getSubjectVersion(subjectId: string, version: number): Subject {
    const row = this.store.getSubjectVersion(subjectId, version);
    if (row) return Subject.parse(JSON.parse(row.subject_json));
    const current = this.getSubject(subjectId);
    if (current.version === version) return current;
    throw new PlatformError("SUBJECT_NOT_FOUND", `主体 ${subjectId} 没有 v${version}`, "选择存在的主体版本。", 404);
  }

  listVersions(subjectId: string): Array<{ version: number; created_at: string }> {
    const current = this.getSubject(subjectId);
    const versions = this.store.listSubjectVersions(subjectId);
    if (!versions.some((entry) => entry.version === current.version)) versions.unshift({ version: current.version, created_at: current.updated_at });
    return versions;
  }

  listSubjects(kind?: string): Subject[] {
    return this.store.listSubjects(kind).map(row => this.decorate(row)).filter(subject => subject.deleted_at === null);
  }

  updateSubject(subjectId: string, input: UpdateSubjectInput): Subject {
    const existing = this.store.getSubject(subjectId);
    if (!existing || this.deletedAt(subjectId) !== null) {
      throw new PlatformError(
        "SUBJECT_NOT_FOUND",
        `Subject '${subjectId}' not found`,
        "Check subject_id before updating.",
        404,
      );
    }

    const validated = UpdateSubjectInput.parse(input);
    const now = new Date().toISOString();

    let materialIds = existing.material_ids_json;
    if (validated.material_ids !== undefined) {
      materialIds = JSON.stringify(validated.material_ids);
    }

    let traits = existing.traits_json;
    if (validated.traits !== undefined) {
      traits = JSON.stringify(validated.traits);
    }
    const coverId = validated.cover_material_id !== undefined ? validated.cover_material_id : existing.cover_material_id;
    const references = JSON.parse(materialIds) as string[];
    const voiceId = validated.voice_material_id !== undefined ? validated.voice_material_id : existing.voice_material_id;
    this.assertMaterials(coverId, references, voiceId);

    const updatedRow: SubjectRow = {
      subject_id: subjectId,
      name: validated.name ?? existing.name,
      kind: validated.kind ?? existing.kind,
      description: validated.description !== undefined ? validated.description : existing.description,
      cover_material_id: validated.cover_material_id !== undefined ? validated.cover_material_id : existing.cover_material_id,
      material_ids_json: materialIds,
      traits_json: traits,
      voice_material_id: voiceId,
      version: (existing.version ?? 1) + 1,
      created_at: existing.created_at,
      updated_at: now,
    };

    const updated = toSubject(updatedRow, { roles: this.roles(subjectId), deleted_at: null });
    this.store.transaction(() => {
      this.store.insertSubjectVersion(subjectId, existing.version ?? 1, snapshot(toSubject(existing)), existing.updated_at);
      this.store.updateSubject(updatedRow);
      this.store.insertSubjectVersion(subjectId, updated.version, snapshot(updated), now);
    });
    return updated;
  }

  deleteSubject(subjectId: string): boolean {
    const existing = this.store.getSubject(subjectId);
    if (existing && this.deletedAt(subjectId) !== null) {
      throw new PlatformError("SUBJECT_NOT_FOUND", `Subject '${subjectId}' not found`, "主体已删除；在已删除列表里恢复。", 404);
    }
    if (!existing) {
      throw new PlatformError(
        "SUBJECT_NOT_FOUND",
        `Subject '${subjectId}' not found`,
        "Check subject_id before deleting.",
        404,
      );
    }
    // docs/product-spec.md 7.5: no hard delete from the page. With the soft-delete table the subject stays (rows and versions) and can be restored.
    if (this.softDeletes) {
      this.store.db.prepare("INSERT INTO subject_soft_deletes (subject_id,deleted_at,restored_at) VALUES (?,?,NULL) ON CONFLICT(subject_id) DO UPDATE SET deleted_at=excluded.deleted_at, restored_at=NULL")
        .run(subjectId, new Date().toISOString());
      return true;
    }
    return this.store.deleteSubject(subjectId);
  }
}
