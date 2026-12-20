import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WorkflowIOSchema } from "@acp/contract";
import { buildH3SingingGraph, type AtomicComfyGraph } from "../src/h3-singing.ts";
import { buildNativeUpscaleGraph } from "../src/upscale-native.ts";
import {validateSingingExecutionGraph} from "../src/singing-execution.ts";

const source = { reference_width:704, reference_height:1024, stage_image: "stage.png", character_image: "character.png", source_audio: "clip.flac", text: "同步当前音轨演唱，保持舞台与人物一致。" };
test("new H3 default and diagnostic dimensions plan actual reference at one megapixel; old frozen preview remains inspectable",()=>{
 const normal=buildH3SingingGraph({mode:"single",...source});assert.deepEqual([normal.effective_config.width,normal.effective_config.height],[832,1216]);
 const landscape=buildH3SingingGraph({mode:"single",...source,reference_width:1024,reference_height:704});assert.deepEqual([landscape.effective_config.width,landscape.effective_config.height],[1216,832]);
 const portrait916=buildH3SingingGraph({mode:"single",...source,reference_width:1080,reference_height:1920});assert.deepEqual([portrait916.effective_config.width,portrait916.effective_config.height],[768,1344]);
 assert.throws(()=>buildH3SingingGraph({mode:"single",...source,reference_width:undefined,reference_height:undefined}),/规划参数/);
 assert.throws(()=>buildH3SingingGraph({mode:"single",...source,width:576}),/一起指定/);
 const preview=buildH3SingingGraph({mode:"single",...source,profile:"preview8",render_purpose:"preview"});assert.deepEqual([preview.effective_config.width,preview.effective_config.height],[832,1216]);
 assert.throws(()=>buildH3SingingGraph({mode:"single",...source,profile:"preview8",render_purpose:"preview",width:416,height:736}),/1MP/);
 const old=structuredClone(preview.graph);old['136']!.inputs.width=416;old['136']!.inputs.height=736;
 assert.equal(validateSingingExecutionGraph(old,{workflow_id:"h3_singing_single",profile:"preview8",purpose:"preview",sampling_frames:124,context_frames:0,delivery_frames:124,source_start_frame:0,source_end_frame:124}).delivery_frames,124);
});
const ownership = { previous_run_id: "run-007", video_sha256: "a".repeat(64), audio_sha256: "b".repeat(64), checkpoint_window: { sampling_frames: 124, valid_start_frame: 0, valid_end_frame: 124, source_start_frame: 0, source_end_frame: 124, reusable_tail: true } };
function checkLinks(graph: AtomicComfyGraph) {
  for (const node of Object.values(graph)) for (const value of Object.values(node.inputs)) if (Array.isArray(value)) {
    assert.equal(value.length, 2);
    assert.ok(graph[String(value[0])], `missing node ${value[0]}`);
    assert.ok(Number.isInteger(value[1]) && value[1] >= 0);
  }
}

test("singing source audio is consumed by sampling and checkpoints contain sampled AV", () => {
  const { graph, effective_config, output_nodes } = buildH3SingingGraph({ mode: "single", ...source, stage_map_image: "map.png", length: 362 });
  checkLinks(graph);
  assert.equal(graph["147"]!.class_type, "MiniMaxH3AudioLatentControlT8");
  assert.equal(graph["147"]!.inputs.mode, "lock");
  assert.deepEqual(graph["147"]!.inputs.source_audio, ["74", 0]);
  assert.deepEqual(graph["125"]!.inputs.latent_image, ["147", 0]);
  assert.deepEqual(graph["150"]!.inputs.av_latent, ["125", 0]);
  assert.deepEqual(graph["151"]!.inputs.samples, ["150", 0]);
  assert.deepEqual(graph["152"]!.inputs.samples, ["150", 1]);
  assert.deepEqual(graph["136"]!.inputs["ref_images.ref_image_2"], ["158", 0]);
  assert.equal(effective_config.sampling_frames, 362);
  assert.equal(effective_config.maximum_delivery_frames, 360);
  assert.equal(effective_config.requires_delivery_trim, true);
  assert.deepEqual(output_nodes, { video: "84", video_latent: "151", audio_latent: "152" });
  assert.equal(effective_config.steps, 20);
  assert.equal(graph["77"]!.inputs.attention, "pytorch attention");
});

test("continuation uses both exact latent files, ownership hashes and matched audio/video head trim", () => {
  const { graph, effective_config } = buildH3SingingGraph({ mode: "continuation", ...source, context_video_latent: "runs/007/video.latent", context_audio_latent: "runs/007/audio.latent", context_provenance: ownership });
  checkLinks(graph);
  assert.equal(graph["153"]!.inputs.latent, "runs/007/video.latent");
  assert.equal(graph["154"]!.inputs.latent, "runs/007/audio.latent");
  assert.deepEqual(graph["155"]!.inputs, { video_latent: ["153", 0], audio_latent: ["154", 0] });
  assert.deepEqual(graph["156"]!.inputs.context_latent, ["155", 0]);
  assert.deepEqual(graph["126"]!.inputs.conditioning, ["156", 0]);
  assert.deepEqual(graph["125"]!.inputs.latent_image, ["147", 0]);
  assert.deepEqual(graph["157"]!.inputs.trim_frames, ["156", 1]);
  assert.deepEqual(graph["160"]!.inputs.audio, ["157", 1]);
  assert.deepEqual(graph["159"]!.inputs.image, ["157", 0]);
  assert.deepEqual(graph["84"]!.inputs.audio, ["160", 0]);
  assert.deepEqual(graph["84"]!.inputs.images, ["159", 0]);
  assert.deepEqual(effective_config.context_provenance, ownership);
  assert.equal(effective_config.context_frames, 22);
});

test("missing ownership, mismatched modes, invalid grid, silent source and production preview8 fail closed", () => {
  assert.throws(() => buildH3SingingGraph({ mode: "continuation", ...source, context_video_latent: "v.latent", context_audio_latent: "a.latent" }), /SHA-256/);
  assert.throws(() => buildH3SingingGraph({ mode: "continuation", ...source, context_provenance: { ...ownership, video_sha256: "latest" }, context_video_latent: "v.latent", context_audio_latent: "a.latent" }), /SHA-256/);
  assert.throws(() => buildH3SingingGraph({ mode: "single", ...source, length: 360 }), /17k/);
  assert.throws(() => buildH3SingingGraph({ mode: "single", ...source, length: 379 }), /范围/);
  assert.throws(() => buildH3SingingGraph({ mode: "single", ...source, source_audio: "" }), /source_audio/);
  assert.throws(() => buildH3SingingGraph({ mode: "single", ...source, profile: "preview8" }), /显式选择/);
  assert.throws(() => buildH3SingingGraph({ mode: "single", ...source, profile: "preview8", render_purpose: "preview", width: 576, height: 1024 }), /1MP/);
  const preview = buildH3SingingGraph({ mode: "single", ...source, profile: "preview8", render_purpose: "preview" });
  checkLinks(preview.graph);
  assert.equal(preview.effective_config.steps, 8);
  assert.equal(preview.graph["148"]!.inputs.strength_model, 1);
});

test("pure native upscaling preserves exact source ratio, video audio and fps in a single pass", () => {
  for (const algorithm of ["rtx", "vosr2"] as const) for (const media_type of ["image", "video"] as const) {
    const result = buildNativeUpscaleGraph({ algorithm, media_type, media: "input.mp4", source_width: 768, source_height: 1376 });
    checkLinks(result.graph);
    const [w, h] = result.effective_config.target_dimensions;
    assert.equal(w * 1376, h * 768);
    assert.ok(Math.min(w, h) >= 1080);
    assert.equal(result.effective_config.passes, 1);
    assert.equal(result.graph["4"]!.class_type, algorithm === "rtx" ? "RTXVideoSuperResolution" : "VOSR2Upscale");
    assert.ok(!Object.values(result.graph).some(n => /Sampler|UNET|Krea|TE.*Speed/.test(n.class_type)));
    if (media_type === "video") {
      assert.deepEqual(result.graph["6"]!.inputs.audio, ["2", 1]);
      assert.deepEqual(result.graph["6"]!.inputs.fps, ["2", 2]);
      assert.ok(w % 2 === 0 && h % 2 === 0);
    }
  }
  assert.throws(() => buildNativeUpscaleGraph({ algorithm: "rtx", media_type: "image", media: "image.png", source_width: 128, source_height: 128 }), /4 倍/);
  assert.throws(() => buildNativeUpscaleGraph({ algorithm: "vosr2", media_type: "image", media: "image.png", source_width: 768, source_height: 1376, width: 1080, height: 1920 }), /比例/);
});

test("six API/visual/IO resources have precise named widget and artifact mappings", () => {
  for (const folder of ["singing", "upscale-native"]) {
    const ids = folder === "singing" ? ["h3_singing_single", "h3_singing_continuation"] : ["rtx_image", "rtx_video", "vosr2_image", "vosr2_video"];
    for (const id of ids) {
      const read = (suffix: string) => JSON.parse(readFileSync(new URL(`../resources/${folder}/${id}.${suffix}.json`, import.meta.url), "utf8"));
      const api = read("api"), visual = read("visual"), io = WorkflowIOSchema.parse(read("io"));
      checkLinks(api);
      for (const port of io.inputs) {
        assert.equal(port.bind.kind, "widget");
        if (port.bind.kind !== "widget") continue;
        const node = visual.nodes.find((n: { id: number }) => n.id === port.bind.node_id);
        const widget = node.inputs.filter((i: { widget?: unknown }) => i.widget)[port.bind.widget_index];
        assert.ok(widget?.widget.name);
        assert.ok(Object.hasOwn(api[String(node.id)].inputs, widget.widget.name));
        assert.equal(api[String(node.id)].class_type, node.type);
      }
      for (const port of io.outputs) {
        assert.equal(port.bind.kind, "artifact");
        assert.ok(api[String(port.bind.node_id)]);
      }
      for (const link of visual.links) {
        const target = visual.nodes.find((n: { id: number }) => n.id === link[3]);
        assert.equal(target.inputs[link[4]].link, link[0]);
      }
    }
  }
});
