/**
 * The words the unified SOP pages show, kept apart from the screen model: the Runtime's labels and blockers are written for the Agent (a request-body note in brackets,
 * a check id), the page says them in the user's words (docs/product-spec.md 11.2: no backend stage codes; apps/web/AGENTS.md: commands collapsed). No React, no network.
 */

/** The one line a gate step shows once the user's decision on the current version is recorded and the Agent has not moved on yet. */
export const RECORDED_DECISION_LABEL = "已记录你的决定，等 Agent 接手";
export const VERDICT_WORDS = { approved: "通过", rejected: "退回" } as const;
export type DecisionVerdict = keyof typeof VERDICT_WORDS;
/** Said where a blocker is an internal code and the page has no better words. */
export const CHECKING_TEXT = "系统还在核对这一步的条件";
/** Said while a gate step's review form is read (its blocker in the Runtime's view is an internal code). */
export const FORM_LOADING_TEXT = "正在读取审片表单…";
export const FORM_FAILED_TEXT = "审片表单暂时读不到，请刷新后再试";

/**
 * The Runtime's next-action labels carry hand-over detail for the Agent in brackets ("执行本阶段（付费前按付费闸门确认；请求体 expected_revision=12，idempotency_key 自拟）").
 * The user reads the part before the first bracket.
 */
export function userLabel(label: string): string {
  const cut = label.search(/[（(]/u);
  const head = (cut >= 0 ? label.slice(0, cut) : label).trim();
  return head.replace(/[\s：:;；,，]+$/u, "");
}

/** True for a check id or error code ("SOP_CHECKPOINT_REQUIRED:A1:pending", "script_scenes_complete"): no Chinese, only code characters, and an underscore or colon in it. */
export function looksLikeCode(message: string): boolean {
  const text = message.trim();
  return text.length > 0 && !/[㐀-鿿]/u.test(text) && /^[A-Za-z0-9_:.\-/]+$/u.test(text) && /[_:]/u.test(text);
}

/** A blocker as the user reads it: the Runtime's sentence, or a neutral line where it is only an internal code. */
export function userBlockerMessage(message: string): string {
  return looksLikeCode(message) ? CHECKING_TEXT : message.trim();
}

/** The Chinese name of a delivery file by its slot (the Runtime's slot names are not for the user). */
const FILE_NAMES: Record<string, string> = {
  manifest: "交付清单", delivery_manifest: "交付清单", checksums: "文件校验清单", checksum: "文件校验清单", episode: "整集成片", final_video: "整集成片",
  subtitles: "字幕文件", subtitle: "字幕文件", cover: "封面", poster: "封面", report: "检查报告", qc_report: "检查报告", audit: "检查记录", package: "交付包", bundle: "交付包",
};
export function deliveryFileName(slot: string, index: number): string {
  const base = slot.split(":")[0] ?? slot;
  return FILE_NAMES[base.toLowerCase()] ?? `交付文件 ${index + 1}`;
}
