/**
 * The prompt of one rework try (docs/plans/production-autopilot-20261111.md section 8.1, step 5, `shots.rework.Sxx`), assembled by the Runtime like the director's: the Skill text, the facts of
 * the one shot, what went wrong (the review's verdict, SyncNet, the user's reasons and note) and the contract of the answer. Only the creative part is the model's: the Runtime wraps the
 * answer into the H3 prompt layout (`mvH3PromptText`), checks it with `acp h3 check-prompt` and hands it to `acp mv rework --prompt-file`. Pure: the same inputs give the same prompt.
 */
import type { MvReworkShotFact } from "./facts-types.ts";

export interface ReworkPromptInput {
  skill_text: string;
  shot: MvReworkShotFact;
  /** The attempt of this try (1 to 3). */
  attempt: number;
  /** What the previous try's answer got wrong (technical findings), when there was one. */
  previous: { findings: string[] } | null;
}

const EXAMPLE = {
  schema: "mv-rework-draft-v1",
  motion_prompt: "English prose: what happens in the shot, the action beats, the light (20-1500 chars)",
  camera: "slow push in",
  changes: "一句中文：这次相对上一版改了什么、为什么这样改",
};

/** The `[Shot 1]` paragraph of an H3 prompt (the part the model wrote), else the whole text. */
export function shotParagraph(prompt: string): string {
  const match = /\[Shot 1\][^\n]*/u.exec(prompt);
  return (match ? match[0] : prompt).trim().slice(0, 3_000);
}

export function buildReworkPrompt(input: ReworkPromptInput): string {
  const { shot } = input, seconds = Math.round((shot.length_frames / 24) * 10) / 10;
  const problems: string[] = [];
  if (shot.user_reject) problems.push(`用户在页面上不认可了这个镜头${shot.user_reject.reasons.length ? `（原因：${shot.user_reject.reasons.join("、")}）` : ""}${shot.user_reject.note ? `，并写了：「${shot.user_reject.note}」` : ""}。按用户的话改，这是最重要的依据。`);
  if (shot.reasons.length && !shot.user_reject) problems.push(`检查没通过：${shot.reasons.join("、")}。`);
  for (const failure of shot.failures) problems.push(`有一次生成失败：${failure}`);
  for (const version of shot.versions) problems.push(`第 ${version.version} 版：口型检查 ${version.syncnet}，审片 ${version.verdict ?? "未审"}${version.final_fail_checks !== null ? `（${version.final_fail_checks} 项没过）` : ""}。`);
  if (!problems.length) problems.push("上一版没有被采用，需要换一种拍法。");
  const rules = [
    "只输出一个 JSON 对象（不要 Markdown 围栏，不要解释），字段如下。",
    "motion_prompt 用英文写这一镜里发生什么（动作节拍、光线），20–1500 字；不要写 [Shot 1]、<Picture 1>、<d>、方括号或尖括号标记，不要写歌词，这些由 Runtime 加。",
    "camera 用几个英文词写镜头运动；changes 用一句中文说明这次改了什么。",
    "只改这一镜的提示词：镜头划分、时间、首帧都不动；人物、服装和场景要和首帧一致，不要引入第二个人。",
    shot.sing ? "这是对口型镜头：人物面向镜头唱，嘴部清晰可见，动作幅度小，不要让手或物体挡住嘴。" : "这不是对口型镜头：不要写人物开口唱歌。",
    shot.user_reject ? "用户已经看过上一版并不认可：不要只换个说法重写同一个画面，要按用户指出的问题真正改变这一镜。" : "上一版被检查挡下：换一种更稳的拍法，减少大幅度运动和遮挡。",
  ];
  const parts = [
    "你是 MV 导演。下面一个镜头的视频没有被采用，请为它写一份新的镜头提示词，用来重新生成。先给你导演 Skill（创作与镜头语言的准则），再给这个镜头的事实和问题，最后是你必须按它回答的格式。",
    "优先级：本消息里的“规则”和“格式”高于 Skill 里关于方案 JSON、帧号、素材引用的任何写法——那些由 Runtime 处理，你只写镜头怎么拍。",
    `# 导演 Skill\n${input.skill_text.trim()}`,
    `# 这个镜头\n${JSON.stringify({ id: shot.shot_id, kind: shot.sing ? "对口型" : "表演", seconds, goal: shot.goal, lyrics: shot.lyrics })}`,
    `# 上一版的镜头提示词（${shot.shot_id}）\n${shotParagraph(shot.prompt) || "（读不到）"}`,
    `# 出了什么问题\n${problems.slice(0, 12).map(line => `- ${line}`).join("\n")}`,
    `# 规则\n${rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}`,
    `# 格式（示例，只看结构）\n${JSON.stringify(EXAMPLE, null, 1)}`,
  ];
  if (input.previous) parts.push(`# 上一次回答的问题，这一次要改掉\n${input.previous.findings.slice(0, 8).map(line => `- ${line}`).join("\n")}`);
  parts.push(`这是第 ${input.attempt} 次尝试。现在输出 JSON。`);
  return parts.join("\n\n");
}
