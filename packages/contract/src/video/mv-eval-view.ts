import type { MvEvalRecordV1, MvReview } from "./mv-eval.ts";

export type MvBlindItem =
  | { stage: "waiting" }
  | { stage: "review"; session_id: string; blind_id: string }
  | { stage: "pair"; session_id: string; pair_id: string; first: string; second: string;
      first_side: "left" | "right"; number: number; total: number }
  | { stage: "sealed"; session_id: string }
  | { stage: "revealed"; snapshot_id: string };

interface Entry {
  sample_id: string; direction_id: string; direction: string; mode: string; artifact_sha256: string;
  models: MvEvalRecordV1["task"]["models"]; attribution: MvEvalRecordV1["attribution"];
  failures: MvReview["failures"];
}
export interface MvRanked extends Entry {
  H: number; W: number; Q: number | null; Qcal: number | null; delta: number | null;
  cost: number | null; wall_s: number | null; preview_id: string; blocked: boolean;
  attempt: number; prior_sample_id: string | null; attempts: MvEvalRecordV1["efficiency"]["attempts"];
  first_pass: boolean; reworked: boolean; overtime: boolean; opponents: number;
  frontier: { d2: string[]; d3: string[] } | null;
  bt: { score: number | null; ci95: number[] | null; rank: number | null; rank_ci95: number[] | null };
  atoms: NonNullable<MvEvalRecordV1["l1"]>["atoms"];
}
export interface MvDashboard {
  snapshot: {
    snapshot_id: string; synthetic: boolean; segment_id: string; protocol_version: string;
    calibration_version: string; currency: string; warnings: string[];
    counts: { pending: number; returned: number; rework: number };
    rows: MvRanked[];
    exceptions: (Entry & { action: MvEvalRecordV1["l0"]["action"]; events: MvEvalRecordV1["l0"]["events"] })[];
    disagreements: { sample_id: string; delta: number }[];
  };
  history: string[];
  decisions: { sample_id: string; current: boolean; decision: string | null }[];
}
