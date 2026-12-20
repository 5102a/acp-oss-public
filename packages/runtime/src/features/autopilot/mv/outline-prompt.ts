/**
 * The prompt of one structured-outline write (`script.outline.N` with `outline_schema: "mv-outline-v2"`; plan section 5.1). Pure: the same facts give the same prompt. The facts are in seconds;
 * the rules follow the order the writer works in (story, people, scenes, segments, wording, bans, self-check) and each blocking check of `lintMvOutline` has its sentence here.
 * The first line carries the stable marker `mv-outline-v2` (test stubs answer by it).
 */
import { MV_OUTLINE_SCENE_RUN, MV_OUTLINE_SCHEMA, mvOutlineBounds, mvOutlineIssueLines, mvOutlineLineKey, mvOutlineTimeline, mvVocalDuet, mvVocalPresentation, type MvDirectorFacts, type MvOutlineFinding, type MvOutlineStructure } from "@acp/contract";

export interface OutlinePromptInput {
  facts: MvDirectorFacts;
  notes: string;
  lip_sync_ratio?: number;
  attempt: number;
  /** The previous write of this round after the floor, with what its check found (the writer improves on it). */
  previous: { outline: MvOutlineStructure | null; findings: readonly MvOutlineFinding[] } | null;
  /**
   * How often each line is sung in the whole song (`mvOutlineLineCounts` over the run's SRT, keyed by `mvOutlineLineKey`; MvKindFacts.song_line_counts). An excerpt's window holds only some
   * of a chorus's repeats, so `repeats` takes the whole song's count; without it, the window's own.
   */
  song_line_counts?: Readonly<Record<string, number>> | null;
}

const sec = (frame: number): number => Math.round((frame / 24) * 100) / 100;

/** The voice of the song as the outline sees it: only the song brief's explicit words count (mvVocalPresentation), never pitch. */
export function outlineVoice(style: string | undefined): "女声" | "男声" | "男女对唱" | "未知" {
  const text = style ?? "", voice = mvVocalPresentation(text);
  return voice === "female" ? "女声" : voice === "male" ? "男声" : mvVocalDuet(text) ? "男女对唱" : "未知";
}

/**
 * What the writer sees: the song, the window, the lines with their sung spans, the lyric gaps and the limits (seconds only; identities and hashes stay with the Runtime). A line's `repeats`
 * (shown when above 1) is how often it is sung in the whole song when `songLineCounts` is given, else in the window.
 */
export function outlineFactsView(facts: MvDirectorFacts, notes: string, ratio: number | undefined, songLineCounts?: Readonly<Record<string, number>> | null): Record<string, unknown> {
  const timeline = mvOutlineTimeline(facts), bounds = mvOutlineBounds({ window: facts.window, limits: facts.limits }), full = facts.window.scope === "full";
  const repeats = (line: { text: string; repeats: number }): number => Math.max(line.repeats, songLineCounts?.[mvOutlineLineKey(line.text)] ?? 0);
  return {
    song: { title: facts.song.title, bpm: facts.song.bpm, duration_sec: sec(Math.round(facts.song.duration_sec * 24)), style: facts.song.style ?? "", theme: facts.song.theme ?? "" },
    voice: outlineVoice(facts.song.style),
    window_sec: { start: sec(facts.window.start_frame), end: sec(facts.window.end_frame), scope: full ? "整首歌" : "推荐片段" },
    aspect: facts.aspect, notes,
    styles: facts.styles.map(style => ({ name: style.name, prompt_lines: style.prompt_lines })),
    lyric_lines: timeline.lines.map(line => ({ id: line.srt_index, start_sec: sec(line.start_frame), sung_start_sec: sec(line.sung_start_frame), sung_end_sec: sec(line.sung_end_frame), text: line.text, ...(repeats(line) > 1 ? { repeats: repeats(line) } : {}) })),
    cut_intervals_sec: timeline.cut_intervals.map(gap => [sec(gap.start_frame), sec(gap.end_frame)]),
    instrumental_sec: timeline.instrumental_gaps.map(gap => [sec(gap.start_frame), sec(gap.end_frame)]),
    limits: { segments: `3–${bounds.max_shots}`, segment_sec: `${bounds.min_frames / 24}–${bounds.max_frames / 24}（建议不超过 12）`, people_per_segment: 3, scenes: full ? "2–5" : "1–3",
      one_scene_max_segments: MV_OUTLINE_SCENE_RUN.segments, same_scene_run: `同一场景最多连续 ${MV_OUTLINE_SCENE_RUN.segments} 段、${MV_OUTLINE_SCENE_RUN.frames / 24} 秒` },
    ...(ratio !== undefined ? { lip_sync_ratio: `${Math.round(ratio * 1000) / 10}%（约 ${sec(Math.round((facts.window.end_frame - facts.window.start_frame) * ratio))} 秒）：写个大概即可，平台会微调到精确` } : {}),
  };
}

const EXAMPLE = {
  schema: MV_OUTLINE_SCHEMA,
  logline: "一句话：谁、在什么处境里、经历了什么变化",
  characters: [{ id: "P1", role: "lead_singer", description: "具体年龄（18–25岁之间的一个数）、女性或男性、外貌、发型、服装、随身道具" }],
  scenes: [{ id: "C1", name: "场景名", look: "外观、材质、光源方向与时段", layout: "入口出口、可走路线、固定物件及其方位（画左／画右／画面中央）、保持空着的区域" }],
  segments: [{ start_sec: 0, end_sec: 0, music: "verse", performance: "act", scene: "C1", people: ["P1"], beat: "这一段在故事里推进了什么",
    action: "起因 → 动作 → 结果，只写画面里看得见的", start_state: "首帧：人在哪、朝哪、什么姿态，镜头在哪", end_state: "结束时：人在哪、朝哪、什么姿态",
    camera: "起始景别／角度 → 一种运动 → 结束景别／角度", link: { change: [], reason: "与上一段的关系" } }],
};

export function buildOutlinePrompt(input: OutlinePromptInput): string {
  const { facts } = input, voice = outlineVoice(facts.song.style), bounds = mvOutlineBounds({ window: facts.window, limits: facts.limits });
  const singable = voice === "女声" || voice === "男声", ratio = input.lip_sync_ratio;
  const rules = [
    "主线：先想清楚这支 MV 讲什么（logline 一句话），起点、转折、落点各对应哪段音乐；情绪落到能拍出来的动作上，不写空泛的形容词。重复的副歌也要有看得见的发展。",
    `人物（characters，一般 1–3 个，最多 4 个）：每人一条完整描述，写明 18–25 岁之间的具体年龄（例如"21岁"）、"女性"或"男性"、外貌、发型、服装、随身道具，全片不换装；人物视觉年轻、自然、好看。role：lead_singer 是在镜头前唱的人，actor 只演不唱。${singable ? `原曲是${voice}，主唱的描述必须写"${voice === "女声" ? "女性" : "男性"}"（不要只写"女孩""男孩"）。` : `原曲声线是"${voice}"，本次不安排唱段：所有段落都用 act。`}人物尽量不同框，同框最多 3 人。`,
    `场景（scenes）：一个场景 = 一处地点 + 一种光线；同一地点换时段要另列一个场景。偏好开阔、能走动、结构简单、少反光的空间，避开镜子、玻璃幕墙、屏幕、人群、狭小或多门的空间。look 写外观、材质、光源方向与时段；layout 写入口出口、可走路线、固定物件及其方位（用"画左／画右／画面中央"说）、保持空着的区域。${facts.window.scope === "full" ? "整首歌用 2–5 个场景" : "短版用 1–3 个场景"}；只用 1 个场景时最多 ${MV_OUTLINE_SCENE_RUN.segments} 段。`,
    `段落（segments）：一段就是一个镜头。从 window_sec 的起点开始，每段从上一段的终点开始，首尾相接覆盖到终点；每段 ${bounds.min_frames / 24}–${bounds.max_frames / 24} 秒，建议不超过 12 秒，共 3–${bounds.max_shots} 段。每段只有一条连续、看得见的动作（起因 → 动作 → 结果），只在一个场景里。music 取 intro/verse/pre_chorus/chorus/bridge/interlude/outro，与歌曲段落一致（lyric_lines 里的 repeats 是这一句在整首歌里出现的次数，重复多次的多半是副歌）。people 写人物 id，第一位是本段主角。`,
    singable ? "唱与演：performance=sing 是主唱在镜头前唱完这一段里的所有句子，people 第一位必须是主唱；act 是演，歌声当背景。唱段的起止时间只能落在 cut_intervals_sec 给出的空隙里（窗口首尾除外），一句歌词归它开头所在的那一段，所以唱段包含整句；唱段里至少一半时间要有人声（看 sung_start_sec–sung_end_sec），纯器乐的地方不唱。全片只要有唱段，每一组连续副歌（music=chorus）的最后一句都要放进唱段，由主唱在镜头前唱出来。有人声而主唱不唱的段（act 段里有主唱），主唱只能以背影、侧背或远景出现，不写正脸、看镜头、嘴部特写。"
      : "唱与演：本次全部用 performance=act，歌声当背景。",
    ...(singable && ratio !== undefined ? [ratio === 0 ? "本次不安排唱段：所有段落都用 act。" : `对口型占比：唱段总时长要占窗口的 ${Math.round(ratio * 1000) / 10}%（见 lip_sync_ratio）。写个大概即可（±1.5 秒），平台会在空隙里微调到精确；按歌词挑最适合在镜头前唱的句子，其余段落用 act。设了占比时，副歌末句那一条以占比为准。`] : []),
    `衔接（link）：首段 link.reason 写怎样建立人物、空间与时间。和上一段在同一场景时，要么换主角（people 第一位换人），要么在 link.change 里声明 "time"（时间跳跃）或 "angle"（大幅换位并换轴或换景别），否则就换一个场景。同一场景最多连续 ${MV_OUTLINE_SCENE_RUN.segments} 段、${MV_OUTLINE_SCENE_RUN.frames / 24} 秒；回到前面用过的场景时，link.change 要声明 "time"。link.reason 写这一段和上一段的关系（4–120 字）。`,
    "写法：start_state、end_state、action 只写本段画面里看得见的东西：人在哪、朝哪、什么姿态，镜头在哪；离开画面写方向和出画点。方位用画面里的物件或\"画左／画右\"说明，不写布局里画面外的东西（窗外的城市、远处的楼、散景等），模型会切镜或拉远去拍它。camera 写\"起始景别／角度 → 一种运动 → 结束景别／角度\"；同一场景换机位时，写明机位在动作轴的哪一侧。beat 写这一段在故事里推进了什么（4–80 字）。",
    "禁止：段内换地点、换昼夜或天气；精细的手部操作；手机屏幕、按钮、可读文字、招牌、字幕；镜子或玻璃里的人脸和倒影；人群和路人；多人交叉走位；快速、甩镜、旋转或叠加的运镜；人物突然出现或消失；用同一个站立或伸手动作反复充数；用空白亮屏代表不展示的文字。",
    `交卷前自查：时间首尾相接、覆盖整个窗口；每段 ${bounds.min_frames / 24}–${bounds.max_frames / 24} 秒；${singable ? "唱段的边界在空隙里、包含歌词、人声过半、第一位是主唱；每组副歌末句在唱段里；" : ""}同场景硬切有换主角、time 或 angle；同一场景连续不超过 ${MV_OUTLINE_SCENE_RUN.segments} 段、${MV_OUTLINE_SCENE_RUN.frames / 24} 秒；回到旧场景声明 time；每个人物写明 18–25 岁的具体年龄和性别；每段不超过 3 人。`,
    "只输出一个 JSON 对象（不要 Markdown 围栏，不要解释），格式见下面的示例。",
  ];
  const parts = [
    `[${MV_OUTLINE_SCHEMA}] 你是 MV 导演，先写这首歌的结构化大纲：全片设定（主线、人物、场景）加段落表，一个段落就是之后的一个镜头。不拆镜头、不写帧号。`,
    `# 这一首歌的事实（秒）\n${JSON.stringify(outlineFactsView(facts, input.notes, ratio, input.song_line_counts), null, 1)}`,
    `# 规则\n${rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}`,
    `# 格式（示例，只看结构）\n${JSON.stringify(EXAMPLE, null, 1)}`,
  ];
  if (input.previous) {
    const lines = mvOutlineIssueLines(input.previous.findings.filter(item => item.severity === "blocking"), 30);
    parts.push(`# 上一次（第 ${input.attempt - 1} 次）的问题，这一次要改掉\n${lines.map(line => `- ${line}`).join("\n") || "- 回答里没有可用的段落表"}${input.previous.outline ? `\n\n上一次的大纲（平台已对齐时间、重排编号，可在它的基础上改）：\n${JSON.stringify(input.previous.outline)}` : ""}`);
  }
  parts.push(`这是第 ${input.attempt} 次。现在输出 JSON。`);
  return parts.join("\n\n");
}
