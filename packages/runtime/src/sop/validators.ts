import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { ffmpeg, ffprobe } from "../media/ff.ts";
import { DramaSopBaseline,StructuredProductionBible } from "@acp/contract";
import { SopSegmentsDocument } from "@acp/contract/sop";
import { evaluationHash } from "../evaluation/gate.ts";
import type { StageContext } from "./service.ts";
import{isTrustedAcceptedParentRevalidation}from'./service.ts';
import { probeA1AudioArtifact, audioTechnicalChecks } from './audio-audit.ts';
import { normalizeSopPanelRegion, isTrustedF1Export, type SopPanelRegion } from './f1-export-proof.ts';
import{deriveEpisodeSpec,decodedVideoFrames,trustedEpisodeSpec,type EpisodeSpec}from'./episode-spec.ts';
import {deliveryQualifiedLineage} from './delivery-qualified-lineage.ts';
import {probeSopAvAudioArtifact,type SopAvAudioExpected} from './av-audio-technical.ts';
import { verifyF1PixelDerivation } from './f1-pixel-derivation.ts';
import { detectSplitScreenSeam } from './visual-checklist-gate.ts';
import type { LoadedSopArtifact, SopArtifactReference } from "./source-reader.ts";

export type SopValidatorContext = StageContext;
type Check = { check_id: string; passed: boolean | null; evidence: string[]; reason: string };
export type SopCodeValidation = { status: "passed" | "failed" | "cannot_judge"; checks: Check[]; source_fingerprint: string };
const FIXED_SLOTS: Record<string, string[]> = { B0: ["baseline"], T1: ["script"], P1: ["segments"], A1: ["assets"], S1: ["storyboard"], F1: ["first_frame", "first_panel"], R1: ["render_contract"], V1: ["video", "segment_contract"], C1: ["boundary_contract"], E1: ["episode", "episode_contract"], D1: ["delivery_manifest"] };
const object = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => Array.isArray(v) && v.every(object) ? v : [];
const nonempty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const unique = (values: unknown[]) => new Set(values.map(x => JSON.stringify(x))).size === values.length;

/** Fixed registered code checks, not eval/shell strings supplied by a caller.
 * These results cover only the enumerated programmatic checks. Semantic approval
 * and missing detector capabilities are never manufactured by this validator. */
export class SopStageValidator {
  constructor(private readonly artifacts: { read(projectId: string, ref: SopArtifactReference): LoadedSopArtifact;readMany?(projectId:string,refs:readonly SopArtifactReference[]):LoadedSopArtifact[] }) {}
  async validate(context: SopValidatorContext): Promise<SopCodeValidation> {
    const checks: Check[] = [];
    const add = (id: string, passed: boolean | null, reason: string, evidence: string[] = []) => checks.push({ check_id: id, passed, evidence, reason });
    const slots = FIXED_SLOTS[context.stage];
    add("registered_stage", Boolean(slots), "校验器只执行B0至D1已注册固定规则");
    const seen = context.outputs.map(o => o.slot);
    add("unique_output_slots", unique(seen), "每个输出槽位必须唯一");
    for (const slot of [...new Set([...(slots ?? []), ...context.rule.required_output_slots])]) add(`required_slot:${slot}`, seen.includes(slot), `实际CAS输出槽位${slot}必需存在`);
    for (const output of context.outputs) {
      const a = output.artifact;
      const actual = createHash("sha256").update(a.bytes).digest("hex");
      add(`cas_identity:${output.slot}`, a.source_verified && a.project_id === context.project_id && a.ref.sha256 === actual && a.bytes.length > 0, "核验实际bytes、SHA、所属项目与可信CAS来源", [a.ref.material_id, actual]);
      const mediaKinds: Record<string, string> = { first_frame: "image/", first_panel: "image/", video: "video/", episode: "video/" };
      const mediaKind = mediaKinds[output.slot] ?? (output.slot.startsWith("video:") ? "video/" : /^(first_frame|first_panel):/.test(output.slot) ? "image/" : undefined);
      if (mediaKind) add(`media_type:${output.slot}`, a.mime_type.startsWith(mediaKind), "实际媒体槽位须使用对应CAS类型");
    }
    const source = (slot: string) => context.outputs.find(o => o.slot === slot)?.artifact;
    const json = (slot: string): Record<string, unknown> | undefined => {
      const a = source(slot); if (!a) return undefined;
      try { const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(a.bytes)); if (!object(value)) throw new Error("object required"); add(`json:${slot}`, true, "实际完整UTF-8 JSON对象可解析", [a.ref.material_id]); return value; }
      catch { add(`json:${slot}`, false, "此固定槽位必须为完整合法UTF-8 JSON对象", [a.ref.material_id]); return undefined; }
    };
    let f1Batch:Map<string,{artifact?:LoadedSopArtifact;error?:unknown}>|undefined;
    const refKey=(raw:SopArtifactReference)=>evaluationHash({material_id:raw.material_id,revision:raw.revision,sha256:raw.sha256});
    const readRef = (raw: unknown, label: string): LoadedSopArtifact | undefined => {
      if (!object(raw) || !nonempty(raw.material_id) || !Number.isInteger(raw.revision) || !positive(raw.revision) || typeof raw.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.sha256)) { add(label, false, "引用必须为确切CAS material_id/revision/SHA"); return undefined; }
      try { const cached=f1Batch?.get(refKey(raw as SopArtifactReference));if(cached&&'error' in cached)throw cached.error;const a=cached?.artifact??this.artifacts.read(context.project_id, raw as SopArtifactReference); add(label, true, "实际引用bytes已核验", [a.ref.material_id, a.ref.sha256]); return a; } catch (error) { add(label, false, `CAS引用核验失败：${String(error)}`); return undefined; }
    };
    const sameRef = (a: unknown, b: SopArtifactReference) => object(a) && evaluationHash(a) === evaluationHash(b);
    const segmentId = (d: Record<string, unknown>): string | undefined => nonempty(d.segment_id) && (!d.id || d.id === d.segment_id) ? String(d.segment_id) : !d.segment_id && nonempty(d.id) ? String(d.id) : undefined;
    const checkedParents = new Set<string>();
    const parentOutputs = (stage: string) => {
      const record = (context.parent_stages ?? []).find(p => p.stage === stage);
      const outputs = (context.parent_outputs ?? []).filter(p => p.stage === stage);
      const closed = Boolean(record && record.status === "accepted" && /^[a-f0-9]{64}$/.test(String(record.seal_sha256)) && outputs.every(o => (record.outputs ?? []).some(p => p.slot === o.slot && sameRef(p.artifact, o.artifact.ref))));
      if (!checkedParents.has(stage)) { add(`parent:${stage}:accepted_versions`, record ? closed : null, "仅使用当前父阶段accepted且输出版本/槽位与正式record一致的CAS产物"); checkedParents.add(stage); }
      return closed ? outputs : [];
    };
    const plannedSegments = () => {
      const p = parentOutputs("P1").find(p => p.slot === "segments");
      if (!p) { add("scope:P1_segments", null, "缺少当前accepted P1段清单，不能宣称整集或多段覆盖"); return undefined; }
      try { const values = list(JSON.parse(p.artifact.bytes.toString("utf8")).segments); const valid = values.length > 0 && values.every(s => Boolean(segmentId(s)) && positive(s.duration_sec)) && unique(values.map(segmentId)); add("scope:P1_segments", valid, "覆盖单位是P1明确的全部唯一段ID，不能以一个片段代表整集"); return valid ? values : undefined; }
      catch { add("scope:P1_segments", false, "accepted P1段清单实际JSON无法解析"); return undefined; }
    };
    const approvedV1Videos = (scope: Record<string, unknown>[] | undefined) => {
      const outputs = parentOutputs("V1"); const videos = new Map<string, LoadedSopArtifact>();
      for (const p of outputs.filter(p => p.slot === "segment_contract" || p.slot.startsWith("segment_contract:"))) {
        try { const d = JSON.parse(p.artifact.bytes.toString("utf8")) as Record<string, unknown>; const id = segmentId(d); const slot = p.slot === "segment_contract" ? "video" : `video:${p.slot.slice("segment_contract:".length)}`; const video = outputs.find(o => o.slot === slot)?.artifact;
          if (!id || !video || d.video_sha256 !== video.ref.sha256 || videos.has(id) || (p.slot !== "segment_contract" && id !== p.slot.slice("segment_contract:".length))) { add(`scope:V1_contract:${p.slot}`, false, "V1正式合同必须唯一绑定确切段ID、媒体输出及SHA"); continue; }
          videos.set(id, video);
        } catch { add(`scope:V1_contract:${p.slot}`, false, "V1正式合同JSON无法解析"); }
      }
      const mediaCount = outputs.filter(p => p.slot === "video" || p.slot.startsWith("video:")).length;
      add("scope:V1_complete", scope ? videos.size === scope.length && mediaCount === videos.size && scope.every(s => videos.has(segmentId(s)!)) : null, "V1必须逐段正式覆盖P1全部ID，且每个媒体都具有对应合同");
      return videos;
    };
    const dialogue = (entry: Record<string, unknown>, label: string) => {
      const events = list(entry.dialogue);
      if (!Array.isArray(entry.dialogue)) { add(`${label}:dialogue`, false, "片段需显式对白事件数组（无对白为[]）"); return; }
      const speakers = Array.isArray(entry.speakers) ? entry.speakers : [];
      add(`${label}:speakers`, speakers.length <= 3 && unique(speakers) && speakers.every(nonempty), "每段最多三个唯一说话人");
      add(`${label}:time_windows`, events.length === entry.dialogue.length && events.every((e, i) => nonempty(e.speaker) && speakers.includes(e.speaker) && nonempty(e.text) && ["dialogue", "vo"].includes(String(e.mode)) && typeof e.start_sec === "number" && e.start_sec >= 0 && positive(e.end_sec) && Number(e.end_sec) > Number(e.start_sec) && Number(e.end_sec) <= Number(entry.duration_sec) && (i === 0 || Number(events[i - 1]!.start_sec) <= e.start_sec)), "每句说话人、模式、文本及时间窗合法并按时间排序");
    };
    const assetDecode = async (a: LoadedSopArtifact, label: string, voice: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "acp-sop-asset-")); const path = join(dir, "asset.media"); writeFileSync(path, a.bytes);
      try { const p = await ffprobe(path); await ffmpeg(["-v", "error", "-xerror", "-i", path, "-map", "0", "-f", "null", "-"], { timeoutMs: 120000 }); add(label, p.playable && (voice ? p.kind === "audio" && positive(p.duration_sec) && positive(p.channels) : positive(p.width) && positive(p.height)), "实际资产完整解码，描述JSON或损坏图片/音频不能作为正式资产", [a.ref.material_id, a.ref.sha256]); }
      catch (error) { add(label, /ENOENT|not found|timeout/i.test(String(error)) ? null : false, `实际资产解码失败或工具不可用：${String(error)}`); }
      finally { const target = resolve(dir); if (target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith("acp-sop-asset-")) rmSync(target, { recursive: true, force: true }); }
    };
    const decode = async (slot: string, contract: Record<string, unknown> | undefined) => {
      const a = source(slot); if (!a) return;
      const dir = mkdtempSync(join(tmpdir(), "acp-sop-decode-")); const path = join(dir, "source.media"); writeFileSync(path, a.bytes);
      try {
        const probe = await ffprobe(path);
        await ffmpeg(["-v", "error", "-xerror", "-i", path, "-map", "0", "-f", "null", "-"], { timeoutMs: 120000 });
        add(`${slot}:full_decode`, probe.playable && probe.kind === "video" && positive(probe.duration_sec), "实际完整媒体解码，非仅文件存在或首帧探测", [a.ref.material_id, a.ref.sha256]);
        const expected = object(contract?.delivery) ? contract!.delivery as Record<string, unknown> : undefined;
        if (!expected) { add(`${slot}:locked_geometry`, null, "缺少delivery输出宽高/FPS冻结规格，不能猜测"); return; }
        add(`${slot}:locked_geometry`, positive(expected.output_width) && positive(expected.output_height) && positive(expected.fps) && probe.width === expected.output_width && probe.height === expected.output_height && probe.fps !== null && Math.abs(probe.fps - Number(expected.fps)) <= 0.01, "实际输出宽高/FPS与冻结合同精确核对", [a.ref.material_id]);
        if (positive(contract?.duration_sec)) add(`${slot}:locked_duration`, probe.duration_sec !== null && Math.abs(probe.duration_sec - Number(contract!.duration_sec)) <= 1 / Number(expected.fps) + 0.01, "实际片段时长与冻结合同核对，不能用短片重复充当长段", [a.ref.material_id]);
        if (contract?.audio_mode === "h3_native" || contract?.audio_mode === "original_audio") add(`${slot}:native_audio_present`, Boolean(probe.channels), "原生音画/原音路线必须有实际音轨");
        if(context.stage==='V1'||context.stage==='E1'){
          if(!positive(contract?.duration_sec)||!positive(expected.fps)||!['h3_native','original_audio','silent','has_audio'].includes(String(contract?.audio_mode)))add(`${slot}:av_audio:frozen_spec`,null,'缺少冻结音轨模式/时长/FPS，不能猜测全轨技术目标');
          else try{
            const report=await probeSopAvAudioArtifact(a,{stage:context.stage,audio_mode:contract!.audio_mode as SopAvAudioExpected['audio_mode'],duration_sec:Number(contract!.duration_sec),fps:Number(expected.fps)});
            for(const c of report.checks)add(`${slot}:av_audio:${c.check_id}`,c.passed,'实际全轨原率/声道s16le PCM技术检查；非试听、台词、声线或口型证据',[c.evidence]);
          }catch(error){add(`${slot}:av_audio:full_probe`,/ENOENT|EACCES|ETIMEDOUT|timeout|not found|CAPACITY_EXCEEDED_NO_TRUNCATION/i.test(String(error))?null:false,'全音轨技术检测失败或工具/容量不可用；不截断或伪通过',[String(error)]);}
        }
        if (expected.resize_policy === "stretch") add(`${slot}:no_stretch`, false, "禁止拉伸改变人物几何");
      } catch (error) { add(`${slot}:full_decode`, /ENOENT|not found|timeout/i.test(String(error)) ? null : false, `完整解码失败或工具不可用：${String(error)}`); }
      finally { const target = resolve(dir); if (target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith("acp-sop-decode-")) rmSync(target, { recursive: true, force: true }); }
    };
    switch (context.stage) {
      case "B0": { const d = json("baseline"); if (!d) break;
        add("baseline:exact_frozen_reference", source("baseline")?.ref.sha256 === context.plan.baseline.sha256 && source("baseline")?.ref.material_id === context.plan.baseline.material_id, "B0输出必须是计划冻结的真实基线");
        const baseline = DramaSopBaseline.safeParse(d);
        add("baseline:registered_schema", baseline.success, "必须使用已实现的drama-sop-baseline-v1契约，不以自报LOCKED或未实现版本替代");
        const historical=isTrustedAcceptedParentRevalidation(context);
        if(!historical)add('baseline:structured_visual_contract',baseline.success&&StructuredProductionBible.safeParse(baseline.data.production_bible).success,'新B0必须提供确定gender/age/state traits及无剧情结构化visual_style；仅可信服务已验实的accepted父seal允许历史合同回读');
        if (baseline.success) add("baseline:actual_locked_identity", baseline.data.project_id === context.project_id && baseline.data.project_baseline.locked && baseline.data.project_baseline.baseline_id === context.plan.baseline_id && evaluationHash(baseline.data.project_baseline) === context.plan.baseline_sha256 && baseline.data.production_bible.project_id === context.project_id, "实际项目锁定基线ID、摘要及Bible项目与冻结计划一致"); break; }
      case "T1": { const a = source("script"); if (!a) break; try { const text = new TextDecoder("utf-8", { fatal: true }).decode(a.bytes); add("script:complete_utf8", text.trim().length > 0 && !text.includes("\u0000"), "读取完整剧本UTF-8正文；叙事与可表演性由双审判断", [a.ref.material_id]); } catch { add("script:complete_utf8", false, "剧本不是有效UTF-8正文"); } break; }
      case "P1": {
        const d = json("segments"); if (!d) break;
        if (d.schema === "drama-sop-segments-v1") add("segments:registered_schema", SopSegmentsDocument.safeParse(d).success, "声明新producer契约的实际规划必须通过已注册严格Schema");
        const segments = list(d.segments);
        add("segments:unique_ids", segments.length > 0 && segments.every(s => nonempty(s.id) && positive(s.duration_sec)) && unique(segments.map(s => s.id)), "片段ID唯一且时长明确");
        for (const [i, s] of segments.entries()) { dialogue(s, `segment:${i}`); add(`segment:${i}:states`, Array.isArray(s.characters) && object(s.character_states) && s.characters.every(id => nonempty(id) && nonempty((s.character_states as Record<string, unknown>)[String(id)])), "逐角色明确状态，不在规划阶段要求尚不存在的图片SHA"); }
        if ((context.parent_outputs ?? []).some(p => p.stage === "B0") || (context.parent_stages ?? []).some(p => p.stage === "B0")) {
          const parent = parentOutputs("B0").find(p => p.slot === "baseline");
          add("segments:accepted_B0_required", Boolean(parent), "实际生产必须有当前accepted B0基线，不允许以无parent兼容路径绕过");
          if (parent) {
            const actual = readRef(parent.artifact.ref, "segments:B0_actual_CAS");
            add("segments:B0_exact_bytes", Boolean(actual && sameRef(actual.ref, parent.artifact.ref) && actual.bytes.equals(parent.artifact.bytes) && actual.source_verified && actual.project_id === context.project_id && createHash("sha256").update(actual.bytes).digest("hex") === actual.ref.sha256), "角色目录只从accepted B0实际CAS基线读取");
            try {
              const baseline = DramaSopBaseline.safeParse(JSON.parse(actual?.bytes.toString("utf8") ?? "null"));
              const valid = baseline.success && baseline.data.project_id === context.project_id && sameRef(parent.artifact.ref, context.plan.baseline) && baseline.data.project_baseline.baseline_id === context.plan.baseline_id && evaluationHash(baseline.data.project_baseline) === context.plan.baseline_sha256;
              add("segments:B0_locked_identity", valid, "必须是本计划确切冻结基线和已注册Bible，不接受外来角色目录");
              if (valid && baseline.success) {
                const names = baseline.data.production_bible.characters.map(c => c.name);
                const planned = [...new Set(segments.flatMap(s => Array.isArray(s.characters) ? s.characters : []))];
                add("segments:exact_baseline_characters", names.every(nonempty) && unique(names) && planned.length === names.length && names.every(name => planned.includes(name)), "全部段角色并集必须精确覆盖Bible.characters[].name；不猜测中英文别名、不增删角色");
                for (const [i, s] of segments.entries()) add(`segment:${i}:baseline_character_mapping`, Array.isArray(s.characters) && unique(s.characters) && s.characters.every(id => names.includes(String(id))) && object(s.character_states) && Object.keys(s.character_states).length === s.characters.length && Object.keys(s.character_states).every(id => (s.characters as unknown[]).includes(id)) && Array.isArray(s.speakers) && s.speakers.every(id => names.includes(String(id))), "角色、状态键和说话人使用锁定名字的精确ID；场景不从自然语言基线推断");
              }
            } catch { add("segments:B0_locked_identity", false, "accepted B0实际基线无法解析"); }
          }
        }
        break;
      }
      case "A1": {
        const d = json("assets"); if (!d) break; const bindings = list(d.bindings);
        add("assets:unique_bindings", bindings.length > 0 && bindings.every(b => nonempty(b.logical_id) && ["character", "scene", "prop", "voice"].includes(String(b.kind))) && unique(bindings.map(b => [b.kind, b.logical_id, b.state_id ?? null])), "每个逻辑资产/状态只能绑定一个正式版本");
        if ((context.parent_outputs ?? []).some(p => p.stage === "P1") || (context.parent_stages ?? []).some(p => p.stage === "P1")) {
          const parent = parentOutputs("P1").find(p => p.slot === "segments");
          add("assets:accepted_P1_required", Boolean(parent), "实际资产阶段必须读取当前accepted P1全部段");
          if (parent) {
            const actual = readRef(parent.artifact.ref, "assets:P1_actual_CAS");
            add("assets:P1_exact_bytes", Boolean(actual && sameRef(actual.ref, parent.artifact.ref) && actual.bytes.equals(parent.artifact.bytes) && actual.source_verified && actual.project_id === context.project_id && createHash("sha256").update(actual.bytes).digest("hex") === actual.ref.sha256), "资产范围从accepted P1实际CAS冻结版本派生");
            try {
              const segments = list(JSON.parse(actual?.bytes.toString("utf8") ?? "null").segments);
              const valid = segments.length > 0 && segments.every(s => Array.isArray(s.characters) && s.characters.length > 0 && unique(s.characters) && s.characters.every(nonempty) && object(s.character_states) && Object.keys(s.character_states).length === s.characters.length && s.characters.every(id => nonempty((s.character_states as Record<string, unknown>)[String(id)])) && Array.isArray(s.speakers) && s.speakers.every(nonempty) && nonempty(s.scene_id));
              add("assets:P1_asset_requirements", valid, "P1须明确全部角色/状态、场景与说话人ID，不能猜测遗漏需求");
              if (valid) {
                const key = (kind: unknown, id: unknown, state: unknown = null) => JSON.stringify([kind, id, state ?? null]);
                const required = new Set<string>();
                for (const s of segments) { for (const id of s.characters as string[]) required.add(key("character", id, (s.character_states as Record<string, unknown>)[id])); required.add(key("scene", s.scene_id)); for (const id of s.speakers as string[]) required.add(key("voice", id)); }
                const actualKeys = bindings.filter(b => ["character", "scene", "voice"].includes(String(b.kind))).map(b => key(b.kind, b.logical_id, b.state_id));
                add("assets:exact_P1_coverage", actualKeys.length === required.size && unique(actualKeys) && actualKeys.every(k => required.has(k)) && [...required].every(k => actualKeys.includes(k)), "角色状态、场景、说话人音色逐项精确覆盖P1，不允许缺项、错状态或外来资产；道具保持现有独立约束", [...required]);
              }
            } catch { add("assets:P1_asset_requirements", false, "accepted P1实际CAS段规划无法解析"); }
          }
        }
        for (const [i, b] of bindings.entries()) { const a = readRef(b.artifact, `asset:${i}:actual_reference`); if (a) { add(`asset:${i}:media_kind`, a.mime_type.startsWith(b.kind === "voice" ? "audio/" : "image/"), "角色/场景/道具必须真实图片，音色必须真实音频，不能仅绑定描述JSON"); await assetDecode(a, `asset:${i}:full_decode`, b.kind === "voice");
          if(b.kind==='voice')try{const measured=await probeA1AudioArtifact(a);for(const c of audioTechnicalChecks(measured))add(`asset:${i}:audio:${c.check_id}`,c.passed,'原音全量程序校验，信号指标不替代实际听音',[c.evidence]);}catch(error){add(`asset:${i}:audio:technical`,false,'原音程序校验失败',[String(error)]);}
        } }
        break;
      }
      case "S1": {
        const d = json("storyboard"); if (!d) break;
        const scope = context.parent_outputs.some(p => p.stage === "P1") ? plannedSegments() : undefined;
        const multi = Boolean(scope && scope.length > 1);
        const boards = multi ? list(d.storyboards) : [d];
        if (multi) add("storyboard:complete_P1_scope", boards.length === scope!.length && unique(boards.map(segmentId)) && scope!.every(p => boards.some(b => segmentId(b) === segmentId(p))), "多段故事板必须完整覆盖accepted P1全部唯一段ID，顶层单段不能代表整集");
        for (const [index, board] of boards.entries()) {
          const panels = list(board.panels), label = multi ? `storyboard:${segmentId(board) ?? index}` : "storyboard";
          add(`${label}:panels`, panels.length > 0 && panels.every((p, i) => p.index === i + 1 && Array.isArray(p.characters) && object(p.character_states) && Array.isArray(p.speakers) && p.characters.every(id => nonempty((p.character_states as Record<string, unknown>)[String(id)])) && p.speakers.every(id => (p.characters as unknown[]).includes(id))), "逐格顺序、可见角色、状态和开口者结构完整");
          const img = readRef(board.image, `${label}:actual_image`);
          if (img) {
            const split = detectSplitScreenSeam(img.bytes);
            if (!split.skipped) add(`${label}:no_split_screen`, !split.split, "故事板必须为单一连续全画幅机位，禁止上下/左右分屏或多格拼贴", [split.reason, `score=${split.score}`, `coverage=${split.span_coverage}`]);
          }
        }
        break;
      }
      case "F1": {
        const scope = context.parent_outputs.some(p => p.stage === "P1") ? plannedSegments() : undefined;
        const multi = Boolean(scope && scope.length > 1);
        const expected = multi ? scope!.map((s, i) => ({ id: segmentId(s)!, frame: i ? `first_frame:${segmentId(s)}` : "first_frame", panel: i ? `first_panel:${segmentId(s)}` : "first_panel" })) : [{ id: scope?.[0] ? segmentId(scope[0])! : "single", frame: "first_frame", panel: "first_panel" }];
        if (multi) {
          const actual = context.outputs.filter(o => /^(first_frame|first_panel)(:|$)/.test(o.slot));
          add("first_frame:complete_P1_scope", actual.length === expected.length * 2 && expected.every(e => source(e.frame) && source(e.panel)), "每个P1段需要对应首帧和首格输出，禁止漏段/外来段槽位");
          parentOutputs("S1");
        }
        if(this.artifacts.readMany){
          const refs:SopArtifactReference[]=[];
          // Collect exactly the references reached by the existing synchronous
          // F1 branch. This prefetch emits no checks and preserves their order.
          try{
            const storyboard=context.parent_outputs.find(p=>p.stage==='S1'&&p.slot==='storyboard')?.artifact;
            const container=storyboard?JSON.parse(storyboard.bytes.toString('utf8')):undefined;
            for(const entry of expected){
              const document=Array.isArray(container?.storyboards)?list(container.storyboards).find(b=>segmentId(b)===entry.id):container;
              const first=list(document?.panels)[0];
              if(!first||!normalizeSopPanelRegion(first)||!source(entry.frame)||!source(entry.panel))continue;
              for(const raw of [first.artifact,document.image])if(object(raw)&&nonempty(raw.material_id)&&Number.isInteger(raw.revision)&&positive(raw.revision)&&typeof raw.sha256==='string'&&/^[a-f0-9]{64}$/.test(raw.sha256))refs.push({material_id:String(raw.material_id),revision:Number(raw.revision),sha256:raw.sha256});
            }
          }catch{/* Existing per-segment checks retain malformed-source errors. */}
          if(refs.length){
            f1Batch=new Map();
            try{
              const loaded=this.artifacts.readMany(context.project_id,refs);
              if(!Array.isArray(loaded)||loaded.length!==refs.length)throw Error('SOP_F1_BATCH_REFERENCE_COUNT_OR_ASYNC_INVALID');
              for(const [i,a]of loaded.entries())if(!a||!a.source_verified||a.project_id!==context.project_id||refKey(a.ref)!==refKey(refs[i]!)||createHash('sha256').update(a.bytes).digest('hex')!==refs[i]!.sha256)throw Error('SOP_F1_BATCH_REFERENCE_IDENTITY_INVALID');
              refs.forEach((ref,i)=>{f1Batch!.set(refKey(ref),{artifact:loaded[i]!});});
            }catch(error){refs.forEach(ref=>{f1Batch!.set(refKey(ref),{error});});}
          }
        }
        for (const entry of expected) {
        const frame = source(entry.frame), panel = source(entry.panel);
        if (frame && panel) add("first_frame:exact_first_panel", frame.ref.sha256 === panel.ref.sha256 && frame.bytes.equals(panel.bytes), "实际首帧bytes与已导出第一格完全同源", [frame.ref.material_id, panel.ref.material_id]);
        const storyboard = context.parent_outputs.find(p => p.stage === "S1" && p.slot === "storyboard")?.artifact;
        let board: LoadedSopArtifact | undefined, region: SopPanelRegion | undefined;
        try {
          const container = storyboard ? JSON.parse(storyboard.bytes.toString("utf8")) as Record<string, unknown> : undefined;
          const document = Array.isArray(container?.storyboards) ? list(container.storyboards).find(b => segmentId(b) === entry.id) : container;
          const first = list(document?.panels)[0];
          region = first ? normalizeSopPanelRegion(first) : undefined;
          if (first && (first.region !== undefined || first.source_region !== undefined)) add("first_panel:region_format", Boolean(region), "冻结区域须为一致的合法整数矩形，非法或冲突格式不能通过");
          if (!first || !region || !frame || !panel) throw new Error("missing first-panel region");
          const declared = readRef(first.artifact, "first_panel:S1_export_binding");
          const planning = context.parent_outputs.find(p => p.stage === "P1" && p.slot === "segments")?.artifact;
          const exportSource = declared && storyboard && planning ? {project_id:context.project_id,sop_run_id:context.run_id,segment_id:entry.id,accepted_panel_ref:declared.ref,storyboard_ref:storyboard.ref,planning_ref:planning.ref,region} : undefined;
          const exact = Boolean(declared && sameRef(declared.ref, panel.ref) && sameRef(declared.ref, frame.ref));
          const trusted = Boolean(exportSource && isTrustedF1Export(panel,exportSource) && isTrustedF1Export(frame,exportSource));
          add("first_panel:registered_export", exact || trusted, "first_panel和first_frame须精确引用S1第一格，或具有实际owned导出与冻结P1/S1来源证明");
          board = readRef(document!.image, "first_panel:actual_storyboard");
        } catch { add("first_panel:source_region", null, "S1尚无第一格实际裁切区域与导出绑定，两个相同任意图片不能通过"); }
        if (board && region && frame && panel) {
          const values = [region.x, region.y, region.width, region.height];
          const valid = values.every(Number.isInteger) && Number(region.x) >= 0 && Number(region.y) >= 0 && Number(region.width) > 0 && Number(region.height) > 0;
          add("first_panel:valid_region", valid, "第一格裁切区域必须为合法整数像素矩形");
          if (valid) {
            try {
              add("first_panel:pixel_derivation", verifyF1PixelDerivation(board.bytes,panel.bytes,board.mime_type,panel.mime_type,region), "实际RGBA像素必须来自S1冻结故事板第一格原区域，重编码可不同但像素不可漂移", [board.ref.material_id, panel.ref.material_id]);
            } catch (error) { add("first_panel:pixel_derivation", /ENOENT|EACCES|UNAVAILABLE|not found|timeout|ETIMEDOUT/i.test(String(error)) ? null : false, `实际像素派生验证未通过：${String(error)}`); }
          }
        }
        }
        break;
      }
      case "R1": {
        const document = json("render_contract"); if (!document) break;
        const scope = context.parent_outputs.some(p => p.stage === "P1") ? plannedSegments() : undefined;
        const multi = Boolean(scope && scope.length > 1);
        const segments = multi ? list(document.segments) : [document];
        // R1 has no await in this branch. Share only this synchronous reference
        // read, retaining the original objects and subsequent check ordering.
        if(this.artifacts.readMany){
          const refs:SopArtifactReference[]=[];
          for(const d of segments)for(const r of [...list(d.ref_images),...list(d.ref_audios)]){
            const raw=r.artifact;if(object(raw)&&nonempty(raw.material_id)&&Number.isInteger(raw.revision)&&positive(raw.revision)&&typeof raw.sha256==='string'&&/^[a-f0-9]{64}$/.test(raw.sha256))refs.push({material_id:String(raw.material_id),revision:Number(raw.revision),sha256:raw.sha256});
          }
          if(refs.length){
            f1Batch=new Map();
            try{
              const loaded=this.artifacts.readMany(context.project_id,refs);
              if(!Array.isArray(loaded)||loaded.length!==refs.length)throw Error('SOP_R1_BATCH_REFERENCE_COUNT_OR_ASYNC_INVALID');
              for(const [i,a]of loaded.entries())if(!a||!a.source_verified||a.project_id!==context.project_id||refKey(a.ref)!==refKey(refs[i]!)||createHash('sha256').update(a.bytes).digest('hex')!==refs[i]!.sha256)throw Error('SOP_R1_BATCH_REFERENCE_IDENTITY_INVALID');
              refs.forEach((ref,i)=>{f1Batch!.set(refKey(ref),{artifact:loaded[i]!});});
            }catch(error){refs.forEach(ref=>{f1Batch!.set(refKey(ref),{error});});}
          }
        }
        if (multi) {
          add("render:complete_P1_scope", segments.length === scope!.length && unique(segments.map(segmentId)) && scope!.every(p => segments.some(s => segmentId(s) === segmentId(p))), "R1必须逐段覆盖accepted P1全部唯一ID，不接受单段顶层虚授全剧");
          parentOutputs("F1"); parentOutputs("S1"); parentOutputs("A1");
        }
        for (const d of segments) {
        const index = multi ? scope!.findIndex(p => segmentId(p) === segmentId(d)) : 0;
        const frameSlot = index > 0 ? `first_frame:${segmentId(d)}` : "first_frame";
        if (multi) {
          const planned = scope![index];
          for (const field of ["duration_sec", "dialogue", "speakers", "characters", "character_states", "scene_id", "delivery", "audio_mode"]) add(`render:${segmentId(d)}:P1_field:${field}`, Boolean(planned && Object.hasOwn(planned, field) && Object.hasOwn(d, field) && evaluationHash(planned[field]) === evaluationHash(d[field])), "逐段合同继承P1冻结执行规格及人物/场景，不能跨段混用");
        }
        add("render:prompt", nonempty(d.prompt) && Array.isArray(d.ref_images) && Array.isArray(d.ref_audios), "最终提示词及显式参考槽位齐全");
        const images = list(d.ref_images), audios = list(d.ref_audios); [...images, ...audios].forEach((r, i) => readRef(r.artifact, `render:reference:${i}`));
        dialogue(d, "render"); const first = context.parent_outputs.find(p => p.stage === "F1" && p.slot === frameSlot)?.artifact;
        add("render:first_panel", Boolean(first && d.first_frame_sha256 === first.ref.sha256 && d.first_frame_sha256 === d.first_panel_sha256), "渲染首帧必须是F1真实冻结首帧，不能自填两个相同假摘要");
        if (multi) add(`render:${segmentId(d)}:exact_first_frame`, Boolean(first && sameRef(d.first_frame, first.ref)), "多段渲染合同首帧必须引用对应accepted F1确切material/revision/SHA，不能跨段或用CAS别名");
        // Reference roles need a typed mapping to frozen assets. Mere existence
        // of some files cannot establish which actor/state/audio slot is used.
        const structural = images.length > 0 && images.every(r => ["storyboard", "character", "scene"].includes(String(r.kind)) && object(r.artifact)) && audios.every(r => r.kind === "voice" && nonempty(r.logical_id) && object(r.artifact)) && Array.isArray(d.characters) && object(d.character_states) && nonempty(d.scene_id);
        const assetDocument = context.parent_outputs.find(p => p.stage === "A1" && p.slot === "assets")?.artifact;
        const boardDocument = context.parent_outputs.find(p => p.stage === "S1" && p.slot === "storyboard")?.artifact;
        if (!structural || !assetDocument || !boardDocument) add("render:reference_role_mapping", null, "角色/状态/场景/音色到冻结A1/S1版本的完整映射尚不可验证，不能以空参考或自填通过替代");
        else try {
          const bindings = list(JSON.parse(assetDocument.bytes.toString("utf8")).bindings); const container = JSON.parse(boardDocument.bytes.toString("utf8")) as Record<string, unknown>; const board = multi ? list(container.storyboards).find(b => segmentId(b) === segmentId(d)) : container;
          const same = (a: unknown, b: unknown) => object(a) && object(b) && evaluationHash(a) === evaluationHash(b);
          const actorMatch = (d.characters as unknown[]).every(id => images.some(r => r.kind === "character" && r.logical_id === id && r.state_id === (d.character_states as Record<string, unknown>)[String(id)] && bindings.some(b => b.kind === "character" && b.logical_id === id && b.state_id === r.state_id && same(b.artifact, r.artifact))));
          const sceneMatch = images.some(r => r.kind === "scene" && r.logical_id === d.scene_id && bindings.some(b => b.kind === "scene" && b.logical_id === d.scene_id && same(b.artifact, r.artifact)));
          const boardMatch = images.some(r => r.kind === "storyboard" && same(r.artifact, board?.image));
          const speakers = Array.isArray(d.speakers) ? d.speakers : [];
          const voiceMatch = audios.length === speakers.length && unique(audios.map(r => r.logical_id)) && speakers.every(id => audios.some(r => r.logical_id === id && bindings.some(b => b.kind === "voice" && b.logical_id === id && same(b.artifact, r.artifact))));
          const noForeign = !multi || images.every(r => r.kind === "storyboard" ? same(r.artifact, board?.image) : r.kind === "character" ? (d.characters as unknown[]).includes(r.logical_id) && r.state_id === (d.character_states as Record<string, unknown>)[String(r.logical_id)] && bindings.some(b => b.kind === r.kind && b.logical_id === r.logical_id && b.state_id === r.state_id && same(b.artifact, r.artifact)) : r.kind === "scene" && r.logical_id === d.scene_id && bindings.some(b => b.kind === "scene" && b.logical_id === r.logical_id && same(b.artifact, r.artifact)));
          add("render:reference_role_mapping", actorMatch && sceneMatch && boardMatch && voiceMatch && noForeign, "逐角色/状态、场景、故事板及说话人音色与冻结版本一一映射，额外外来参考不能混入");
        } catch { add("render:reference_role_mapping", null, "冻结A1/S1映射文档无法读取，不能猜测参考绑定"); }
        }
        break;
      }
      case "V1": {
        const scope = plannedSegments(), renders = parentOutputs("R1").filter(o => o.slot === "render_contract" || o.slot.startsWith("render_contract:"));
        const covered = new Set<string>(), decoded = new Set<string>();
        const contracts = context.outputs.filter(o => o.slot === "segment_contract" || o.slot.startsWith("segment_contract:"));
        for (const output of contracts) {
          const d = json(output.slot); const videoSlot = output.slot === "segment_contract" ? "video" : `video:${output.slot.slice("segment_contract:".length)}`;
          if (!d) { await decode(videoSlot, undefined); decoded.add(videoSlot); continue; }
          const id = segmentId(d), planned = scope?.find(s => segmentId(s) === id);
          add(`${output.slot}:planned_segment_id`, scope ? Boolean(id && planned && !covered.has(id) && (output.slot === "segment_contract" || id === output.slot.slice("segment_contract:".length))) : null, "每个实际片段合同必须唯一覆盖P1冻结段ID");
          if (id) covered.add(id);
          dialogue(d, output.slot);
          const video = source(videoSlot);
          add(`${videoSlot}:exact_contract_binding`, Boolean(video && video.ref.sha256 === d.video_sha256), "逐段合同绑定实际媒体输出SHA，不按总产物替代其它段");
          const render = renders.find(r => sameRef(d.render_contract, r.artifact.ref));
          add(`${output.slot}:accepted_render_reference`, renders.length ? Boolean(render) : null, "片段合同必须引用当前accepted R1确切material/revision/SHA，任意同项目合同无效");
          if (render) try {
            const rd = JSON.parse(render.artifact.bytes.toString("utf8")) as Record<string, unknown>;
            const rr = Array.isArray(rd.segments) ? list(rd.segments).find(s => segmentId(s) === id) : segmentId(rd) === id ? rd : undefined;
            add(`${output.slot}:render_segment_scope`, Boolean(rr), "R1合同必须明确包含此确切段ID，单段合同不能虚授所有段");
            if (rr) for (const field of ["duration_sec", "dialogue", "speakers", "character_states", "delivery", "ref_images", "ref_audios", "audio_mode"]) add(`${output.slot}:render_field:${field}`, Object.hasOwn(rr, field) && Object.hasOwn(d, field) && evaluationHash(rr[field]) === evaluationHash(d[field]), "时长、对白、参考及执行规格继承R1冻结内容，不能另造相同标记");
          } catch { add(`${output.slot}:render_segment_scope`, false, "R1实际合同JSON无法解析"); }
          if (planned) for (const field of ["duration_sec", "dialogue", "speakers", "character_states"]) add(`${output.slot}:P1_field:${field}`, Object.hasOwn(planned, field) && Object.hasOwn(d, field) && evaluationHash(planned[field]) === evaluationHash(d[field]), "逐段时长、逐句台词/角色/状态继承P1正式规划");
          await decode(videoSlot, d); decoded.add(videoSlot);
        }
        // All output videos are decoded, including an unpaired extra that must
        // fail scope checks; no second/last segment may escape technical checks.
        const videos = context.outputs.filter(o => o.slot === "video" || o.slot.startsWith("video:"));
        for (const video of videos) if (!decoded.has(video.slot)) { add(`${video.slot}:contract_required`, false, "每个媒体输出必须有对应逐段合同"); await decode(video.slot, undefined); }
        add("video:complete_P1_scope", scope ? covered.size === scope.length && videos.length === scope.length && scope.every(s => covered.has(segmentId(s)!)) : null, "V1必须覆盖P1全部段，每段均有实际媒体、合同及完整技术检查");
        break;
      }
      case "C1": {
        const d = json("boundary_contract"); if (!d) break; const scope = plannedSegments(), videos = approvedV1Videos(scope);
        const boundaries = Array.isArray(d.boundaries) ? list(d.boundaries) : [d]; const pairs = new Set<string>();
        for (const [i, boundary] of boundaries.entries()) {
          const left = readRef(boundary.left, `boundary:${i}:left`), right = readRef(boundary.right, `boundary:${i}:right`);
          const leftId = [...videos.entries()].find(([, a]) => left && sameRef(left.ref, a.ref))?.[0], rightId = [...videos.entries()].find(([, a]) => right && sameRef(right.ref, a.ref))?.[0];
          const index = scope?.findIndex(s => segmentId(s) === leftId) ?? -1;
          add(`boundary:${i}:accepted_adjacent_V1_versions`, scope && videos.size === scope.length ? Boolean(leftId && rightId && index >= 0 && segmentId(scope[index + 1] ?? {}) === rightId) : null, "边界必须使用当前accepted V1相邻段的确切CAS版本，不能用同SHA其它未审别名");
          if (leftId && rightId) pairs.add(JSON.stringify([leftId, rightId]));
          const leftDuration=scope?.find(s=>segmentId(s)===leftId)?.duration_sec,rightDuration=scope?.find(s=>segmentId(s)===rightId)?.duration_sec;
          add(`boundary:${i}:time_window`, typeof boundary.left_end_sec === 'number' && Number.isFinite(boundary.left_end_sec) && typeof boundary.right_start_sec === 'number' && Number.isFinite(boundary.right_start_sec) && typeof leftDuration === 'number' && typeof rightDuration === 'number' && boundary.left_end_sec >= 0 && boundary.left_end_sec <= leftDuration && boundary.right_start_sec >= 0 && boundary.right_start_sec <= rightDuration, '切点时码必须有限并落在对应accepted V1冻结片段时长内');
          add(`boundary:${i}:concat_window`, boundary.left_end_sec===leftDuration&&boundary.right_start_sec===0,'当前注册整集装配采用完整片段拼接，左侧必须为冻结结尾、右侧必须从0开始，不能声明未执行的裁切');
        }
        add("boundary:complete_adjacent_scope", scope ? boundaries.length === Math.max(0, scope.length - 1) && pairs.size === boundaries.length && scope.slice(0, -1).every((s, i) => pairs.has(JSON.stringify([segmentId(s), segmentId(scope[i + 1]!)]))) : null, "多段必须覆盖P1全部相邻切点，单个边界不能代表整集");
        break;
      }
      case "E1": {
        const d = json("episode_contract"); const scope = plannedSegments(), videos = approvedV1Videos(scope); parentOutputs("C1");
        let target:EpisodeSpec|undefined;
        const contractArtifact=source('episode_contract'),episodeArtifact=source('episode'),planningArtifact=context.parent_outputs.find(p=>p.stage==='P1'&&p.slot==='segments')?.artifact;
        if(d&&scope&&contractArtifact&&episodeArtifact&&planningArtifact){
          target=trustedEpisodeSpec(contractArtifact,{project_id:context.project_id,run_id:context.run_id,planning_ref:planningArtifact.ref,episode_ref:episodeArtifact.ref});
          const owned=Boolean(target);
          if(!target)try{
            const frozenContract=context.parent_outputs.find(p=>p.stage==='V1'&&p.slot==='segment_contract')?.artifact;
            const frozen=frozenContract?JSON.parse(frozenContract.bytes.toString('utf8')):undefined,geometry=object(scope[0]?.delivery)?scope[0]!.delivery:frozen?.delivery;
            if(!geometry)throw Error('missing independent frozen delivery');
            target=deriveEpisodeSpec(scope as any,{output_width:geometry.output_width,output_height:geometry.output_height,fps:geometry.fps},String(scope[0]?.audio_mode??frozen?.audio_mode));
          }catch{add('episode:frozen_target',null,'缺少actualowned冻结E1目标或acceptedP1/V1无裁切目标，不能采用交付合同自填目标');}
          if(target){
            const geometry=object(d.delivery)?d.delivery:{};
            add('episode:frozen_target',d.duration_sec===target.duration_sec&&geometry.output_width===target.delivery.output_width&&geometry.output_height===target.delivery.output_height&&geometry.fps===target.delivery.fps&&(!owned||d.delivery_frames===target.delivery_frames&&d.audio_mode===target.audio_mode), '交付目标从actualowned冻结graph/profile，或legacy acceptedP1/V1无裁切规格独立派生；合同不能自证60秒');
          }
        }
        if (d) {
          add("episode:exact_contract_binding", source("episode")?.ref.sha256 === d.episode_sha256 && Array.isArray(d.segment_refs) && d.segment_refs.length > 0, "完整整集绑定真实SHA及片段依赖");
          const refs = Array.isArray(d.segment_refs) ? d.segment_refs : [];
          for (const [i, raw] of refs.entries()) {
            const wrapper = object(raw) && Object.hasOwn(raw, "artifact") ? raw : undefined;
            const ref = wrapper ? wrapper.artifact : raw; const a = readRef(ref, `episode:segment:${i}`); const expected = scope?.[i] ? videos.get(segmentId(scope[i]!)!) : undefined;
            add(`episode:segment:${i}:accepted_V1_version`, scope && videos.size === scope.length ? Boolean(a && expected && sameRef(a.ref, expected.ref) && (!wrapper || wrapper.segment_id === segmentId(scope[i]!))) : null, "装配输入必须按P1顺序引用当前accepted V1确切版本，不接受同项目未审视频或CAS别名");
          }
          add("episode:complete_P1_scope", scope ? refs.length === scope.length && unique(refs.map(r => object(r) && object(r.artifact) ? r.artifact : r)) : null, "整集片段引用必须完整覆盖P1全部段且不重复，不能漏戏或重复一个段冒充多个段");
        }
        await decode("episode", target?{...d,delivery:target.delivery,duration_sec:target.duration_sec,audio_mode:target.audio_mode}:d);
        if(target&&episodeArtifact){const dir=mkdtempSync(join(tmpdir(),'acp-sop-episode-count-')),path=join(dir,'episode.mp4');try{writeFileSync(path,episodeArtifact.bytes);const frames=decodedVideoFrames(path),probe=await ffprobe(path);add('episode:exact_decoded_frames',frames===target.delivery_frames,'完整解码帧数须精确等于独立冻结交付目标',[String(frames),String(target.delivery_frames)]);if(target.audio_mode!=='silent')add('episode:original_audio_present',Boolean(probe.channels),'冻结原生/原音装配须保留真实音轨，不能用无声片冒充原声');}catch(error){add('episode:exact_decoded_frames',/ENOENT|EACCES|ETIMEDOUT|UNAVAILABLE/i.test(String(error))?null:false,'真实帧数/音轨校验失败',[String(error)]);}finally{const actual=resolve(dir);if(actual.startsWith(resolve(tmpdir())+sep))rmSync(actual,{recursive:true,force:true});}}
        break;
      }
      case "D1": { const d = json("delivery_manifest"); if (!d) break; const delivery = readRef(d.delivery, "delivery:actual_bytes"); const parents = context.parent_outputs ?? []; const episode = parents.find(p => p.stage === "E1" && p.slot === "episode")?.artifact; add("delivery:accepted_episode_bytes", Boolean(delivery && episode && delivery.ref.sha256 === episode.ref.sha256 && delivery.bytes.equals(episode.bytes)), "交付bytes必须为上游已验收整集版本"); add("delivery:run_identity", d.run_id === context.run_id && d.project_id === context.project_id && Array.isArray(d.parent_seals) && context.parent_seals.length === 10 && evaluationHash(d.parent_seals) === evaluationHash(context.parent_seals), "交付manifest绑定当前run/project及全部十个确切前序seal，顺序和值均不可漂移"); const qualified=deliveryQualifiedLineage(context.parent_stages); if(qualified.length||d.qualified_lineage!==undefined)add("delivery:qualified_lineage",Array.isArray(d.qualified_lineage)&&evaluationHash(d.qualified_lineage)===evaluationHash(qualified),"交付必须逐项保留实际冻结来源选版/派生证明和全部残余问题，不能隐藏或改写"); break; }
      default: break;
    }
    return { status: checks.some(c => c.passed === false) ? "failed" : checks.some(c => c.passed === null) ? "cannot_judge" : "passed", checks, source_fingerprint: context.closure_sha256 };
  }
}
