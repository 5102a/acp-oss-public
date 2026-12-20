/**
 * The prompt of one director attempt, assembled by the Runtime (docs/plans/production-autopilot-20261111.md section 8.2): the Skill text, the facts the model needs (in seconds, never
 * frame numbers), the contract of the draft it must answer with, and the findings of the previous try. Pure: the same inputs give the same prompt.
 */
import { MV_OUTLINE_MUSIC_LABELS, compileMvDirectorDraft, mvOutlineHiddenMouth, mvOutlineSegmentFacts, mvOutlineTimeline, type MvDirectorDraft, type MvDirectorFacts, type MvDirectorFinding, type MvStoryboardShotEdit } from "@acp/contract";

/** What the model sees of the facts: the creative inputs only (identities and hashes stay with the compiler). */
export function directorView(facts: MvDirectorFacts): Record<string, unknown> {
  const seconds = (value: number): number => Math.round(value * 100) / 100;
  return {
    song: { ...facts.song, duration_sec: seconds(facts.song.duration_sec) },
    window_sec: { start: seconds(facts.window.start_sec), end: seconds(facts.window.end_sec) },
    lyric_lines: facts.window.lyric_lines.map(line => ({ start_sec: seconds(line.start_sec), end_sec: seconds(line.end_sec), text: line.text })),
    vocal_activity: facts.vocal_envelope.map(item => ({ kind: item.kind, start_sec: seconds(item.start_sec), end_sec: seconds(item.end_sec) })),
    aspect: facts.aspect, type: facts.type, singer_mode: facts.singer_mode,
    singers: facts.singers.map(singer => ({ subject_id: singer.subject_id, name: singer.name, voice_tags: singer.voice_tags, card_summary: singer.card_summary })),
    styles: facts.styles.map(style => ({ name: style.name, prompt_lines: style.prompt_lines })),
    notes: facts.notes, limits: facts.limits,
    ...(facts.preparation ? { outline: facts.preparation.outline, lip_sync_ratio: facts.preparation.lip_sync_ratio, preflight_policy: facts.preparation.preflight_policy, assets: facts.preparation.assets.map(({ asset_id, kind, description }) => ({ asset_id, kind, description })) } : {}),
  };
}

const EXAMPLE = {
  schema: "mv-director-draft-v1",
  concept: "一句话说清这支 MV 讲什么、用什么画面推进",
  singer_choice: { subject_id: "歌手的 subject_id；不出歌手时为 null", reason: "为什么选 TA（声线、气质与歌的关系）；不出歌手时写原因" },
  shots: [{
    id: "S01", start_sec: 0, end_sec: 0, kind: "lip_sync", lyric: "这一镜唱的歌词原文，没有就 null",
    keyframe: { route: "singer_edit", prompt: "首帧画面：人物、场景、光线、构图（20–1200 字）" },
    motion_prompt: "English prose: what happens in the shot, action beats, light (20–1500 chars)",
    start_state: "首帧中实际可见的起始姿态、人物位置和道具朝向", end_state: "动作完成后观众可见的新状态",
    connection: { mode: "opening", reason: "首镜建立人物、空间与时间" },
    camera: "slow push in", goal: "这一镜给观众看什么（一句话，写目的）",
  }],
};

/** The user changed the storyboard on the page: the draft that stands there, and what they changed. The director answers with the whole draft again. */
export interface DirectorReplan {
  draft: MvDirectorDraft;
  edits: MvStoryboardShotEdit[];
  note: string | null;
}
/** One line per edited shot, in the words the page uses ("S02：开对口型；说明「…」"). */
export function describeReplanEdits(replan: Pick<DirectorReplan, "edits" | "note">): string[] {
  const lines = replan.edits.map(edit => {
    const parts: string[] = [];
    if (edit.lip_sync !== undefined) parts.push(edit.lip_sync ? "开对口型" : "关对口型");
    if (edit.note !== undefined) parts.push(`说明「${edit.note}」`);
    if (edit.person_asset_id !== undefined) parts.push(edit.person_asset_id === null ? "无人物，移除人物动作和唱歌描述" : `人物改为 ${edit.person_asset_id}`);
    if (edit.supporting_person_asset_ids !== undefined) parts.push(`配角改为 ${edit.supporting_person_asset_ids.join("、") || "无"}（仅反应、不演唱）`);
    if (edit.scene_asset_id !== undefined) parts.push(`场景改为 ${edit.scene_asset_id}`);
    if (edit.regenerate_frame) parts.push("重新生成首帧");
    if (edit.regenerate_video) parts.push("重新生成视频");
    return `${edit.shot_id}：${parts.join("；")}`;
  });
  if (replan.note) lines.push(`整体说明：「${replan.note}」`);
  return lines;
}

export interface DirectorPromptInput {
  skill_text: string;
  facts: MvDirectorFacts;
  attempt: number;
  /** The findings of the previous try (and its draft), when there was one. */
  previous: { findings: MvDirectorFinding[]; draft: MvDirectorDraft | null; parse_error: string | null } | null;
  /** Set when this is a replan after the user's page edits (the first try has no previous findings, but has this). */
  replan?: DirectorReplan | null;
}

export function buildDirectorPrompt(input: DirectorPromptInput): string {
  const { facts } = input, view = directorView(facts);
  const rules = [
    `只输出一个 JSON 对象（不要 Markdown 围栏，不要解释），字段如下；shots 为 3–${facts.limits.max_shots} 个，一镜一张首帧。`,
    "保持输出紧凑：keyframe.prompt 建议80–200字，motion_prompt 建议100–350英文字符，start_state和end_state各用一两句；不要逐镜重复完整资产描述，保留动作起止、接触和运镜必需信息。",
    facts.window.scope === "full" ? "本次为整首歌 MV：覆盖整首歌曲，保留前奏、间奏和尾奏，不得缩成短片段。" : "本次为推荐片段 MV：只制作已选定的音乐窗口。",
    "先将大纲段落、具体画面动作与歌曲段落对应，再按动作完成、歌词句界、乐句转折或场景变化确定切点；镜头时长动态决定，禁止固定秒数或等分窗口凑镜头。相同情节可跨多个乐句；超过单镜生成上限时用有明确剪辑关系的覆盖镜头或时空跳转拆分。goal 写明对应的大纲情节或音乐变化。",
    `时间一律写秒，落在 window_sec 内；镜头首尾相接、覆盖整个窗口；不要写帧号、方案 JSON 或素材 material_id。${facts.preparation ? "每镜 scene_asset_id 必须选 assets 中的场景，person_asset_id 选本镜主角或 null，supporting_person_asset_ids 可选最多两名已确认配角且不得重复；对口型只能由 person_asset_id 主角演唱。无主角时配角必须为空。" : "参考图由 Runtime 编译。"}`,
    `每镜 ${facts.limits.min_shot_sec}–${facts.limits.max_shot_sec} 秒；对口型镜头（kind=lip_sync）只放在 vocal_activity 里 kind=sung 的时段，lyric 写这一镜开口唱的歌词原文（取自 lyric_lines）；没有人声的时段用 act 镜头。`,
    "keyframe.route：t2i = 全新画面（场景、道具、空镜）；singer_edit = 用歌手已确认的人像编辑进场景（只要歌手出镜就用它）。motion_prompt 与 camera 用英文；其余用中文。",
    facts.preparation ? "依据已确认大纲和音乐范围拆镜，不限定 MV 类型；人物逐镜可选，无人物必须 act，只有有人物且需要唱歌时才选 lip_sync；有人物但不对口型时只表演，不唱词。singer_choice.subject_id 固定 null，人物形象和场景都由 assets 引用绑定。"
      : facts.singer_mode === "scene_only" ? "这是纯场景 MV：不出歌手，所有镜头都是 act + t2i，singer_choice.subject_id 填 null。"
      : facts.singer_mode === "fixed" ? `歌手已指定为 ${facts.singers[0]?.name ?? ""}（${facts.singers[0]?.subject_id ?? ""}），singer_choice 必须选 TA。`
        : facts.singers.length ? "从 singers 里选一位，singer_choice.subject_id 填 TA，reason 写选择理由（声线、气质）。" : "singers 为空：不出歌手，singer_choice.subject_id 填 null。",
    facts.preparation ? "首帧描述以所选实际资产为准，不引入未确认人物或场景。每镜只出一张连续完整画面，同时作为分镜预览和视频首帧。" : facts.type === "singing" ? "演唱 MV：至少要有一个对口型镜头。" : "故事 MV：以画面叙事为主，对口型镜头只在确实有人开口唱的地方出现。",
    "每镜写 connection：首镜 opening，其余 coverage（反打、细节或重新建立空间）、time_change 或 space_change；reason 写前镜到本镜明确的时空与剪辑关系，coverage 也须保持轴线、视线、道具和动作相位。不用相同场景名称冒充状态连续。当前 MV 执行路线独立生成每镜，不能使用 continuation；连续动作必须另走绑定前序实际产物与 Latent 的续接能力，不得预估上一镜末态后独立生成下一镜。",
    "人物表演按短剧方法组织：规定情境、人物目标、注意对象、动作触发、克制与释放，落为可见动作；演唱也应有自然视线、呼吸和重心变化，不要板直正面站着只动嘴，不固定堆叠眨眼、晃肩或摸头发。每镜最多三人，唱词只给明确的主唱，其他人物只反应，严禁串嘴；只有实际引用支持的人物才能出镜。",
    "演唱首帧就安排自然微侧身或略带侧角的正脸，嘴部保持清楚；身体与面部可有不同朝向，视线有具体注意对象。动态延续实际起态，以乐句或情境触发克制的转头、目光或重心变化，避免全程对称正面、双肩摆平、直立只动嘴。轻微斜侧是表演选择，不用画面旋转、相机推近、反复歪头或机械摇摆冒充人物表演；不要求所有镜头同一角度。",
    "唱与演按歌词句分：主唱在镜头前开口唱的句子要唱完整句，副歌最后一句也要在镜头前唱完，不在句中把口型切成画外音；有人声而用 act 的镜头，不给主唱看得清嘴的正脸中近景（观众会以为口型没对上），改用背影、侧背、远景、手部或空镜，或者把这一镜改成对口型。",
    "motion_prompt 只写首帧里看得到的人、物和空间，不写首帧外的东西（另一处地点、首帧里没有的电梯、城市散景等）：模型会拉远、切镜或叠化去拍它，造成镜内硬切或叠化。",
    "演唱分镜有空间和时长条件时优先安排少量真实位移，例如沿既有走廊或桥面慢走、边走边唱，再自然停下。写清实际起点、可走路径、方向和停点，动作从首帧发展；相机可轻跟拍或侧移，人物位移与相机运动分别描述，保持嘴部可辨及轴线稳定。不强制每镜走动，不让人物穿障碍、突然反向或用镜内切换冒充位移。",
  ];
  if (facts.preparation?.preflight_policy) rules.push("每镜写start_state和end_state，首帧只画起始状态；运动描述须从同一状态开始。写清手从哪侧进入、属于谁、道具朝向及接触位置。手机屏幕朝角色，不把无可读文字写成白色亮屏。避免重复身体、无法解释的倒影、已按下却描述未触碰；对复杂屏幕和光影，优先选择可稳定表达的机位。人物必须保持18–25岁成年人且视觉年轻自然漂亮。每镜说明新增何种可见信息，高潮不能只靠形容词。");
  if (facts.preparation?.lip_sync_ratio !== undefined) rules.push(`本次对口型交付时长严格占完整音乐窗口的${facts.preparation.lip_sync_ratio * 100}%，目标${Math.round((facts.window.end_frame - facts.window.start_frame) * facts.preparation.lip_sync_ratio)}帧，允许1帧误差（24fps）。按原曲歌词选择合适的演唱段落，不以镜头数量计算，不含生成头尾余量；其余镜头只表演、无声交付。`);
  const parts = [
    "你是 MV 导演。下面先给你导演 Skill（创作与镜头语言的准则），再给这一首歌的事实，最后是你必须按它回答的草稿格式。",
    "优先级：本消息里的“草稿格式”和“规则”高于 Skill 里关于方案 JSON、帧号、素材引用的任何写法——那些由 Runtime 编译，你只写创作内容。",
    `# 导演 Skill\n${input.skill_text.trim()}`,
    `# 这一首歌的事实\n${JSON.stringify(view, null, 1)}`,
    `# 规则\n${rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}`,
    `# 草稿格式（示例，只看结构）\n${JSON.stringify(facts.preparation ? { ...EXAMPLE, singer_choice: { subject_id: null, reason: "逐镜选择人物" }, shots: EXAMPLE.shots.map(shot => ({ ...shot, scene_asset_id: "已确认场景的 asset_id", person_asset_id: null, kind: "act" })) } : EXAMPLE, null, 1)}`,
  ];
  if (input.replan) {
    parts.push([
      "# 用户在页面上改了分镜，这是重排",
      "用户看过页面上的分镜后做了这些修改：",
      ...describeReplanEdits(input.replan).map(line => `- ${line}`),
      "这一次照用户的修改重出整个草稿：被点名的镜头按修改来；没被点名的镜头原样保留（镜头编号、起止时间、首帧描述和 motion_prompt 都不要动，这样它们的首帧不用重新生成）；镜头划分尽量不动。",
      facts.preparation ? "人物、场景和口型修改必须重写该镜的首帧及动作描述，与新设置一致；无人物不得描述人物，关口型不得描述唱歌或歌词嘴型。开口型必须有人物且在 sung 时段。保持所有镜头编号和起止时间，未选镜头由 Runtime 原样保留。" : "开对口型的镜头必须落在 vocal_activity 里 kind=sung 的时段，歌手要出镜（keyframe.route 用 singer_edit，singer_choice 选定歌手）；做不到的修改，就近照用户的意图处理，并把原因写在那一镜的 rationale 里。",
      "页面上现在的草稿：", JSON.stringify(input.replan.draft),
    ].join("\n"));
  }
  if (input.previous) {
    const lines = input.previous.parse_error ? [`上一次的回答无法使用：${input.previous.parse_error}`]
      : input.previous.findings.map(finding => `- ${finding.shot_id ? `${finding.shot_id}：` : ""}${finding.message}`);
    parts.push(`# 上一次（第 ${input.attempt - 1} 次）的问题，这一次要改掉\n${lines.slice(0, 20).join("\n")}${input.previous.draft ? `\n\n上一次的草稿（可在它的基础上改）：\n${JSON.stringify(input.previous.draft)}` : ""}`);
  }
  parts.push(`这是第 ${input.attempt} 次尝试。现在输出 JSON。`);
  return parts.join("\n\n");
}

// ---- the first pass of a structured outline (mv-outline-v2, plan section 6.4) ---------------------------------------------------------------------------

/**
 * What the director sees of a structured outline: the people and scenes once (their confirmed assets' descriptions), then one entry per segment with everything the outline fixed (time,
 * music, sing or act, the lines it owns and whether they are sung on camera, scene, people, states, action, beat, camera, link, and whether the mouth must stay out of view).
 */
export function directorSegmentsView(facts: MvDirectorFacts): Record<string, unknown> {
  const preparation = facts.preparation, structure = preparation?.outline.structure;
  if (!preparation || !structure) return directorView(facts);
  const seconds = (value: number): number => Math.round(value * 100) / 100, map = preparation.outline_assets ?? {};
  const described = (ref: string): string => preparation.assets.find(asset => asset.asset_id === map[ref])?.description ?? "";
  const segments = mvOutlineSegmentFacts(structure, facts);
  return {
    song: { ...facts.song, duration_sec: seconds(facts.song.duration_sec) },
    window_sec: { start: seconds(facts.window.start_sec), end: seconds(facts.window.end_sec) },
    aspect: facts.aspect, styles: facts.styles.map(style => ({ name: style.name, prompt_lines: style.prompt_lines })), notes: facts.notes,
    logline: structure.logline,
    people: structure.characters.map(person => ({ id: person.id, asset_id: map[person.id] ?? null, role: person.role, description: described(person.id) })),
    scenes: structure.scenes.map(scene => ({ id: scene.id, asset_id: map[scene.id] ?? null, name: scene.name, description: described(scene.id), layout: scene.layout })),
    segments: structure.segments.map((segment, index) => ({
      shot: `S${String(index + 1).padStart(2, "0")}`, segment: segment.id ?? null, start_sec: segment.start_sec, end_sec: segment.end_sec,
      music: MV_OUTLINE_MUSIC_LABELS[segment.music], performance: segment.performance,
      lyrics: (segments[index]?.lines ?? []).map(line => ({ text: line.text, voice: segment.performance === "sing" ? "唱" : "画外" })),
      scene: segment.scene, people: segment.people, beat: segment.beat, action: segment.action, start_state: segment.start_state, end_state: segment.end_state, camera: segment.camera,
      ...(segment.emotion ? { emotion: segment.emotion } : {}), link: { change: segment.link.change ?? [], reason: segment.link.reason ?? "" }, hidden_mouth: segments[index]?.hidden_mouth ?? false,
    })),
  };
}

const CREATIVE_EXAMPLE = {
  schema: "mv-director-creative-v1",
  shots: [{ id: "S01", keyframe_prompt: "首帧画面：这一段 start_state 那一刻的人物、场景、光线、构图（20–1200 字）", motion_prompt: "English prose: what happens from the start state to the end state, action beats, light (20–1500 chars)", camera: "slow push in" }],
};

/** The shots a replan after an edited outline rewrites (`rebaseMvDirectorDraft`): the carried-over draft, the shots to redo and, per shot, what changed in its segment (field labels). */
export interface DirectorRedo { draft: MvDirectorDraft; shots: string[]; changes: Record<string, string[]> }

type View = Record<string, unknown>;
/**
 * Every shot as the carried-over draft has it. A person, scene or sing/act choice made on the storyboard page stays when the outline edit left that field alone, and so do the start and end
 * states and the goal a replan from the page wrote (`rebaseMvDirectorDraft`); the compile follows the draft (its key frame references, its lip sync, its hidden-mouth line, its action start
 * and end), so the director must be shown each shot's own people, scene, performance (as the compile decides it), lyric voices, hidden mouth, states and beat, not the segment's: the shots
 * it rewrites, and the kept shots it writes them next to. People and scenes the outline does not name get entries of their own (id = asset id). A shot that is exactly its segment is not
 * listed. `shots` are the shots to rewrite that differ from their segment.
 */
function draftedSetup(facts: MvDirectorFacts, redo: DirectorRedo): { overrides: Record<string, View>; people: View[]; scenes: View[]; shots: string[] } {
  const out: { overrides: Record<string, View>; people: View[]; scenes: View[]; shots: string[] } = { overrides: {}, people: [], scenes: [], shots: [] };
  const preparation = facts.preparation, structure = preparation?.outline.structure;
  if (!preparation || !structure) return out;
  const map = preparation.outline_assets ?? {}, idOf = (assetId: string): string | null => Object.keys(map).find(key => map[key] === assetId) ?? null;
  const described = (assetId: string): string => preparation.assets.find(asset => asset.asset_id === assetId)?.description ?? "";
  const leads = new Set(structure.characters.filter(person => person.role === "lead_singer").map(person => map[person.id]).filter((id): id is string => Boolean(id)));
  const segmentFacts = mvOutlineSegmentFacts(structure, facts), sung = mvOutlineTimeline({ window: facts.window, vocal_envelope: facts.vocal_envelope }).sung;
  // Sing or act as the compile makes it: a lip-sync shot over too little singing is acted (`lip_sync_demoted`), and its hidden mouth and lyric voices follow from that.
  const performed = new Map((compileMvDirectorDraft(redo.draft, facts).skeleton?.shots ?? []).map(shot => [shot.id, shot.performance]));
  structure.segments.forEach((segment, index) => {
    const id = `S${String(index + 1).padStart(2, "0")}`, shot = redo.draft.shots.find(item => item.id === id);
    if (!shot) return;
    const assets = [shot.person_asset_id, ...(shot.supporting_person_asset_ids ?? [])].filter((item): item is string => typeof item === "string");
    const people = assets.map(asset => idOf(asset) ?? asset), scene = shot.scene_asset_id ? idOf(shot.scene_asset_id) ?? shot.scene_asset_id : segment.scene;
    const performance = performed.get(id) === "sing" || (!performed.has(id) && shot.kind === "lip_sync") ? "sing" as const : "act" as const;
    const setup = JSON.stringify(people) !== JSON.stringify(segment.people) || scene !== segment.scene || performance !== segment.performance;
    // A draft without states (an outline without the preflight policy) shows the segment's: the compile does not put them into its prompts then.
    const states = { beat: shot.goal.trim() || segment.beat.trim(), start_state: shot.start_state?.trim() || segment.start_state.trim(), end_state: shot.end_state?.trim() || segment.end_state.trim() };
    const written = states.beat !== segment.beat.trim() || states.start_state !== segment.start_state.trim() || states.end_state !== segment.end_state.trim();
    if (!setup && !written) return;
    if (setup) {
      for (const asset of assets) if (!idOf(asset) && !out.people.some(item => item.id === asset)) out.people.push({ id: asset, asset_id: asset, role: "actor", description: described(asset) });
      if (shot.scene_asset_id && !idOf(shot.scene_asset_id) && !out.scenes.some(item => item.id === shot.scene_asset_id)) out.scenes.push({ id: shot.scene_asset_id, asset_id: shot.scene_asset_id, name: "", description: described(shot.scene_asset_id), layout: "" });
    }
    const frames = segmentFacts[index]!.frames;
    out.overrides[id] = {
      ...(setup ? { people, scene, performance, lyrics: segmentFacts[index]!.lines.map(line => ({ text: line.text, voice: performance === "sing" ? "唱" : "画外" })),
        hidden_mouth: mvOutlineHiddenMouth({ performance, has_lead_singer: assets.some(asset => leads.has(asset)), frames, sung }) } : {}),
      ...(written ? states : {}),
    };
    if (redo.shots.includes(id)) out.shots.push(id);
  });
  return out;
}

export interface DirectorCreativePromptInput {
  skill_text: string;
  facts: MvDirectorFacts;
  attempt: number;
  /** The findings of the previous try, when there was one (every finding is listed: an answer that did not assemble names each missing or extra shot). */
  previous: { findings: MvDirectorFinding[] } | null;
  /** Set when the user edited the outline after the storyboard was pushed: only these shots are written, the others stay as they are. */
  redo?: DirectorRedo | null;
}

/**
 * The prompt of a structured outline's first director pass: the outline already fixed cuts, lengths, who is on screen, sing or act and the links, so the director writes only each shot's
 * key frame prompt, motion prompt and camera (the Runtime assembles the draft, `assembleMvDirectorDraft`). Rules 1, 2, 9, 11, 12, 14, 15 and 16 of `buildDirectorPrompt` stay (2 and 16
 * reworded where the outline now supplies the states); the rules about cutting, lengths, lip sync and links do not apply. With `redo` it is the rewrite of the changed shots after an outline
 * edit: every segment shows its shot as the carried-over draft has it (`draftedSetup`), the segments to rewrite are marked (`rewrite: true`), the answer lists only them, and the prompt
 * shows what changed, how each shot was written before and the kept shots beside them.
 */
export function buildDirectorCreativePrompt(input: DirectorCreativePromptInput): string {
  const { facts, redo } = input, count = facts.preparation?.outline.structure?.segments.length ?? 0, base = directorSegmentsView(facts);
  const marked = new Set(redo?.shots ?? []), drafted = redo ? draftedSetup(facts, redo) : null;
  const view = redo && drafted && Array.isArray(base.segments) ? {
    ...base,
    ...(drafted.people.length && Array.isArray(base.people) ? { people: [...base.people, ...drafted.people] } : {}),
    ...(drafted.scenes.length && Array.isArray(base.scenes) ? { scenes: [...base.scenes, ...drafted.scenes] } : {}),
    segments: (base.segments as View[]).map(segment => ({ ...segment, ...(drafted.overrides[String(segment.shot)] ?? {}), ...(marked.has(String(segment.shot)) ? { rewrite: true } : {}) })),
  } : base;
  const rules = [
    redo ? `只输出一个 JSON 对象（不要 Markdown 围栏，不要解释），格式见下。这次只重写 ${redo.shots.join("、")}（segments 里 rewrite=true 的 ${redo.shots.length} 段）：shots 只列这 ${redo.shots.length} 个镜头，编号照 segments 里的 shot，不多不少；其余镜头沿用原稿，不要写。`
      : `只输出一个 JSON 对象（不要 Markdown 围栏，不要解释），格式见下。shots 与 segments 一一对应：S01 对应第一段，依次类推，共 ${count} 个，不多不少，不改编号。`,
    "每镜只写三项：keyframe_prompt（首帧画面，中文）、motion_prompt（镜头里发生的事，英文）、camera（机位与运镜，英文，200 字符以内）。保持输出紧凑：keyframe_prompt 建议80–200字，motion_prompt 建议100–350英文字符；不要逐镜重复完整资产描述，保留动作起止、接触和运镜必需信息。",
    "切点、时长、每段唱还是演、谁出镜、用哪个场景、镜与镜的关系，都已在大纲里定好并经用户确认，由 Runtime 照大纲拼进分镜：你不写时间、kind、资产或 connection，也不改它们。导演 Skill 里关于决定切点、镜头时长、口型分配和镜间关系的部分，本次不适用。",
    "keyframe_prompt 画这一段 start_state 那一刻：人物和场景照 people、scenes 里的描述写，构图符合这一段的 camera。motion_prompt 从 start_state 写到 end_state，把 action 落成看得见的动作，体现 beat 和 emotion。camera 可以细化这一段的 camera，不改变它的意思。",
    "首帧描述以所选实际资产为准，不引入未确认人物或场景。每镜只出一张连续完整画面，同时作为分镜预览和视频首帧。",
    "人物表演按短剧方法组织：规定情境、人物目标、注意对象、动作触发、克制与释放，落为可见动作；演唱也应有自然视线、呼吸和重心变化，不要板直正面站着只动嘴，不固定堆叠眨眼、晃肩或摸头发。每镜最多三人，唱词只给明确的主唱，其他人物只反应，严禁串嘴；只有实际引用支持的人物才能出镜。",
    "演唱首帧就安排自然微侧身或略带侧角的正脸，嘴部保持清楚；身体与面部可有不同朝向，视线有具体注意对象。动态延续实际起态，以乐句或情境触发克制的转头、目光或重心变化，避免全程对称正面、双肩摆平、直立只动嘴。轻微斜侧是表演选择，不用画面旋转、相机推近、反复歪头或机械摇摆冒充人物表演；不要求所有镜头同一角度。",
    "motion_prompt 只写首帧里看得到的人、物和空间，不写首帧外的东西（另一处地点、首帧里没有的电梯、城市散景等）：模型会拉远、切镜或叠化去拍它，造成镜内硬切或叠化。",
    "演唱分镜有空间和时长条件时优先安排少量真实位移，例如沿既有走廊或桥面慢走、边走边唱，再自然停下。写清实际起点、可走路径、方向和停点，动作从首帧发展；相机可轻跟拍或侧移，人物位移与相机运动分别描述，保持嘴部可辨及轴线稳定。不强制每镜走动，不让人物穿障碍、突然反向或用镜内切换冒充位移。",
    "performance=sing 的段：people 里第一位在镜头前开口唱 lyrics 里标“唱”的句子，其余人只反应、不唱。performance=act 的段只表演，不写唱歌或歌词嘴型；lyrics 里标“画外”的句子是画外音。",
    "hidden_mouth=true 的段有人声，但画面里的人不唱：Runtime 会在首帧和 motion_prompt 前面加一句“只以背影、侧背或远景出现，嘴部不入画”。你写的内容要与它一致，不写正脸、面部特写或嘴部。",
  ];
  if (facts.preparation?.preflight_policy) rules.push("首帧只画起始状态（start_state）；运动描述须从同一状态开始，到 end_state 结束。写清手从哪侧进入、属于谁、道具朝向及接触位置。手机屏幕朝角色，不把无可读文字写成白色亮屏。避免重复身体、无法解释的倒影、已按下却描述未触碰；对复杂屏幕和光影，优先选择可稳定表达的机位。人物必须保持18–25岁成年人且视觉年轻自然漂亮。每镜说明新增何种可见信息，高潮不能只靠形容词。");
  const parts: string[] = [
    "你是 MV 导演。下面先给你导演 Skill（创作与镜头语言的准则），再给这一首歌已确认的大纲段落和人物、场景，最后是你必须按它回答的格式。",
    "优先级：本消息里的“格式”和“规则”高于 Skill 里关于方案 JSON、帧号、素材引用、切点、时长、口型分配和镜间关系的任何写法：那些由大纲和 Runtime 决定，你只写每镜的画面、动作和机位。",
    `# 导演 Skill\n${input.skill_text.trim()}`,
    `# 这一首歌的事实与已确认的大纲\n${JSON.stringify(view, null, 1)}`,
    `# 规则\n${rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}`,
    `# 回答格式（示例，只看结构）\n${JSON.stringify(CREATIVE_EXAMPLE, null, 1)}`,
  ];
  if (redo) {
    const creativeOf = (id: string) => { const shot = redo.draft.shots.find(item => item.id === id); return shot ? { id, keyframe_prompt: shot.keyframe.prompt, motion_prompt: shot.motion_prompt, camera: shot.camera } : null; };
    const ids = redo.draft.shots.map(shot => shot.id);
    const beside = [...new Set(redo.shots.flatMap(id => [ids[ids.indexOf(id) - 1], ids[ids.indexOf(id) + 1]]))].filter((id): id is string => Boolean(id) && !marked.has(id!)).sort();
    parts.push([
      "# 这是改大纲后的局部重写",
      "用户在分镜推出以后改了大纲。下面这些段落的内容变了，只重写它们对应的镜头：",
      ...redo.shots.map(id => `- ${id}：${(redo.changes[id] ?? []).join("、") || "内容有变化"}`),
      ...(drafted?.shots.length ? [`${drafted.shots.join("、")} 的人物、场景、唱演或起止状态是在分镜页上定的，这次沿用：segments 里这几段的 people、scene、performance、start_state、end_state、beat 已按分镜页写，照它们画，不要换回大纲原来的设定。`] : []),
      "这些镜头原来的写法（只作参考；与修改后的段落冲突的地方一律按新段落写）：", JSON.stringify(redo.shots.map(creativeOf).filter(Boolean)),
      ...(beside.length ? ["前后沿用的镜头（衔接参考，不要改写它们，也不要列进回答）：", JSON.stringify(beside.map(creativeOf).filter(Boolean))] : []),
    ].join("\n"));
  }
  if (input.previous?.findings.length)
    parts.push(`# 上一次（第 ${input.attempt - 1} 次）的问题，这一次要改掉\n${input.previous.findings.slice(0, 20).map(finding => `- ${finding.shot_id ? `${finding.shot_id}：` : ""}${finding.message}`).join("\n")}`);
  parts.push(`这是第 ${input.attempt} 次尝试。现在输出 JSON。`);
  return parts.join("\n\n");
}
