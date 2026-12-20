import { PlatformError, type GraphNode, type Subject } from "@acp/contract";
import type { SubjectService } from "./subject-service.ts";

/** Resolve the selected subject version without mutating the subject library. */
export function resolveSubjectSnapshot(node: GraphNode, subjects: SubjectService): Subject {
  const id = String(node.params.subject_id ?? "");
  if (!id) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 尚未绑定主体`, "从资产档案选择或创建主体。", 422);
  const selected = node.params.subject_version;
  if (selected === undefined || selected === null || selected === "") return subjects.getSubject(id);
  const version = Number(selected);
  if (!Number.isInteger(version) || version < 1) throw new PlatformError("VALIDATION_FAILED", "主体版本必须为正整数", "选择资产档案中存在的版本。", 422);
  return subjects.getSubjectVersion(id, version);
}

export function subjectReferenceIds(node: GraphNode, subjects: SubjectService): Array<{ key: string; materialId: string }> {
  const subject = resolveSubjectSnapshot(node, subjects);
  return [
    ...(subject.cover_material_id ? [{ key: "cover", materialId: subject.cover_material_id }] : []),
    ...subject.material_ids.filter((id) => id !== subject.cover_material_id).map((materialId, index) => ({ key: `reference_${index + 1}`, materialId })),
    ...(subject.voice_material_id ? [{ key: "voice", materialId: subject.voice_material_id }] : []),
  ];
}

/** Produce an immutable JSON output for one pinned subject snapshot. */
export function executeSubjectProfile(node: GraphNode, subjects: SubjectService): Record<string, { bytes: Buffer; mime: string; metadata: Record<string, unknown> }> {
  const subject = resolveSubjectSnapshot(node, subjects);
  const bytes = Buffer.from(JSON.stringify(subject, null, 2), "utf8");
  return { subject: { bytes, mime: "application/vnd.acp.subject+json", metadata: {
    subject_id: subject.subject_id,
    subject_version: subject.version,
    subject_kind: subject.kind,
    source_material_ids: [subject.cover_material_id, ...subject.material_ids, subject.voice_material_id].filter(Boolean),
  } } };
}
