import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MvBlindItem, MvDashboard } from "@acp/contract";
import {
  MvDecision, MvEvent, MvPair, MvReceipt, MvRegistration, MvReveal, MvReview, MvStop,
} from "@acp/contract";
import { sha256Hex } from "../video/execution/avs-workspace.ts";
import { OfflineMv } from "./offline.ts";
import { canonical, checkBundle, checkReceipt, requireMv } from "./validation.ts";
import { blindItem, blocked, matrixContrastRework, newSession, ready, sealPair, sealReview, snapshot, type Sample, type Session } from "./session.ts";

export const operations = ["register_sample", "submit_qc_receipt", "seal_review", "seal_pair",
  "materialize_snapshot", "record_owner_decision"] as const;
type Operation = typeof operations[number];

function cohort({ bundle: b, batch_size }: MvRegistration) {
  const { currency, cost_policy, budget_cost, budget_s } = b.efficiency_input;
  const { sha256, start_sample, end_sample } = b.reference_audio;
  return canonical({ batch_size, segment: b.task.segment_id, synthetic: b.synthetic,
    version: b.protocol.protocol_version, lock: b.protocol.tool_lock_id,
    master: { sha256, start_sample, end_sample }, lyrics: b.lyrics.lines,
    beats: b.beats, currency, cost_policy, budget_cost, budget_s });
}

export class MvLedger {
  constructor(private db: DatabaseSync, private media = new OfflineMv()) {}

  private verified(row: Record<string, unknown>): Session {
    const last = this.db.prepare("SELECT state_hash FROM mv_eval_events WHERE session_id=? ORDER BY seq DESC LIMIT 1")
      .get(String(row.session_id));
    requireMv(last?.state_hash === sha256Hex(String(row.state)), "projection hash", 409);
    const s: Session = JSON.parse(String(row.state));
    requireMv(s.session_id === row.session_id && (s.snapshot_event ?? null) === row.snapshot_event &&
      s.samples[0]?.bundle.task.batch_id === row.batch_id, "projection identity", 409);
    return s;
  }
  private session(key: "session_id" | "batch_id", value: string): Session | undefined {
    const row = this.db.prepare("SELECT * FROM mv_eval_batches WHERE " + key + "=?").get(value);
    return row && this.verified(row);
  }
  private active(): Session | undefined {
    let next: Session | undefined;
    for (const row of this.db.prepare("SELECT * FROM mv_eval_batches WHERE snapshot_event IS NULL ORDER BY rowid").iterate()) {
      const s = this.verified(row);
      if (ready(s)) {
        const matrix = s.samples[0]?.matrix_batch_id;
        if (matrix) {
          // Do not freeze an intermediate round while the matrix is still reworking.
          const batch = this.db.prepare("SELECT status, blind_batch_id FROM mv_matrix_batches WHERE batch_id=?").get(matrix);
          if (!batch || batch.status === "running" || batch.status === "analyzing") continue;
          // Retain failed pre-normalization evidence without putting an empty
          // review ahead of the replacement cohort for the same song.
          if (batch.blind_batch_id !== row.batch_id && s.samples.every(v => v.record?.l0.result !== "pass")) continue;
        }
        if (s.samples.some(v => v.review || v.stopped)) return s;
        next ??= s;
      }
    }
    return next;
  }
  private lastRevision(task_id: string) {
    return this.db.prepare("SELECT * FROM mv_eval_revisions WHERE task_id=? ORDER BY attempt DESC LIMIT 1").get(task_id);
  }
  private current(sample_id: string) {
    const row = this.db.prepare("SELECT * FROM mv_eval_revisions WHERE sample_id=?").get(sample_id);
    requireMv(row && this.lastRevision(String(row.task_id))?.sample_id === sample_id, "revision", 409);
    const s = this.session("session_id", String(row.session_id))!;
    const sample = s.samples.find(x => x.bundle.task.sample_id === sample_id);
    requireMv(sample && sample.bundle.task.id === row.task_id && sample.bundle.task.attempt === row.attempt &&
      sample.artifact_sha256 === row.artifact_sha256, "sample", 409);
    return { s, sample };
  }
  getItem(): MvBlindItem {
    const s = this.active();
    if (s) return blindItem(s);
    const row = this.db.prepare("SELECT event_id FROM mv_eval_events WHERE operation='materialize_snapshot' ORDER BY seq DESC LIMIT 1").get();
    return row ? { stage: "revealed", snapshot_id: String(row.event_id) } : { stage: "waiting" };
  }
  dashboard(id: string): MvDashboard {
    requireMv(!this.active(), "sealed access only", 409);
    const row = this.db.prepare("SELECT mv_eval_batches.*, evidence FROM mv_eval_batches JOIN mv_eval_events ON snapshot_event=event_id WHERE snapshot_event=?").get(id);
    requireMv(row, "snapshot", 404);
    const s = this.verified(row);
    return { snapshot: JSON.parse(String(row.evidence)).snapshot,
      history: this.db.prepare("SELECT event_id FROM mv_eval_events WHERE operation='materialize_snapshot' ORDER BY seq DESC").all().map(v => String(v.event_id)),
      decisions: s.samples.map(v => ({ sample_id: v.bundle.task.sample_id, decision: v.decision ?? null,
        current: this.lastRevision(v.bundle.task.id)?.sample_id === v.bundle.task.sample_id })) };
  }
  private playable(handle: string) {
    const s = this.active();
    if (s) {
      const item = blindItem(s);
      if ((item.stage === "review" && item.blind_id === handle) ||
          (item.stage === "pair" && [item.first, item.second].includes(handle))) {
        return s.samples.find(v => v.blind_id === handle);
      }
      return;
    }
    for (const row of this.db.prepare("SELECT * FROM mv_eval_batches WHERE snapshot_event IS NOT NULL").iterate()) {
      const session = this.verified(row);
      const sample = session.samples.find(v => v.preview_id === handle && v.record?.l0.result === "pass" && !matrixContrastRework(v) &&
        !v.stopped && !v.review?.failures.some(f => f.id === "SAFE01"));
      if (sample) return sample;
    }
  }
  async preview(handle: string) {
    const sample = this.playable(handle);
    requireMv(sample, "preview", 404);
    const data = await this.media.preview(sample);
    requireMv(this.playable(handle), "preview", 404);
    return data;
  }

  private register(raw: unknown, matrixBatchId?: string) {
    const reg = MvRegistration.parse(raw), { bundle, artifact_sha256 } = reg;
    checkBundle(bundle);
    const t = bundle.task, last = this.lastRevision(t.id);
    requireMv(!this.db.prepare("SELECT 1 FROM mv_eval_revisions WHERE sample_id=? OR (task_id=? AND artifact_sha256=?)")
      .get(t.sample_id, t.id, artifact_sha256), "sample_id / hash", 409);
    requireMv((last?.sample_id ?? null) === t.prior_sample_id && Number(last?.attempt ?? 0) + 1 === t.attempt,
      "prior_sample_id / attempt", 409);
    const s = this.session("batch_id", t.batch_id) ?? newSession();
    requireMv(!s.snapshot_event && !s.samples.some(x => x.review || x.stopped), "frozen batch", 409);
    if (last) {
      const prev = this.current(String(last.sample_id));
      const old = prev.sample.bundle;
      requireMv(old.task.direction_id === t.direction_id && old.task.segment_id === t.segment_id &&
        old.synthetic === bundle.synthetic && (last.session_id === s.session_id || prev.s.snapshot_event), "revision lineage", 409);
      requireMv(prev.sample.record && bundle.efficiency_input.attempts.length > old.efficiency_input.attempts.length &&
        canonical(bundle.efficiency_input.attempts.slice(0, old.efficiency_input.attempts.length)) ===
        canonical(prev.sample.record.efficiency.attempts), "attempt history", 409);
    }
    if (s.samples.length) requireMv(s.samples[0]!.matrix_batch_id === matrixBatchId &&
      cohort(s.samples[0]!) === cohort(reg), "comparison cohort", 409);
    const previous = s.samples.find(sample => sample.bundle.task.id === t.id);
    requireMv(!previous || previous.record?.l0.result !== "pass" ||
      (matrixBatchId && matrixContrastRework(previous)), "first pass locked", 409);
    s.samples = s.samples.filter(sample => sample !== previous);
    requireMv(s.samples.length < reg.batch_size && !s.samples.some(x =>
      x.bundle.task.direction_id === t.direction_id || x.artifact_sha256 === artifact_sha256), "batch roster", 409);
    requireMv(bundle.video_sha256 === artifact_sha256, "video_sha256");
    this.media.video(reg);
    const sample: Sample = { ...reg, blind_id: randomUUID(), preview_id: randomUUID(),
      ...(matrixBatchId ? { matrix_batch_id: matrixBatchId } : {}) };
    s.samples.push(sample);
    return { s, sample };
  }

  // A CLI process never runs inside a SQLite transaction. Coalesce concurrent
  // retries, then recheck both the idempotency key and the revision under lock.
  private inFlight = new Map<string, { hash: string; result: Promise<unknown> }>();
  async write(op: Operation, body: unknown, matrixBatchId?: string): Promise<unknown> {
    const { event_id, payload, payload_hash } = MvEvent.parse(body);
    const text = canonical(payload);
    requireMv(text, "payload");
    const hash = sha256Hex(text);
    requireMv(!payload_hash || hash === payload_hash, "payload_hash", 409);
    const replay = () => {
      const old = this.db.prepare("SELECT operation,payload_hash,receipt FROM mv_eval_events WHERE event_id=?").get(event_id);
      if (!old) return;
      requireMv(old.operation === op && old.payload_hash === hash, "event_id / payload_hash", 409);
      return JSON.parse(String(old.receipt));
    };
    const pending = this.inFlight.get(event_id);
    if (pending) {
      requireMv(pending.hash === op + hash, "event_id / payload_hash", 409);
      return pending.result;
    }
    const stored = replay();
    if (stored) return stored;
    const perform = async () => {
      let cli;
      if (op === "submit_qc_receipt") {
        const input = MvReceipt.parse(payload);
        if (input.run) {
          const { s, sample } = this.current(input.sample_id);
          requireMv(!s.snapshot_event && (!sample.record || sample.record.l0.status === "pending"), "receipt", 409);
          cli = await this.media.run(sample);
        }
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = replay() ?? this.append(op, event_id, hash, text, payload, cli, matrixBatchId);
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    };
    const result = perform();
    this.inFlight.set(event_id, { hash: op + hash, result });
    try { return await result; } finally { this.inFlight.delete(event_id); }
  }

  private append(op: Operation, event_id: string, payload_hash: string, text: string, payload: unknown,
    cli?: Awaited<ReturnType<OfflineMv["run"]>>, matrixBatchId?: string) {
    let s: Session, registration: Sample | undefined, record_id: string | undefined;
    const receipt: Record<string, unknown> = { event_id, payload_hash };
    let evidence: unknown = cli;
    if (op === "register_sample") {
      ({ s, sample: registration } = this.register(payload, matrixBatchId));
      evidence = { seed: s.seed, session_id: s.session_id, blind_id: registration.blind_id, preview_id: registration.preview_id,
        ...(matrixBatchId ? { matrix_batch_id: matrixBatchId } : {}) };
    } else if (op === "submit_qc_receipt") {
      const input = MvReceipt.parse(payload), current = this.current(input.sample_id);
      s = current.s;
      const sample = current.sample;
      requireMv(!s.snapshot_event && !s.samples.some(v => v.review || v.stopped) &&
        (!sample.record || sample.record.l0.status === "pending"), "frozen receipt", 409);
      this.media.video(sample);
      const record = checkReceipt(cli?.raw ?? input.record, sample, cli?.exitCode);
      requireMv(!this.db.prepare("SELECT 1 FROM mv_eval_qc WHERE record_id=?").get(record.record_id), "record_id", 409);
      sample.record = record;
      record_id = record.record_id;
    } else if (op === "record_owner_decision") {
      const input = MvDecision.parse(payload), current = this.current(input.sample_id);
      s = current.s;
      const sample = current.sample;
      requireMv(!this.active() && s.snapshot_event === input.snapshot_id &&
        input.artifact_sha256 === sample.artifact_sha256 && !sample.decision, "decision / revision", 409);
      if (input.decision === "approve") {
        requireMv(!blocked(sample) && !sample.bundle.synthetic, "L0 / unresolved / synthetic", 409);
        this.media.video(sample);
      }
      sample.decision = input.decision;
      receipt.deliverable = input.decision === "approve";
    } else {
      const active = this.active();
      requireMv(active, "no active session", 409);
      s = active;
      if (op === "seal_review") {
        const stopped = MvStop.safeParse(payload);
        sealReview(s, stopped.success ? stopped.data : MvReview.parse(payload));
      } else if (op === "seal_pair") sealPair(s, MvPair.parse(payload));
      else {
        const input = MvReveal.parse(payload);
        requireMv(input.session_id === s.session_id, "session_id", 409);
        evidence = { snapshot: snapshot(s, event_id) satisfies MvDashboard["snapshot"] };
        receipt.snapshot_id = event_id;
        s.snapshot_event = event_id;
      }
      if (op !== "materialize_snapshot") evidence = { seed: s.seed, pairs: s.pairs ?? [] };
    }
    const state = JSON.stringify(s);
    this.db.prepare(`INSERT INTO mv_eval_events(event_id,operation,payload_hash,payload,evidence,receipt,recorded_at,session_id,state_hash)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(event_id, op, payload_hash, text, evidence ? canonical(evidence) : null, canonical(receipt),
        new Date().toISOString(), s.session_id, sha256Hex(state));
    this.db.prepare(`INSERT INTO mv_eval_batches(session_id,batch_id,state,snapshot_event) VALUES(?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET state=excluded.state, snapshot_event=excluded.snapshot_event`)
      .run(s.session_id, s.samples[0]!.bundle.task.batch_id, state, s.snapshot_event ?? null);
    if (registration) {
      const { id, attempt, sample_id } = registration.bundle.task;
      this.db.prepare("INSERT INTO mv_eval_revisions VALUES(?,?,?,?,?,?)")
        .run(sample_id, id, registration.artifact_sha256, attempt, s.session_id, event_id);
    }
    if (record_id) this.db.prepare("INSERT INTO mv_eval_qc VALUES(?,?)").run(record_id, event_id);
    return receipt;
  }
}
