import test from "node:test";
import assert from "node:assert/strict";
import { autopilotExitCode, autopilotFingerprint, autopilotNext, autopilotResult } from "../src/autopilot/result.ts";

const ID = "ap_11111111-2222-3333-4444-555555555555";
const waiting = (kind: string, over: Record<string, unknown> = {}) => ({ kind, label: `等待:${kind}`, href: null, command: null, estimate: null, ...over });
const read = (state: string, waits: ReturnType<typeof waiting> | null = null) => ({ production_id: ID, state, waiting: waits }) as never;

test("exit code of a production: the user decides 21, the Runtime drives 24, a read-only reconcile 25, everything else 0", () => {
  const table: Array<[string, ReturnType<typeof waiting> | null, number]> = [
    ["draft", waiting("confirm_start"), 21], ["waiting_user", waiting("human_gate"), 21], ["queued", null, 24], ["running", null, 24],
    ["blocked", waiting("reconcile"), 25], ["blocked", waiting("environment"), 0], ["blocked", null, 0], ["waiting_agent", waiting("agent"), 0],
    ["paused", null, 0], ["delivered", null, 0], ["completed", null, 0], ["failed", null, 0],
  ];
  for (const [state, waits, exit] of table) assert.equal(autopilotExitCode(read(state, waits)), exit, `${state}/${waits?.kind ?? "-"}`);
});

test("next move: who acts and the read-only way to follow on; finished productions have none", () => {
  const user = autopilotNext(read("draft", waiting("confirm_start", { label: "确认费用并开工" })));
  assert.deepEqual([user?.actor, user?.action, user?.command], ["user", "confirm_start_on_page", `acp autopilot get ${ID} --until-change`]);
  assert.match(user?.detail ?? "", /Agent 不能代点/);
  const gate = autopilotNext(read("waiting_user", waiting("human_gate", { href: "/productions/mv" })));
  assert.deepEqual([gate?.actor, gate?.action], ["user", "human_gate"]);
  assert.match(gate?.detail ?? "", /\/productions\/mv/);
  for (const state of ["queued", "running"]) assert.deepEqual([autopilotNext(read(state))?.actor, autopilotNext(read(state))?.action], ["system", "wait"]);
  const reconcile = autopilotNext(read("blocked", waiting("reconcile", { command: "acp mv status --run-root R" })));
  assert.deepEqual([reconcile?.actor, reconcile?.action, reconcile?.command], ["system", "wait_reconcile", "acp mv status --run-root R"]);
  assert.deepEqual([autopilotNext(read("blocked", waiting("environment")))?.actor, autopilotNext(read("blocked", waiting("environment")))?.command], ["agent", `acp autopilot drive ${ID}`]);
  assert.deepEqual([autopilotNext(read("paused"))?.action, autopilotNext(read("paused"))?.command], ["resume", `acp autopilot resume ${ID}`]);
  assert.equal(autopilotNext(read("waiting_agent", waiting("agent", { command: "acp mv drafts --run-root R" })))?.command, "acp mv drafts --run-root R");
  assert.equal(autopilotNext(read("delivered", waiting("agent", { command: "acp mv drafts --run-root R" })))?.action, "agent_step", "a delivered production with an open draft job still has an agent step");
  for (const state of ["delivered", "completed", "failed"]) assert.equal(autopilotNext(read(state)), null, state);
});

test("autopilotResult keeps every field of the view and adds exit_code (and next only when there is one)", () => {
  const view = { ...(read("running") as object), revision: 3, extra: "kept" } as never;
  const running = autopilotResult(view) as unknown as Record<string, unknown>;
  assert.deepEqual([running.revision, running.extra, running.exit_code], [3, "kept", 24]);
  assert.equal((running.next as { actor: string }).actor, "system");
  const done = autopilotResult(read("completed")) as unknown as Record<string, unknown>;
  assert.equal(done.exit_code, 0); assert.equal("next" in done, false);
  assert.equal((autopilotResult(read("completed"), 25) as unknown as Record<string, unknown>).exit_code, 25, "a caller can override the code");
});

test("fingerprint changes with state, revision, round and the kind of wait, and nothing else", () => {
  const base = { state: "running", revision: 5, round: 1, waiting: null };
  const same = autopilotFingerprint({ ...base, waiting: null });
  assert.equal(autopilotFingerprint(base as never), same);
  for (const changed of [{ state: "waiting_user" }, { revision: 6 }, { round: 2 }, { waiting: waiting("human_gate") }]) assert.notEqual(autopilotFingerprint({ ...base, ...changed } as never), same, JSON.stringify(changed));
  assert.equal(autopilotFingerprint({ ...base, waiting: waiting("human_gate", { label: "a" }) } as never), autopilotFingerprint({ ...base, waiting: waiting("human_gate", { label: "b" }) } as never), "the label is not part of it");
});
