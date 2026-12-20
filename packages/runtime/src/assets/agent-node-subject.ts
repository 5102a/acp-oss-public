import type { GraphNode, Subject } from "@acp/contract";
import type { SubjectService } from "./subject-service.ts";

/** An empty subject card is node context; only an explicit binding resolves a stored subject snapshot. */
export function readSubjectNodeReference(node: GraphNode | undefined, subjects: SubjectService): Subject | null {
  if (node?.kind !== "subject" || typeof node.params.subject_id !== "string" || node.params.subject_id.length === 0) return null;
  const version = Number(node.params.subject_version);
  return Number.isInteger(version) && version > 0
    ? subjects.getSubjectVersion(node.params.subject_id, version)
    : subjects.getSubject(node.params.subject_id);
}
