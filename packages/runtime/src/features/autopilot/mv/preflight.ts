import { MvPreflightReview, PlatformError } from "@acp/contract";

/** Caller supplies observations; Runtime binds them to the exact stage inputs, not a claimed model verdict. */
export function requireMvPreflight(raw: unknown, stage: MvPreflightReview["stage"], items: readonly { id: string; person?: boolean }[]): MvPreflightReview {
  const parsed = MvPreflightReview.safeParse(raw);
  const refuse = (detail: string): never => { throw new PlatformError("MV_PREFLIGHT_REQUIRED", detail, "查看本阶段实际产物，逐项填写证据后重新确认；未通过不得进入下一阶段付费。", 409); };
  if (!parsed.success || parsed.data.stage !== stage) return refuse("缺少本阶段完整的前置验收记录");
  const review = parsed.data;
  if (review.items.length !== items.length || items.some(item => !review.items.some(row => row.id === item.id))) return refuse("验收记录须覆盖当前全部项目，不得遗漏、混用旧版或添加其他项目");
  for (const item of items) {
    const row = review.items.find(row => row.id === item.id)!;
    if (stage === "assets" && item.person && row.apparent_age === undefined) return refuse("人物须记录实际看图判断的成年18–25岁年龄感；无法判断不得通过");
    if (stage === "frames" && (!row.start_state || !row.end_state)) return refuse("每镜须记录实际首帧的动作起点与预期终点");
  }
  return review;
}
