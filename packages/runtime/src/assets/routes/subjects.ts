import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateSubjectInput, PlatformError, Subject, SubjectListResponse, SubjectListQuery, SubjectVersionsResponse, SubjectDeleteResponse, SubjectRestoreResponse, UpdateSubjectInput } from "@acp/contract";
import type { SubjectService } from "../subject-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

type IdParams = { id: string };
type VersionParams = IdParams & { version: string };

/** Global subjects retain both historical direct and /api paths. */
export function registerSubjectRoutes(app: FastifyInstance, subject: SubjectService): void {
  const list = async (req: FastifyRequest) => {
    const query = coerce(SubjectListQuery, req.query as Record<string, unknown>);
    return responseContract(SubjectListResponse, { subjects: subject.listSubjects(query.kind) });
  };
  const create = async (req: FastifyRequest) => responseContract(Subject, subject.createSubject(coerce(CreateSubjectInput, parseBody(req.body))));
  const get = async (req: FastifyRequest) => responseContract(Subject, subject.getSubject((req.params as IdParams).id));
  const versions = async (req: FastifyRequest) => responseContract(SubjectVersionsResponse, { versions: subject.listVersions((req.params as IdParams).id) });
  const version = async (req: FastifyRequest) => {
    const { id, version: raw } = req.params as VersionParams;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new PlatformError("VALIDATION_FAILED", "Invalid subject version", "Use a positive integer version.", 400);
    return responseContract(Subject, () => subject.getSubjectVersion(id, value));
  };
  const update = async (req: FastifyRequest) => responseContract(Subject, subject.updateSubject((req.params as IdParams).id, coerce(UpdateSubjectInput, parseBody(req.body))));
  const remove = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    subject.deleteSubject(id);
    return responseContract(SubjectDeleteResponse, { ok: true, deleted: id });
  };

  const listDeleted = async (req: FastifyRequest) => {
    const query = coerce(SubjectListQuery, req.query as Record<string, unknown>);
    return responseContract(SubjectListResponse, { subjects: subject.listDeletedSubjects(query.kind) });
  };
  const restore = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    subject.restoreSubject(id);
    return responseContract(SubjectRestoreResponse, { ok: true, restored: id });
  };

  app.get("/subjects", list);
  app.get("/api/subjects", list);
  app.get("/subjects/deleted", listDeleted);
  app.get("/api/subjects/deleted", listDeleted);
  app.post("/subjects/:id/restore", restore);
  app.post("/api/subjects/:id/restore", restore);
  app.post("/subjects", create);
  app.post("/api/subjects", create);
  app.get("/subjects/:id", get);
  app.get("/api/subjects/:id", get);
  app.get("/subjects/:id/versions", versions);
  app.get("/api/subjects/:id/versions", versions);
  app.get("/subjects/:id/versions/:version", version);
  app.get("/api/subjects/:id/versions/:version", version);
  app.put("/subjects/:id", update);
  app.put("/api/subjects/:id", update);
  app.delete("/subjects/:id", remove);
  app.delete("/api/subjects/:id", remove);
}
