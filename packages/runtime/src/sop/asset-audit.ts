import type { StageContext } from "./service.ts";
import { parseExplicitCharacterGender } from "./character-identity.ts";
export type Gender = "male" | "female" | "nonbinary" | "unknown";
export type AssetRequirement = { material_id: string; source_sha256: string; logical_id: string; kind: "character" | "scene" | "prop"; state_id: string | null; expected_gender: Gender; gender_source: string | null; required_checks: string[] };
type AuditResult = { result: "pass" | "fail" | "cannot_judge"; evidence: string };
export type AssetCheck = Omit<AssetRequirement, "gender_source" | "required_checks"> & { observed_gender: Gender; checks: Record<string, AuditResult> };
type BaseJudgment = { decision: "pass" | "rework" | "cannot_judge"; reason: string; findings: { kind: "hard" | "soft"; locator: string; evidence: string; reason: string }[]; soft_semantic_only: boolean };
const gender = (v: unknown): Gender => ["male", "男", "男性"].includes(String(v)) ? "male" : ["female", "女", "女性"].includes(String(v)) ? "female" : v === "nonbinary" ? "nonbinary" : "unknown";
/** Authoritative literal gender only: no name/face/voice guessing, or model supplied expectations. */
function expectedGender(context: StageContext, id: string, stateId: string | null): { value: Gender; source: string | null } {
  const values: { value: Gender; source: string }[] = [];
  for (const p of context.parent_outputs.filter(p => ["B0", "T1"].includes(p.stage))) {
    const text = p.artifact.bytes.toString("utf8");
    try {
      const document = JSON.parse(text), characters = document.production_bible?.characters ?? document.characters;
      if (Array.isArray(characters)) for (const c of characters) if ((c.name ?? c.logical_id ?? c.id) === id && (gender(c.gender) !== "unknown" || c.gender === "nonbinary")) values.push({ value: gender(c.gender), source: `${p.artifact.ref.material_id}:${p.artifact.ref.sha256}:characters.${id}.gender` });
    } catch { /* Plain T1 script may declare an explicit isolated character row. */ }
    if (p.stage === "T1") {
      const lines = text.split(/\r?\n/), tag = `  - **Logical ID:** \`${id}\``;
      const indexes = lines.map((line, i) => line === tag ? i : -1).filter(i => i >= 0);
      if (indexes.length === 1) {
        const row = lines[indexes[0]! + 1] ?? "", state = /^  - \*\*State ID:\*\* `([^`]+)` \((.+)\)$/.exec(row);
        if (state && state[1] === stateId) try { values.push({ value: gender(parseExplicitCharacterGender(state[2])), source: `${p.artifact.ref.material_id}:${p.artifact.ref.sha256}:${row}` }); } catch { /* ambiguous source remains unknown */ }
      }
      for (const line of lines) {
      // Restrict to a literal ID followed immediately by an explicit gender annotation.
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(?:^|[\\s|【])${escaped}\\s*[（(：:]\\s*(?:性别\\s*[:：]\\s*)?(female|male|女性|男性|女|男)(?=[\\s,，;；)）|]|$)`, "i").exec(line);
      if (match) values.push({ value: gender(match[1]!.toLowerCase()), source: `${p.artifact.ref.material_id}:${p.artifact.ref.sha256}:${line.trim()}` });
      }
    }
  }
  const unique = new Set(values.map(v => v.value)); return unique.size === 1 ? { value: values[0]!.value, source: values[0]!.source } : { value: "unknown", source: null };
}
export function buildAssetRequirements(context: StageContext): AssetRequirement[] {
  const source = context.outputs.find(o => o.slot === "assets"); if (!source) throw new Error("A1资产manifest缺失");
  const bindings = JSON.parse(source.artifact.bytes.toString("utf8")).bindings;
  if (!Array.isArray(bindings)) throw new Error("A1 bindings不是完整数组");
  const requirements: AssetRequirement[] = [];
  for (const b of bindings) {
    if (b.kind === "voice") continue;
    if (!["character", "scene", "prop"].includes(b.kind) || !b.logical_id || !b.artifact?.material_id || !/^[a-f0-9]{64}$/.test(b.artifact?.sha256)) throw new Error("A1图片绑定缺完整身份");
    const expected = b.kind === "character" ? expectedGender(context, b.logical_id, b.state_id ?? null) : { value: "unknown" as Gender, source: null };
    requirements.push({ material_id: b.artifact.material_id, source_sha256: b.artifact.sha256, logical_id: b.logical_id, kind: b.kind, state_id: b.state_id ?? null, expected_gender: expected.value, gender_source: expected.source,
      required_checks: b.kind === "character" ? ["gender_consistency", "identity", "costume", "views", "head_integrity"] : b.kind === "scene" ? ["single_scene", "no_people", "no_story_panels"] : ["identity", "single_asset", "no_story_panels"] });
  }
  if (!requirements.length || new Set(requirements.map(r => JSON.stringify([r.material_id, r.logical_id, r.state_id]))).size !== requirements.length) throw new Error("A1图像清单为空或重复");
  return requirements;
}
export const buildA1AssetAuditRequirements = buildAssetRequirements;
/** Code derives failures from exhaustive observations, irrespective of the model's overall pass. */
export function enforceAssetAudit(raw: unknown, base: BaseJudgment, requirements: AssetRequirement[]): BaseJudgment & { asset_checks: AssetCheck[] } {
  const list = (raw as { asset_checks?: unknown })?.asset_checks;
  if (!Array.isArray(list) || list.length !== requirements.length) throw new Error("A1逐资产必检回执未精确覆盖全部图片");
  const findings = [...base.findings]; let unknown = base.decision === "cannot_judge";
  const checks: AssetCheck[] = [], seen = new Set<string>();
  for (const value of list) {
    if (!value || typeof value !== "object" || Object.keys(value).some(k => !["material_id", "source_sha256", "logical_id", "kind", "state_id", "expected_gender", "observed_gender", "checks"].includes(k))) throw new Error("A1逐图回执字段无效");
    const expected = requirements.find(r => r.material_id === value.material_id && r.source_sha256 === value.source_sha256 && r.logical_id === value.logical_id && r.kind === value.kind && r.state_id === value.state_id);
    const key = JSON.stringify([value.material_id, value.logical_id, value.state_id]);
    if (!expected || seen.has(key) || value.expected_gender !== expected.expected_gender || !["male", "female", "nonbinary", "unknown"].includes(value.observed_gender) || expected.kind !== "character" && value.observed_gender !== "unknown") throw new Error("A1逐图身份、源SHA或锁定性别失配"); seen.add(key);
    if (!value.checks || typeof value.checks !== "object" || Array.isArray(value.checks) || Object.keys(value.checks).length !== expected.required_checks.length || expected.required_checks.some(k => !Object.hasOwn(value.checks, k))) throw new Error("A1逐图必检项缺失/替换");
    const normalized: Record<string, AuditResult> = {};
    for (const name of expected.required_checks) {
      const entry = value.checks[name];
      if (!entry || Object.keys(entry).some(k => !["result", "evidence"].includes(k)) || !["pass", "fail", "cannot_judge"].includes(entry.result) || typeof entry.evidence !== "string" || !entry.evidence.trim() || entry.evidence.length > 1000) throw new Error("A1逐图检查缺真实简短证据");
      let result = entry.result as AuditResult["result"];
      if (name === "gender_consistency") result = ["unknown", "nonbinary"].includes(expected.expected_gender) || ["unknown", "nonbinary"].includes(value.observed_gender) ? "cannot_judge" : expected.expected_gender === value.observed_gender ? result : "fail";
      normalized[name] = { result, evidence: entry.evidence };
      if (result === "cannot_judge") unknown = true;
      if (result === "fail") findings.push({ kind: "hard", locator: `${expected.logical_id}/${expected.material_id}/${name}`, evidence: entry.evidence, reason: name === "gender_consistency" ? `锁定${expected.expected_gender}与实际观察${value.observed_gender}不一致` : `逐资产必检${name}失败` });
    }
    checks.push({ material_id: expected.material_id, source_sha256: expected.source_sha256, logical_id: expected.logical_id, kind: expected.kind, state_id: expected.state_id, expected_gender: expected.expected_gender, observed_gender: value.observed_gender, checks: normalized });
  }
  const hard = findings.some(f => f.kind === "hard");
  return { decision: hard || base.decision === "rework" ? "rework" : unknown ? "cannot_judge" : "pass", reason: hard ? "逐资产代码聚合发现硬性失败；整体模型pass不得覆盖" : unknown ? "逐资产存在无法判断的必检项" : base.reason, findings, soft_semantic_only: !hard && base.soft_semantic_only, asset_checks: checks };
}
