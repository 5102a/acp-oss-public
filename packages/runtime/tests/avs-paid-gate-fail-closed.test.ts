import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PAID_POLICY_SCHEMA, PlatformError } from "@acp/contract";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import type { Store } from "../src/db.ts";
import {
  PaidSubmissionGate,
  assertAvsZeroPaidAdmission,
  classifyPaidNode,
  verifyLocalAvsZeroPaidNode,
} from "../src/execution/paid-submission-gate.ts";

function makeTempStore(): { dir: string; store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "acp-avs-gate-"));
  const store = openVersionedStore(join(dir, "runtime.sqlite"));
  return {
    dir,
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("clean AVS local code_motion nodes pass double fail-closed zero-paid gate", () => {
  const analyzeNode = {
    id: "n_analyze",
    kind: "tool",
    params: { type_id: "tool.avs.music_analyze" },
  };
  const renderNode = {
    id: "n_render",
    kind: "tool",
    params: {
      type_id: "tool.avs.hybrid_render",
      render_mode: "code_motion",
      paid: false,
      job: {
        render_mode: "code_motion",
        paid: false,
        shots: [{ kind: "template", template_id: "atmos.horizon_mist" }],
      },
    },
  };

  assert.deepEqual(verifyLocalAvsZeroPaidNode(analyzeNode), { ok: true });
  assert.deepEqual(verifyLocalAvsZeroPaidNode(renderNode), { ok: true });
  assert.equal(classifyPaidNode(analyzeNode).paid, false);
  assert.equal(classifyPaidNode(analyzeNode).zero_paid_verified, true);
  assert.equal(classifyPaidNode(renderNode).paid, false);
  assert.equal(classifyPaidNode(renderNode).zero_paid_verified, true);
  assert.doesNotThrow(() => assertAvsZeroPaidAdmission(renderNode, renderNode.params.job));
});

test("spoofed paid:false and avs_local claims are hard-rejected even when policy mode is off/audit", () => {
  const env = makeTempStore();
  try {
    // Explicitly put all domains in `off` to prove fail-closed product/security rejection does not rely on enforce mode.
    writeFileSync(
      join(env.dir, "paid-submission-policy.json"),
      JSON.stringify({
        schema: PAID_POLICY_SCHEMA,
        domains: {
          music_render: { mode: "off", standing: true, token_allowed: true, cap: 3 },
          mv_generation: { mode: "off", standing: true, token_allowed: true, cap: 3 },
          image_generation: { mode: "off", standing: true, token_allowed: true, cap: 12 },
          generic: { mode: "off", standing: false, token_allowed: true, cap: null },
        },
      }),
    );

    const now = new Date().toISOString();
    const projectId = "proj_gate_spoof";
    env.store.insertProject({
      project_id: projectId,
      name: "gate-spoof-test",
      status: "active",
      priority: 50,
      max_active_runs: 1,
      max_queued_runs: 8,
      fairness_weight: 1,
      created_at: now,
      updated_at: now,
      archived_at: null,
    });
    const gate = new PaidSubmissionGate(env.store, { dataDir: env.dir });

    const spoofCases: Array<{ name: string; node: { id: string; kind: string; params: Record<string, unknown> } }> = [
      {
        name: "runninghub workflow claiming paid:false",
        node: { id: "s1", kind: "workflow", params: { runninghub_workflow_id: "123456789012345", paid: false } },
      },
      {
        name: "runninghub workflow spoofing backend=avs_local + code_motion + paid:false",
        node: { id: "s2", kind: "workflow", params: { preferred_backend: "avs_local", render_mode: "code_motion", paid: false } },
      },
      {
        name: "avs hybrid_render with render_mode=ai_video and paid:false",
        node: { id: "s3", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "ai_video", paid: false } },
      },
      {
        name: "avs hybrid_render with render_mode=hybrid_composite and paid:false",
        node: { id: "s4", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "hybrid_composite", paid: false } },
      },
      {
        name: "avs hybrid_render carrying runninghub_workflow_id",
        node: { id: "s5", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, runninghub_workflow_id: "123456789012345" } },
      },
      {
        name: "avs hybrid_render carrying runninghub_inline_graph_ref",
        node: { id: "s6", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, runninghub_inline_graph_ref: { kind: "video", binding_id: "b1" } } },
      },
      {
        name: "avs hybrid_render carrying native_comfy_yue2_binding_id",
        node: { id: "s7", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, native_comfy_yue2_binding_id: "yue_1" } },
      },
      {
        name: "avs hybrid_render containing prerendered_clip shot",
        node: { id: "s8", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, shots: [{ kind: "prerendered_clip", clip_relpath: "clips/s1.mp4" }] } },
      },
      {
        name: "avs hybrid_render carrying future seedance field",
        node: { id: "s9", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, seedance_model: "seedance-2.6-flash" } },
      },
      {
        name: "avs hybrid_render missing render_mode",
        node: { id: "s10", kind: "tool", params: { type_id: "tool.avs.hybrid_render", paid: false } },
      },
      {
        name: "material generation spoofing backend=avs_local",
        node: { id: "s11", kind: "material", params: { type_id: "material.video", mode: "first_frame_to_video", backend: "avs_local", paid: false } },
      },
    ];

    for (const item of spoofCases) {
      assert.equal(verifyLocalAvsZeroPaidNode(item.node).ok, false, `verifyLocalAvsZeroPaidNode must reject: ${item.name}`);
      const info = classifyPaidNode(item.node);
      assert.equal(info.paid, true, `classifyPaidNode must keep paid=true for: ${item.name}`);
      assert.ok(info.conflict, `classifyPaidNode must record conflict for: ${item.name}`);
      assert.throws(() => assertAvsZeroPaidAdmission(item.node), PlatformError, `assertAvsZeroPaidAdmission must reject: ${item.name}`);
      assert.throws(
        () => gate.assertAdmissible({ project_id: projectId, node: item.node, node_run_id: `run_${item.node.id}` }),
        PlatformError,
        `PaidSubmissionGate.assertAdmissible must reject: ${item.name}`,
      );
      assert.throws(
        () => gate.admit({ project_id: projectId, node: item.node, node_run_id: `run_${item.node.id}` }),
        PlatformError,
        `PaidSubmissionGate.admit must reject: ${item.name}`,
      );
    }

    // Double check job-level guard inside assertAvsZeroPaidAdmission
    const cleanRenderNode = {
      id: "clean",
      kind: "tool",
      params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false },
    };
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: true }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "hybrid_composite", paid: false }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: false, shots: [{ kind: "prerendered_clip" }] }));
  } finally {
    env.cleanup();
  }
});
