import type { LyricsFidelityResult } from "@acp/contract/music";
import { materialDownloadUrl } from "../../api.ts";
import { UiIcon } from "../../UiIcon.tsx";

/** Dual-model review side display labels. */
const DUAL_SIDE_LABEL = ["Primary Reviewer", "Secondary Reviewer"] as const;
const lineName = (line: { line_id: string | null; key: string }) => line.line_id ?? (line.key === "song" ? "整曲" : line.key);
/** Pronunciation rule: the model of each side, and a match as a percentage. */
const MODEL_LABEL: Record<string, string> = { "reviewer-primary": DUAL_SIDE_LABEL[0], "reviewer-secondary": DUAL_SIDE_LABEL[1] };
const modelLabel = (model: string | null | undefined) => (model && MODEL_LABEL[model]) ?? model ?? "观察";
const percent = (value: number | null | undefined) => typeof value === "number" ? `${Math.round(value * 1000) / 10}%` : "-";

export function LyricsFidelityResults({ result }: { result?: LyricsFidelityResult }): JSX.Element {
  const verdict = result?.report.verdict;
  // Rule v3 scores tone-numbered pinyin syllables: the decisive diff is the syllable one; the character diff stays in the report as information. The dual rule scores each model with v3.
  // The pronunciation rule: toneless syllables (homophones match); the higher certain match of the two models decides against min_match.
  const dual = result?.report.dual, pron = result?.report.pronunciation;
  const v3 = result?.report.rule_version === "lyrics-intelligibility-v3" || !!dual || !!pron;
  const title = verdict === "pass" ? "歌词检查通过" : verdict === "pending_recheck" ? "双模型复核中（尚无最终结论）" : verdict === "needs_human" && dual?.disputed_lines.length ? "歌词有未达成共识项，待用户判断"
    : verdict === "failed" ? (pron ? `唱词读音匹配低于 ${percent(pron.min_match)}` : v3 ? "歌词存在读音差异" : "歌词存在字符差异") : result ? "歌词待复核" : "尚未核验";
  return <section className="nop-lyrics-result" aria-label="歌词一致性检查结果">
    <strong className={`nop-lyrics-verdict is-${verdict ?? "missing"}`}><UiIcon name={verdict === "pass" ? "check" : "circleAlert"} size={12} />{title}</strong>
    {!result ? <small>尚无本版本、当前音频的歌词检查报告；未审核不表示通过，定稿以当前流程和本人试听决定为准。</small> : <>
      <a className="ds-btn is-sm" href={materialDownloadUrl(result.report_material.material_id)} download><UiIcon name="download" size={12} />下载规则报告</a>
      {dual && <div className="nop-lyrics-dual" aria-label="双模型核验">
        <small>双模型核验（{dual.stage === "final" ? "复核后最终报告" : "初审"}）：Gemini {dual.sides.gemini.verdict} · Qwen {dual.sides.qwen.verdict}</small>
        {!!dual.failing_lines.length && <div className="nop-lyrics-dual-final"><small>最终问题（两模型一致：共同项 + 复核后一致）</small>
          {dual.failing_lines.map((line, index) => <div className="nop-lyrics-line is-different" key={`f:${line.key}:${line.line_id}:${index}`}><span>{lineName(line)}{line.tier ? ` · ${line.tier === "major" ? "重大" : "轻微"}` : ""}{line.expected_text ? `：${line.expected_text}` : ""}</span>
            <span>{line.rates ? `音节错误率 Gemini ${line.rates.gemini} · Qwen ${line.rates.qwen}` : `Gemini：${line.heard.gemini || "（未识别）"} · Qwen：${line.heard.qwen || "（未识别）"}`}</span></div>)}</div>}
        {!!dual.disputed_lines.length && <div className="nop-lyrics-dual-disputed"><small>未达成共识（不是结论，请试听后判断）</small>
          {dual.disputed_lines.map((line, index) => <div className="nop-lyrics-line is-disputed" key={`d:${line.key}:${line.line_id}:${index}`}><span>{lineName(line)}{line.expected_text ? `：${line.expected_text}` : ""}</span>
            <span>{line.rates ? `音节错误率 Gemini ${line.rates.gemini} · Qwen ${line.rates.qwen}` : `Gemini：${line.heard.gemini || "（未识别）"} · Qwen：${line.heard.qwen || "（未识别）"}`}</span></div>)}</div>}
        {dual.recheck_required && <small>分歧项：{dual.recheck_required.keys.join("、")}；Gemini与Qwen正在分段盲听复核。</small>}
      </div>}
      {pron && <div className="nop-lyrics-dual" aria-label="读音匹配">
        <small>读音匹配（同音不同调算对，取两模型中较高的可信值，≥{percent(pron.min_match)} 通过）：{pron.sides.map((side) => `${modelLabel(side.model)} ${percent(side.match)}${side.certain ? "" : "（不确定）"}`).join(" · ")}
          {pron.decisive_model ? `；决定：${modelLabel(pron.decisive_model)} ${percent(pron.decisive_match)}` : "；没有可信的观察"}</small>
        {!!pron.weak_lines.length && <div className="nop-lyrics-dual-final"><small>匹配偏低的句子（{modelLabel(pron.decisive_model)} 听到的内容）</small>
          {pron.weak_lines.map((line, index) => <div className="nop-lyrics-line is-different" key={`w:${line.line_id}:${index}`}><span>{line.line_id}：{line.expected_text}</span>
            <span>听到：{line.heard_text || "（未识别）"} · 匹配 {percent(line.match)}</span></div>)}</div>}
      </div>}
      {result.report.observations.map((observation, index) => <details key={`${observation.evidence.material_id}:${index}`} open={verdict !== "pass"}>
        <summary>{dual ? `${DUAL_SIDE_LABEL[index] ?? "观察"} · ` : pron ? `${modelLabel(pron.sides[index]?.model)} · ` : ""}{observation.provenance === "runtime_receipt" ? "实际识别记录" : "外部观察 · 不能授权通过"}{observation.uncertain ? " · 待复核" : ""}</summary>
        {observation.syllables ? <>
          {observation.syllables.lines.map((line) => <div className={`nop-lyrics-line ${line.exact ? "is-exact" : "is-different"}`} key={`${line.section_id}:${line.line_id}`}><span>原词：{line.expected_text}</span><span>识别：{line.observed_text || "（未识别）"}</span></div>)}
          {!!observation.syllables.edits.length && <small className="nop-lyrics-edits">{observation.syllables.edits.map((edit) => `${edit.expected_text ? `${edit.expected_text}(${edit.expected})` : "（无）"} → ${edit.observed_text ? `${edit.observed_text}(${edit.observed})` : "（缺失）"}`).join("；")}</small>}
          {!!observation.syllables.structural_repeats.length && <small className="nop-lyrics-repeats">结构性重复（不计入错误率）：{observation.syllables.structural_repeats.map((repeat) => `「${repeat.heard_text}」`).join("、")}</small>}
        </> : <>
          {observation.lines.map((line) => <div className={`nop-lyrics-line ${line.exact ? "is-exact" : "is-different"}`} key={`${line.section_id}:${line.line_id}`}><span>原词：{line.expected_text}</span><span>识别：{line.observed_text || "（未识别）"}</span></div>)}
          {!!observation.edits.length && <small className="nop-lyrics-edits">{observation.edits.map((edit) => `${edit.expected || "（无）"} → ${edit.observed || "（缺失）"}`).join("；")}</small>}
        </>}
      </details>)}
      {verdict === "pending_recheck" ? <small>初审有一方单独提出的问题，该历史报告尚无最终结论。</small>
        : verdict === "needs_human" && dual ? <small>{dual.disputed_lines.length ? "未达成共识的项不是最终结论：" : ""}请在歌曲流水线页面试听后由用户本人判断。</small>
        : verdict !== "pass" && <small>{pron ? "该报告记录读音匹配未达标或缺可信观察；保留原结论，不改写为通过。" : v3 ? "该报告记录读音差异或识别不确定；保留原结论，不改写为通过。" : "该报告记录字符差异或识别不确定；保留原结论，不改写为通过。"}</small>}
    </>}
  </section>;
}
