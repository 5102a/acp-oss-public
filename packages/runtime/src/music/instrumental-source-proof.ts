import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { LyricsDocument, NativeComfyPosthocArchive, NativeComfySourceAdmission, SongAssetReference, type GraphNode, type SongMaterialIdentity } from '@acp/contract';
import { inspectFlac } from '@acp/adapter-comfyui';
import { normalizeCanonicalGraphNode } from '@acp/sdk/node-config-compat';
import type { RuntimeService } from '../store.ts';
import { WorkflowService, libraryDocSha256 } from '../workflows/workflow-service.ts';
import { ProviderTaskReceipts } from '../execution/provider-task-receipts.ts';
import { assertRunningHubFrozenRequest } from '../execution/workflow-runner-cloud.ts';
import { cloudWorkflowField } from '../execution/workflow-inputs.ts';
import { snapshotHash, sortedKeyJson } from '../execution/json-snapshot.ts';
import { graphJsonSha256 } from '../execution/capability-inline-graphs.ts';
import { instrumentalGraph, instrumentalWorkflow, instrumentalMaxDuration, type InstrumentalStage } from './instrumental-graph.ts';
import { instrumentalScore } from './instrumental-score.ts';
import { readSimpleMusicCandidateInput, simpleMusicCandidateRequest } from './simple-candidate-input.ts';
import { SongService } from './song-service.ts';
import { decodePcm16 } from './native-audio-windows.ts';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const parse = (value: unknown) => JSON.parse(String(value));

/** Re-derive both cloud requests, the local conversion and the complete PCM from the immutable job closure. */
export async function collectInstrumentalSource(runtime: RuntimeService, songId: string, jobId: string, evidence: SongMaterialIdentity) {
  const db = runtime.getStore().db, song = new SongService(runtime).get(songId), project = song.project_id;
  assert(song.brief.kind === 'instrumental' && new SongService(runtime).list(project).length === 1);
  const job = db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(jobId);
  assert(job?.project_id === project && job.status === 'succeeded');
  const ids = parse(job.run_ids_json) as string[];
  assert(ids.length === 1);
  const final = db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(ids[0]!)!;
  assert(final);
  const producer = (material: string) => {
    const lineage = db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=?').get(material);
    assert(lineage && typeof lineage.produced_by === 'string');
    const run = db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(lineage.produced_by);
    assert(run);
    return run;
  };
  const transfer = producer(parse(final.inputs_json).abc), plan = producer(parse(transfer.inputs_json).abc);
  const runs = [plan, transfer, final];
  assert(new Set(runs.map(run => run.node_run_id)).size === 3);
  const revision = runtime.getStore().getGraphRevision(project, Number(final.graph_revision));
  assert(revision);
  const graph = parse(revision.graph_json), node = normalizeCanonicalGraphNode(graph.nodes.find((item: GraphNode) => item.id === final.node_id));
  const origin = readSimpleMusicCandidateInput(runtime, project, node)!;
  const request = simpleMusicCandidateRequest(node, { music_candidate_input: origin })!;
  const maxDuration = instrumentalMaxDuration(request.native_template!);
  assert(request.song_id === songId && request.input.brief.kind === 'instrumental' && node.params.instrumental_stage === 'music_instrumental');
  const read = (id: string) => {
    const material = runtime.getMaterialV2(id), content = runtime.readMaterialV2Bytes(id);
    assert(material.project_id === project && hash(content.bytes) === material.sha256 && material.size_bytes === content.bytes.length);
    return { ...content, material, ref: { material_id: id, sha256: material.sha256 } };
  };
  const archive = read(evidence.material_id);
  assert(archive.ref.sha256 === evidence.sha256 && snapshotHash(NativeComfyPosthocArchive.parse(parse(archive.bytes)).api_prompt) === snapshotHash(instrumentalGraph('music_instrumental', maxDuration)));
  let finalProvider: ReturnType<ProviderTaskReceipts['get']>;
  let finalReceipt: Record<string, any> = {};
  for (const run of runs) {
    assert(run.project_id === project && run.status === 'succeeded' && run.graph_revision === final.graph_revision);
    const actual = normalizeCanonicalGraphNode(graph.nodes.find((item: GraphNode) => item.id === run.node_id)), params = { ...actual.params };
    delete params.selected_result_material_id;
    assert(hash(JSON.stringify({ ...actual, params, resolved_subject_version: null })) === run.node_hash);
    const inputs = parse(run.inputs_json), outputs = parse(run.outputs_json);
    for (const id of [...Object.values(inputs), ...Object.values(outputs)] as string[]) read(id);
    const lineage = Object.values(outputs).map(id => db.prepare('SELECT produced_by,input_bindings FROM material_lineages WHERE material_id=?').get(String(id)));
    assert(lineage.every(row => row && row.produced_by === run.node_run_id && snapshotHash(parse(row.input_bindings)) === snapshotHash(inputs)));
    const owner = db.prepare("SELECT * FROM graph_jobs WHERE project_id=? AND node_id=? AND status='succeeded' AND run_ids_json=?").get(project, actual.id, JSON.stringify([run.node_run_id]));
    assert(owner && snapshotHash(parse(owner.snapshot_json).input_material_ids) === snapshotHash(inputs));
    if (actual.kind === 'tool') { assert(actual.id === node.id.replace('music_simple_', 'music_transfer_') && actual.params.type_id === 'tool.music.instrumental_score'); continue; }
    const stage = actual.params.instrumental_stage as InstrumentalStage;
    assert(stage === (actual.id === node.id ? 'music_instrumental' : 'music_plan'));
    assert(inputs.music_candidate_input === origin.material_id);
    simpleMusicCandidateRequest(actual, { music_candidate_input: origin });
    const provider = new ProviderTaskReceipts(runtime.getStore()).get(String(run.node_run_id))!;
    assert(provider?.provider === 'runninghub' && provider.state === 'succeeded' && provider.external_task_id);
    const receipt = parse(provider.receipt_json);
    assertRunningHubFrozenRequest(receipt, provider.request_hash, provider.workflow_id!, provider.workflow_revision!);
    assert(receipt.submit_mode === 'inline' && receipt.inline_graph_ref?.kind === stage && receipt.provider_prompt_sha256 === graphJsonSha256(instrumentalGraph(stage, maxDuration)) && receipt.instance_type === 'plus');
    const library = new WorkflowService(runtime.getStore()).getWorkflow(project, provider.workflow_id!, provider.workflow_revision!);
    assert(snapshotHash(library.doc) === snapshotHash(instrumentalWorkflow(stage, maxDuration).doc) && snapshotHash(library.io_schema) === snapshotHash(instrumentalWorkflow(stage, maxDuration).io_schema));
    const fields = library.io_schema.inputs.map(port => ({ nodeId: String(port.bind.node_id), fieldName: cloudWorkflowField(library, port, instrumentalGraph(stage, maxDuration)),
      fieldValue: inputs[port.port] ? read(inputs[port.port]).bytes.toString('utf8') : (actual.params.instance_overrides as Record<string, unknown>)[port.port] }));
    assert(snapshotHash(fields) === snapshotHash(receipt.node_info_list));
    for (const port of library.io_schema.outputs) {
      const output = read(outputs[port.port]), meta = output.material.metadata_json;
      const files = receipt.output_files.filter((file: { nodeId: string }) => String(file.nodeId) === String(port.bind.node_id));
      assert(files.length === 1 && meta.provider === 'runninghub' && meta.external_task_id === provider.external_task_id && meta.node_run_id === run.node_run_id
        && meta.output_port === port.port && meta.source_url === files[0].fileUrl && (meta.source_artifact as { sha256?: string } | undefined)?.sha256 === output.ref.sha256);
    }
    if (run === final) { finalProvider = provider; finalReceipt = receipt; }
  }
  assert(plan.node_id === node.id.replace('music_simple_', 'music_plan_'));
  const planned = read(parse(plan.outputs_json).abc), moved = read(parse(transfer.outputs_json).abc), report = read(parse(transfer.outputs_json).report);
  assert(parse(transfer.inputs_json).abc === planned.ref.material_id);
  const converted = instrumentalScore(planned.bytes.toString('utf8'));
  assert(converted.abc === moved.bytes.toString('utf8') && snapshotHash(converted.report) === snapshotHash(parse(report.bytes)));
  const finalInputs = parse(final.inputs_json), finalOutputs = parse(final.outputs_json), audio = read(finalOutputs.audio), abc = read(finalOutputs.abc);
  assert(finalInputs.abc === moved.ref.material_id && finalInputs.score_abc === moved.ref.material_id && abc.bytes.equals(moved.bytes));
  const info = inspectFlac(audio.bytes);
  assert(info.sample_rate === 48000 && info.channels === 2 && info.bits_per_sample === 16 && info.total_samples > 0);
  assert(decodePcm16(audio.bytes, 48000, 2).length === info.total_samples * 2);
  const originRef = { material_id: origin.material_id, sha256: hash(origin.bytes) };
  const assets = [[audio, 'audio', 'audio'], [abc, 'abc', 'abc'], [planned, 'abc', 'instrumental_original_abc'], [report, 'manifest', 'instrumental_score_transfer']].map(([file, role, label]) => {
    const item = file as typeof audio;
    return SongAssetReference.parse({ ...item.ref, role, label, source: role === 'manifest' ? 'derived' : 'generated', source_refs: [originRef] });
  });
  assets.push(SongAssetReference.parse({ ...evidence, role: 'manifest', label: 'native_comfy_source_evidence', source: 'derived', source_refs: [originRef, audio.ref, abc.ref, planned.ref, report.ref] }));
  const provider = finalProvider!, library = new WorkflowService(runtime.getStore()).getWorkflow(project, provider.workflow_id!, provider.workflow_revision!);
  const source = { kind: 'comfy_native_yue2_cloud_generate', provider: 'runninghub', protocol: 'official-instrumental-v1', job_id: jobId, node_run_id: String(final.node_run_id),
    provider_task_id: provider.external_task_id, runninghub_workflow_id: finalReceipt.runninghub_workflow_id, region: finalReceipt.runninghub_site.region,
    library_workflow_id: provider.workflow_id, library_revision: provider.workflow_revision, library_doc_sha256: libraryDocSha256(library.doc), request_sha256: provider.request_hash,
    provider_request_body_sha256: finalReceipt.provider_request_body_sha256, provider_prompt_sha256: finalReceipt.provider_prompt_sha256,
    implementation_func_sha256: null, checkpoint_sha256: null, model_compute_dtype: null, clip_parameter_dtype: null, vae_dtype: null,
    checkpoint_name: 'yue2_3b_bf16.safetensors', precision_evidence: 'not_observed', posthoc_evidence: evidence, dossier: null, candidate_input: originRef,
    observation_audio: audio.ref, abc: abc.ref, score_plan: planned.ref, score_transfer: report.ref, artifact_count: 2,
    source_sample_rate: 48000, source_channels: 2, source_bits_per_sample: 16, source_total_samples: info.total_samples,
    template_marker_is_task_identity: false, evidence_scope: 'posthoc_archive_not_provider_ack', licensing_state: 'not_assessed', commercial_release_allowed: null };
  const lyrics = LyricsDocument.parse({ document_id: `instrumental-${jobId}`, revision: 1, language: request.input.brief.language, origin: 'imported', sections: [], source_refs: [originRef] });
  const admission = NativeComfySourceAdmission.parse({ admission: 'accepted_source_only', source, assets, lyrics, audio: audio.ref, abc: abc.ref, dossier: null,
    candidate_input: originRef, evidence, source_format: { sample_rate: 48000, channels: 2, bits_per_sample: 16, total_samples: info.total_samples },
    artistic_accepted: false, lyrics_verified: false, release_accepted: false });
  return { ...admission, info, content: audio.bytes, view: { job_id: jobId, node_run_id: String(final.node_run_id), plan_only: false,
    artifacts: [{ role: 'audio', material: audio.material }, { role: 'abc', material: abc.material }], source_refs: { candidate_input: originRef, posthoc_evidence: evidence } } };
}
