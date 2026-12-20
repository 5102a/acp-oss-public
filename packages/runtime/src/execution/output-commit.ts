import { recordExecutionProgress } from './execution-progress.ts';
import { normalizeV1RetainedCommit } from '../sop/v1-retained-videos.ts';
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PlatformError, type GraphNode } from "@acp/contract";
import type { Store } from "../db.ts";
import type { RuntimeService } from "../store.ts";
import { inspectNodeOutputs, type NodeOutputs } from "./node-execution.ts";
import { MIDI_MIMES, SAFETENSORS_MIME, validateWorkflowArtifact } from "@acp/adapter-comfyui";

export interface NodeOutputSnapshot {
  project_id: string;
  node: GraphNode;
  run_id: string;
  graph_revision: number;
  input_material_ids: Record<string, string>;
}

/** Shared inspect → stage → atomic descriptor/lineage/run commit for every family. */
export class GraphOutputCommitter {
  constructor(private readonly store: Store, private readonly runtime: RuntimeService,
    private readonly assertNotPreempted: (runId: string) => void) {}

  commit(snapshot: NodeOutputSnapshot, generated: NodeOutputs, repair?:{before:()=>void;after:(outputs:Record<string,string>)=>void}): Record<string, string> {
    const { project_id: projectId, node, run_id: runId, graph_revision: revision } = snapshot;
    const inputIds = { ...snapshot.input_material_ids };
    this.assertNotPreempted(runId);
    recordExecutionProgress(this.store,`node:${runId}`,{stage:'saving'});
    const entries = inspectNodeOutputs(node, generated);
    const staged = entries.map(([port, item]) => [port, this.runtime.stageMaterial({
      type_id: item.mime === SAFETENSORS_MIME ? "latent" : MIDI_MIMES.has(item.mime) ? "structured-data" : node.ports.some((declared) => declared.name === port && declared.kind === "material.subtitle") ? "subtitle" : item.mime.startsWith("image/") ? "image" : item.mime.startsWith("video/") ? "video" : item.mime.startsWith("audio/") ? "audio" : "structured-data",
      mime_type: item.mime,
      bytes_base64: item.bytes.toString("base64"),
      project_id: projectId,
      retention_class: "project",
      // Provider metadata cannot impersonate another run/node/project snapshot.
      metadata_json: { ...(item.metadata ?? {}), ...((item.mime === SAFETENSORS_MIME || MIDI_MIMES.has(item.mime)) ? { artifact_validation: validateWorkflowArtifact(item.bytes, item.mime) } : {}), output_purpose: node.params.output_purpose === 'debug' ? 'debug' : 'user', node_run_id: runId, node_id: node.id, type_id: String(node.params.type_id ?? ""), output_port: port, graph_revision: revision },
    })] as const);
    const retained=normalizeV1RetainedCommit({db:this.store.db,cas:this.runtime,project_id:projectId,run_id:runId,generated,staged:new Map(staged)});
    if(retained)for(const change of retained.replacements){const index=staged.findIndex(([port])=>port===change.port);const item=generated[change.port]!;const previous=staged[index]![1];(staged as Array<readonly [string,typeof previous]>)[index]=[change.port,this.runtime.stageMaterial({type_id:'structured-data',mime_type:item.mime,bytes_base64:change.bytes.toString('base64'),project_id:projectId,retention_class:'project',metadata_json:previous.metadata_json})];}
    return this.store.transaction(() => {
      repair?.before();
      if(retained){const fresh=normalizeV1RetainedCommit({db:this.store.db,cas:this.runtime,project_id:projectId,run_id:runId,generated,staged:new Map(staged)});if(!fresh||fresh.original_hashes_json!==retained.original_hashes_json||fresh.hashes_json!==retained.hashes_json)throw Error('SOP_V1_RETAINED_COMMIT_SOURCE_CHANGED');}
      if(retained&&this.store.db.prepare('UPDATE drama_sop_producer_receipts SET output_sha256_json=? WHERE node_run_id=? AND output_sha256_json=? AND materials_json IS NULL').run(retained.hashes_json,runId,retained.original_hashes_json).changes!==1)throw Error('SOP_V1_RETAINED_COMMIT_RECEIPT_CHANGED');
      this.assertNotPreempted(runId);
      const current = this.store.db.prepare("SELECT status,project_id,node_id,graph_revision,inputs_json FROM graph_node_runs WHERE node_run_id=?").get(runId) as
        { status: string; project_id: string; node_id: string; graph_revision: number; inputs_json: string } | undefined;
      if (current?.status !== "running") throw new PlatformError("TASK_NOT_RUNNABLE", "节点运行已中断", "查看最新运行记录。", 409);
      if (current.project_id !== projectId || current.node_id !== node.id || current.graph_revision !== revision || !isDeepStrictEqual(JSON.parse(current.inputs_json), inputIds)) {
        throw new PlatformError("GRAPH_CONFLICT", "产物提交与节点运行快照不匹配", "核对所属项目、节点、图版本和执行输入。", 409);
      }
      const committed: Record<string, string> = {};
      for (const [port, material] of staged) {
        const descriptor = this.runtime.commitStagedMaterial(material);
        committed[port] = descriptor.material_id;
        if (!this.store.getLineage(descriptor.material_id)) this.store.insertLineage({
          lineage_id: `lin_${randomUUID()}`,
          material_id: descriptor.material_id,
          derived_from: JSON.stringify(Object.values(inputIds)),
          produced_by: runId,
          input_bindings: JSON.stringify(inputIds),
        });
      }
      this.store.db.prepare("UPDATE graph_node_runs SET status='succeeded', outputs_json=?, finished_at=? WHERE node_run_id=?")
        .run(JSON.stringify(committed), new Date().toISOString(), runId);
      repair?.after(committed);
      recordExecutionProgress(this.store,`node:${runId}`,{stage:'completed'});
      return committed;
    });
  }
}
