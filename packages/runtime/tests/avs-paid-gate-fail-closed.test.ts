import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { AvsOfflineAdapter } from "../src/features/video/execution/avs-offline-adapter.ts";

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

test("clean AVS local code_motion nodes with explicit strict paid===false pass double fail-closed zero-paid gate", () => {
  const analyzeNode = {
    id: "n_analyze",
    kind: "tool",
    params: { type_id: "tool.avs.music_analyze", render_mode: "code_motion", paid: false },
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
        shots: [{ kind: "template", template_id: "atmos.horizon_mist", params: { palette: ["#101830"], seed: 1, grain: 0.0 } }],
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

test("P0-4: all 15 zero-paid bypass variants are hard-rejected even when policy mode is off", async () => {
  const env = makeTempStore();
  try {
    // Explicitly put ALL domains in `off` to prove fail-closed rejection does not rely on enforce mode.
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
        name: "B01: tool.avs.hybrid_render missing paid field",
        node: { id: "b01", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion" } },
      },
      {
        name: "B02: tool.avs.music_analyze missing paid field",
        node: { id: "b02", kind: "tool", params: { type_id: "tool.avs.music_analyze", render_mode: "code_motion" } },
      },
      {
        name: "B03: paid set to undefined / null / 0 / string false",
        node: { id: "b03", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: "false" } },
      },
      {
        name: "B04: paid set to numeric 0",
        node: { id: "b04", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: 0 } },
      },
      {
        name: "B05: paid set to null",
        node: { id: "b05", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: null } },
      },
      {
        name: "B06: mixed-case RunningHub_Workflow_Id key",
        node: { id: "b06", kind: "tool", params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false, RunningHub_Workflow_Id: "123456789012345" } },
      },
      {
        name: "B07: deeply nested forbidden key inside job.shots[0].params.extra.nested.Workflow_ID",
        node: {
          id: "b07",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            job: {
              render_mode: "code_motion",
              paid: false,
              shots: [{
                kind: "template",
                template_id: "atmos.starfield_drift",
                params: { palette: ["#101830"], seed: 1, extra: { nested: { Workflow_ID: "999" } } },
              }],
            },
          },
        },
      },
      {
        name: "B08: forbidden string value inside array element (RunningHub / seedance)",
        node: {
          id: "b08",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            job: {
              render_mode: "code_motion",
              paid: false,
              shots: [{
                kind: "template",
                template_id: "atmos.starfield_drift",
                overlay_asset_ids: ["ok_id", "Seedance_Clip"],
                params: { palette: ["#101830"], seed: 1 },
              }],
            },
          },
        },
      },
      {
        name: "B09: shots[].kind set to mixed-case PRERENDERED_CLIP",
        node: {
          id: "b09",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            shots: [{ kind: "PRERENDERED_CLIP", template_id: "atmos.starfield_drift" }],
          },
        },
      },
      {
        name: "B10: shots[].template_id outside 14-item allowlist (ai_video.seedance)",
        node: {
          id: "b10",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            shots: [{ kind: "template", template_id: "ai_video.seedance" }],
          },
        },
      },
      {
        name: "B11: non-allowlisted extra/provider/adapter keys carrying cloud or native_comfy",
        node: {
          id: "b11",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            provider: "Native_Comfy",
            adapter: "CloudRunner",
          },
        },
      },
      {
        name: "B12: render_mode mixed-case AI_VIDEO / Hybrid_Composite",
        node: {
          id: "b12",
          kind: "tool",
          params: { type_id: "tool.avs.hybrid_render", render_mode: "Hybrid_Composite", paid: false },
        },
      },
      {
        name: "B13: workflow & material nodes spoofing AVS_LOCAL + code_motion + paid:false",
        node: {
          id: "b13",
          kind: "workflow",
          params: { preferred_backend: "AVS_LOCAL", render_mode: "code_motion", paid: false, runninghub_workflow_id: "123456789012345" },
        },
      },
      {
        name: "B14: __proto__ pollution key parsed from JSON inside params.job",
        node: {
          id: "b14",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            job: JSON.parse('{"render_mode":"code_motion","paid":false,"__proto__":{"cloud":true}}'),
          },
        },
      },
      {
        name: "B15: legacy template_params key carrying native_comfy nested value",
        node: {
          id: "b15",
          kind: "tool",
          params: {
            type_id: "tool.avs.hybrid_render",
            render_mode: "code_motion",
            paid: false,
            shots: [{
              kind: "template",
              template_id: "atmos.starfield_drift",
              template_params: { deep: [{ mode: "native_comfy" }] },
            }],
          },
        },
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

    // Explicit check on paid: undefined
    const undefinedPaidNode = {
      id: "b_undef",
      kind: "tool",
      params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: undefined },
    };
    assert.equal(verifyLocalAvsZeroPaidNode(undefinedPaidNode).ok, false);

    // Double check job-level guard inside assertAvsZeroPaidAdmission
    const cleanRenderNode = {
      id: "clean",
      kind: "tool",
      params: { type_id: "tool.avs.hybrid_render", render_mode: "code_motion", paid: false },
    };
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: true }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: "false" }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: 0 }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion" }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "hybrid_composite", paid: false }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: false, shots: [{ kind: "prerendered_clip" }] }));
    assert.throws(() => assertAvsZeroPaidAdmission(cleanRenderNode, { render_mode: "code_motion", paid: false, extra: { nested: "CLOUD" } }));

    // Double check AvsOfflineAdapter.hybridRender blocks tampered raw job JSON before spawning CLI
    const ws = join(env.dir, "ws");
    mkdirSync(join(ws, "work"), { recursive: true });
    writeFileSync(join(ws, "work/bad_job.json"), JSON.stringify({
      schema_version: "hybrid_render_job.v1",
      job_id: "bad_job_1",
      project_id: "proj_1",
      idempotency_key: "proj_1:bad_job_1:v1",
      render_mode: "code_motion",
      paid: false,
      extra: { Nested: ["RunningHub"] },
      shots: [{ kind: "template", template_id: "atmos.starfield_drift" }],
    }));
    let spawned = false;
    const adapter = new AvsOfflineAdapter({
      executor: async () => {
        spawned = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => adapter.hybridRender({ workspaceDir: ws, jobRelpath: "work/bad_job.json", receiptRelpath: "work/receipt.json" }),
      PlatformError,
    );
    assert.equal(spawned, false, "CLI executor must never be spawned for a blocked job");
  } finally {
    env.cleanup();
  }
});
