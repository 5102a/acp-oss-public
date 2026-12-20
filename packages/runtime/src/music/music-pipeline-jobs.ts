import {
  pipelineStageJobs, pipelineStageStateFromJobs,
  type MusicPipelineStage, type MusicPipelineStageState, type PipelineJobInput, type PipelineJobOwner, type PipelineJobState, type SongMaterialIdentity,
} from "@acp/contract";

/**
 * Song pipeline CI view (docs/design-system/pipeline-ci.md): the jobs each stage ran or will run, passes included, built from the same facts the
 * stage state comes from. withJobs guarantees the stage state and its jobs agree (the contract refuses a disagreement).
 */
type Evidence = SongMaterialIdentity & { label: string };
export type JobPart = { state: MusicPipelineStageState; detail: string; at: string | null | undefined; evidence?: Evidence[] };

const JOB_STATE: Record<MusicPipelineStageState, PipelineJobState> = {
  done: "passed", running: "running", waiting_user: "waiting_user", blocked: "failed", pending: "queued", skipped: "skipped",
};
const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const iso = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const filler: Partial<Record<PipelineJobState, string>> = { failed: "未通过", skipped: "未执行", queued: "等待前序步骤" };

/** One job; a waiting job always belongs to the user, an empty failed/skipped reason gets a plain filler. */
export function job(id: string, label: string, state: PipelineJobState, detail: string, owner: PipelineJobOwner,
  extra: Partial<PipelineJobInput> & { at?: string | null } = {}): PipelineJobInput {
  const { at, ...rest } = extra;
  const when = iso(at);
  return {
    id, label: clip(label, 60), state, detail: clip(detail.trim() || filler[state] || "", 1000), owner: state === "waiting_user" ? "user" : owner,
    started_at: state === "running" ? when : null, finished_at: state === "passed" || state === "failed" || state === "skipped" ? when : null,
    ...rest,
    evidence: (rest.evidence ?? []).slice(0, 16).map(item => ({ material_id: item.material_id, sha256: item.sha256, label: clip(item.label, 200) })),
  };
}

/** A job that carries one part of a stage (its state, reason, time and evidence). */
export function partJob(id: string, label: string, part: JobPart, owner: PipelineJobOwner, extra: Partial<PipelineJobInput> = {}): PipelineJobInput {
  return job(id, label, JOB_STATE[part.state], part.detail, owner, { at: part.at, evidence: part.evidence ?? [], ...extra });
}

/** A job that is the stage's own verdict (a stage that runs one check, or the fallback below). */
export function stageJob(id: string, label: string, stage: MusicPipelineStage, owner: PipelineJobOwner, extra: Partial<PipelineJobInput> = {}): PipelineJobInput {
  return partJob(id, label, { state: stage.state, detail: stage.detail, at: stage.updated_at, evidence: stage.evidence ?? [] }, owner, extra);
}

/** A stable job id from free text (finding codes), kept inside the contract's id pattern. */
export function jobId(prefix: string, raw: string | null | undefined, index: number): string {
  const tail = (raw ?? "").toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^[^a-z0-9]+/, "").slice(0, 80);
  return `${prefix}${index + 1}${tail ? `.${tail}` : ""}`.slice(0, 120);
}

/** Jobs are the evidence; an older aggregate verdict must never replace or hide them. */
export function withJobs(stage: MusicPipelineStage, jobs: PipelineJobInput[], built = pipelineStageJobs(jobs)): MusicPipelineStage {
  const state = pipelineStageStateFromJobs(built.jobs) ?? stage.state;
  if (state === stage.state) return { ...stage, ...built };
  const relevant = built.jobs.filter(item => state === "blocked" ? item.state === "failed" || item.state === "blocked"
    : state === "done" ? item.state === "passed" : state === "pending" ? item.state === "queued" : state === "skipped" ? item.state === "skipped" || item.state === "canceled" : item.state === state);
  const at = relevant.map(item => item.finished_at ?? item.started_at).filter((value): value is string => value !== null).sort().at(-1) ?? stage.updated_at;
  return { ...stage, ...built, state, detail: clip(relevant.map(item => item.detail || item.label).join("；"), 4000), updated_at: state === "pending" ? null : at };
}

/** The release preflight checklist as pushed by the CLI (release_contract.preflight_checks); null for older snapshots without it. */
export type ReleaseCheck = { id: string; label: string; layer: string; state: "passed" | "failed" | "skipped"; detail: string; codes: string[] };
export function releaseChecks(value: unknown): ReleaseCheck[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .filter(item => typeof item.id === "string" && /^[a-z0-9][a-z0-9_.:-]{0,119}$/.test(item.id) && (item.state === "passed" || item.state === "failed" || item.state === "skipped"))
    .slice(0, 60).map(item => ({ id: item.id as string, label: typeof item.label === "string" && item.label ? item.label : item.id as string, layer: typeof item.layer === "string" ? item.layer : "release",
      state: item.state as ReleaseCheck["state"], detail: typeof item.detail === "string" ? item.detail : "",
      codes: Array.isArray(item.codes) ? item.codes.filter((code): code is string => typeof code === "string") : [] }));
  return out.length ? out : null;
}
