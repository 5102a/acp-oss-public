import { z } from "zod";

export const MV_PREFLIGHT_CHECKS = {
  outline: {
    timing: "音乐分段与真实歌词时间一致，未凭空填写节拍或时间",
    development: "逐段有可见事件或视觉变化，重复母题与最后一遍副歌有发展",
    feasibility: "人物、场景与道具足以表达故事，已反向质疑重复动作和复杂接触",
  },
  assets: {
    appearance: "如有人物，已查看实际图：18–25岁成年人，视觉年轻、自然、漂亮耐看；未用文字年龄代替看图",
    casting: "如有人物，人数、脸部、发型与服装稳定，演唱角色符合原曲设定；无人物不安排口型",
    setting: "已查看全部场景图，空间、光源与道具位置能支持分镜",
  },
  frames: {
    initial_state: "每镜实际首帧与动作起点一致，起点、过程、终点可读",
    physical: "已检查肢体归属、人数、倒影、阴影及手与道具的接触关系",
    continuity: "已按顺序浏览全部首帧，空间与剧情连贯，高潮有可见发展",
    subtitles: "已用真实歌词和本次动态艺术字预览特写、手部及最长句，位置80%–85%，无遮挡越界",
  },
} as const;
export const MvPreflightReview = z.object({
  stage: z.enum(["outline", "assets", "frames"]),
  checks: z.array(z.object({ key: z.string(), passed: z.literal(true) }).strict()).max(4),
  items: z.array(z.object({
    id: z.string().min(1), evidence: z.string().trim().min(12).max(1200),
    apparent_age: z.number().int().min(18).max(25).optional(),
    start_state: z.string().trim().min(4).max(300).optional(),
    end_state: z.string().trim().min(4).max(300).optional(),
  }).strict()).min(1).max(400),
}).strict().superRefine((r, ctx) => {
  const keys = Object.keys(MV_PREFLIGHT_CHECKS[r.stage]);
  if (r.checks.length !== keys.length || new Set(r.checks.map(c => c.key)).size !== keys.length || keys.some(key => !r.checks.some(c => c.key === key)))
    ctx.addIssue({ code: "custom", path: ["checks"], message: "前置验收必须逐项检查全部要求" });
  if (new Set(r.items.map(i => i.id)).size !== r.items.length) ctx.addIssue({ code: "custom", path: ["items"], message: "验收项目不得重复" });
});
export type MvPreflightReview = z.infer<typeof MvPreflightReview>;

export function mvPersonAgeProblem(description: string): string | null {
  const ages = [...description.matchAll(/(?<![\d.])(\d{1,3})(?:\s*[-–—~～至到]\s*(\d{1,3}))?\s*(?:岁|[- ]year[- ]old|years? old)/giu)].flatMap(m => [Number(m[1]), ...(m[2] ? [Number(m[2])] : [])]);
  return !ages.length || ages.some(age => age < 18 || age > 25) ? "人物描述须明确18–25岁的成年人，且仍需查看实际图像核对视觉年龄与审美" : null;
}

/** Ratios use delivered frames, never shot count or generation handles. */
export function mvLipSyncCoverage(shots: readonly { lip_sync: boolean; start_frame: number; end_frame: number }[]) {
  const total = shots.reduce((n, s) => n + s.end_frame - s.start_frame, 0);
  const sung = shots.reduce((n, s) => n + (s.lip_sync ? s.end_frame - s.start_frame : 0), 0);
  return { total_frames: total, lip_frames: sung, ratio: total ? sung / total : 0 };
}
