import type { CommandSpec, FlagSpec } from '../command-spec.ts';
import type { GeneralHelpNote } from '../general-help-types.ts';

// Metadata only (no handlers): the handlers are in common-commands.ts, the logic in autopilot/commands.ts and autopilot/result.ts.
const pos = (...names: string[]) => ({ min: names.length, max: names.length, names });
const str = (description: string, required = false): FlagSpec => ({ type: 'string', description, ...(required ? { required } : {}) });
const int = (description: string): FlagSpec => ({ type: 'int', description });
const bool = (description: string): FlagSpec => ({ type: 'bool', description });
type ObjectSpec = (value: Pick<CommandSpec, 'usage' | 'description' | 'effect'> & Partial<CommandSpec>) => CommandSpec;

/** What the refusal of `autopilot confirm` tells an agent (HUMAN_ONLY_FIX). */
export const AUTOPILOT_HUMAN_ONLY_FIX: Record<string, string> = {
  'autopilot confirm': '只有你本人能在「制作」页点「确认费用并开工」，加预算和再来一轮也一样；用 acp autopilot get <id> 看现在等的是什么。',
};

const SINCE = '2026-11-11';
const PHASE_NOTE = '制作状态和编排由 Runtime 持久化；界面、CLI 和 SDK 读取同一接口。新 MV 用 script_first 九步，历史制作沿用原流程';
const REVISION = int('这次操作基于的制作版本（revision）；省略时先读一次当前版本再用它，版本已变会被拒绝（409）');
const WAIT_FLAGS: Record<string, FlagSpec> = {
  'until-change': bool('状态、版本、轮次或所等的事一变就返回（每次读取向 stderr 写一行 JSON 进度），不加就只读一次'),
  'max-minutes': int('等变化的最长分钟数（给了就进入等待模式；默认 20）'),
  interval: int('等待模式下两次读取之间的秒数，默认 15，最少 1'),
};

/** `acp autopilot ...`: the production autopilot, from creating a draft to delivery. Agents create and watch; the user confirms the start on the page. */
export function autopilotCommandSpecs(spec: ObjectSpec, exits: (ok?: string) => Record<string, string>): Record<string, CommandSpec> {
  return {
    'autopilot estimate': spec({ usage: 'autopilot estimate --input-file <brief.json>', effect: 'read', since: SINCE, input_schema: 'AutopilotBrief', output_schema: 'AutopilotEstimate',
      description: '只读：一份制作需求（MV 或漫剧的 brief）开工后最多会花多少：模型调用次数上限、MV 关键帧张数上限、漫剧本集预算上限和逐项区间，以及用户点「确认费用并开工」时确认的就是这份上限（digest 绑定需求和费率卡）。估算不是报价：MV 的视频生成报价在用户确认分镜时才单独给出。' }),
    'autopilot create': spec({ usage: 'autopilot create --input-file <brief.json> [--idempotency-key <key>]', effect: 'runtime_write', since: SINCE, input_schema: 'AutopilotBrief', output_schema: 'CreateAutopilotProductionResult',
      flags: { 'idempotency-key': str('幂等键（8–120 字符）；省略时用需求内容的指纹，所以原样重跑同一条命令得到同一个制作（reused:true），不会建第二个') },
      exit_codes: { ...exits(), '21': '等用户：制作已建成草稿，只有用户本人能在页面点「确认费用并开工」；next.actor 是 user，用 next.command 看进展，不催、不代点' },
      description: '创建一个制作草稿（MV 或漫剧）：建好就出现在「制作」页的列表里，状态 draft，等用户在页面上看估算后点「确认费用并开工」才会开工；Agent 能建草稿，不能确认。同一个幂等键同一份需求返回已有制作（reused:true），同键不同需求被拒绝；同一首歌同一画幅已有未结束的 MV 制作也被拒绝。' }),
    'autopilot list': spec({ usage: 'autopilot list [--state <state>] [--kind <mv|drama>] [--limit <n>]', effect: 'read', since: SINCE, output_schema: 'AutopilotList',
      flags: { state: str('只看这个状态：draft | queued | running | waiting_user | waiting_agent | blocked | paused | delivered | completed | failed'), kind: str('只看 mv 或 drama'), limit: int('最多返回几条，1–200') },
      description: '只读：制作列表，最新的在前。每条有 production_id、种类、标题、状态、它在等什么（waiting_kind / waiting_label）和关联的歌曲、项目、运行。找「需要我」的制作用 --state waiting_user；换 Agent 接手前先看它。' }),
    'autopilot get': spec({ usage: 'autopilot get <production_id> [--until-change] [--max-minutes <n>] [--interval <秒>]', effect: 'read', since: SINCE, positional: pos('production_id'), output_schema: 'AutopilotProductionView', flags: WAIT_FLAGS,
      exit_codes: { ...exits(), '21': '等用户：草稿等用户确认开工，或停在用户的决定上（人工门、加预算、再来一轮、歌手形象）；next 写明在哪里点什么，不催、不代点',
        '24': '进行中：Runtime 正在自动制作；next.command 是 acp autopilot get <id> --until-change，不要自己重复推进',
        '25': '结果未知：制作正在只读对账一个结果未知的作业，不会重提；等对账结束再看' },
      description: '只读：一个制作的完整状态：新 MV 为 9 步，历史 MV 和短剧为 8 步，各步含作业行、等待事项、用量和关联来源。退出码按状态：等用户 21、进行中 24、对账中 25，其余 0（已完成、失败、暂停等读 state）。加 --until-change 等到状态一变再返回。' }),
    'autopilot events': spec({ usage: 'autopilot events <production_id> [--after <seq>] [--limit <n>]', effect: 'read', since: SINCE, positional: pos('production_id'), output_schema: 'AutopilotEventPage',
      flags: { after: int('只看这个序号之后的事件（上一次读到的 next_after）'), limit: int('最多返回几条，1–500，默认 100') },
      description: '只读：一个制作的事件流水（只追加）：状态变化、作业开始与结果、重试和下次重试时间、告警。用 next_after 做游标接着读；has_more 为 true 时再读一次。' }),
    'autopilot drive': spec({ usage: 'autopilot drive <production_id>', effect: 'runtime_write', since: SINCE, positional: pos('production_id'), output_schema: 'DriveAutopilotResult',
      exit_codes: { ...exits(), '24': '进行中：驱动已被唤醒，制作正在自动进行；next.command 等状态变化' },
      description: '唤醒一个制作的驱动，只此而已：它不会启动规划器本来不会启动的东西，也不替用户确认任何事。制作被环境挡住（blocked）修好后用它续跑；Runtime 每 60 秒也会自己巡检一次。草稿、暂停和已结束的制作不会被驱动（accepted:false）。' }),
    'autopilot pause': spec({ usage: 'autopilot pause <production_id> [--expected-revision <n>]', effect: 'runtime_write', since: SINCE, positional: pos('production_id'), output_schema: 'AutopilotProductionView', flags: { 'expected-revision': REVISION },
      description: '暂停一个制作：不再发新的作业，正在跑的作业照常收尾。用 acp autopilot resume 继续。已完成或失败的制作不能再改（409 AUTOPILOT_PRODUCTION_FINAL）。' }),
    'autopilot resume': spec({ usage: 'autopilot resume <production_id> [--expected-revision <n>]', effect: 'runtime_write', since: SINCE, positional: pos('production_id'), output_schema: 'AutopilotProductionView', flags: { 'expected-revision': REVISION },
      description: '继续一个暂停的制作，驱动按当前事实接着往下做；不会越过用户已经确认的步骤，也不会替用户确认。' }),
    'autopilot end': spec({ usage: 'autopilot end <production_id> --reason <text> --user-words <text> [--expected-revision <n>]', effect: 'runtime_write', since: SINCE, positional: pos('production_id'), output_schema: 'AutopilotProductionView',
      flags: { reason: str('结束的原因（给人看，最多 500 字）', true), 'user-words': str('用户原话（最多 500 字）：只有用户决定结束才能结束，先例是 mv close', true), 'expected-revision': REVISION },
      description: '结束一个制作，结果记为失败（end_reason=user_ended），不能再改：必须带用户的原话，Agent 不能自己决定放弃。已经花掉的钱和已经生成的素材原样保留。' }),
    'autopilot confirm': spec({ usage: 'autopilot confirm <production_id>', effect: 'human_only', since: SINCE, positional: pos('production_id'), output_schema: 'ConfirmAutopilotResult', exit_codes: { '22': 'AGENT_POLICY_VIOLATION：human_only 命令，CLI 一律拒绝执行（不发出任何请求）' },
      description: '确认费用并开工、加预算、再来一轮：只有用户本人能在「制作」页点按钮完成，CLI 一律拒绝执行（退出码 22，不发出任何请求）。先用 acp autopilot get <id> 读出现在等的是什么（waiting.kind、估算和上限），讲给用户，再请用户去页面点。' }),
  };
}

const example = (description: string, args: string[], input?: unknown): NonNullable<GeneralHelpNote['examples']>[number] => ({ description, args, ...(input === undefined ? {} : { input }) });
const MV_BRIEF = { kind: 'mv', flow_version: 'script_first', song_id: 'song_example', aspect: '9:16', styles: [], notes: '' };
const DRAMA_BRIEF = { kind: 'drama', title: '末班车站', idea: '一个冬夜里两个陌生人在末班车站相遇的故事', episode_seconds: 60, episodes: 1, aspect: '9:16', styles: [], site: 'auto', budget_coins: 500, storyboard_review_stop: false };
const WAITING_NOTE = '21 等用户：不催、不代点，告诉用户去「制作」页点什么；用户做完后 acp autopilot get <id> --until-change 会返回。';
const ID_NOTE = 'TASK_NOT_FOUND（退出 4）：制作 id 写错；acp autopilot list 找真实的 id（形如 ap_<uuid>）。';

export const AUTOPILOT_HELP: Record<string, GeneralHelpNote> = {
  'autopilot estimate': {
    request_kind: 'json',
    response_description: 'AutopilotEstimate：caps（模型调用、关键帧、漫剧币数上限）、items（逐项数量与币数区间、在哪一步确认、依据）、digest（绑定需求与费率卡）、disclaimer “估算，不是报价”。只读，不创建任何东西。',
    examples: [example('估算新 MV 的开工费用；片段或整曲由范围步骤选择。', ['autopilot', 'estimate', '--input-file', 'brief.json'], MV_BRIEF), example('估算一集 60 秒漫剧。', ['autopilot', 'estimate', '--input-file', 'drama.json'], DRAMA_BRIEF)],
    recovery: [PHASE_NOTE + '。', '需求文件使用 AutopilotBrief。新 MV 先选歌与画幅，在页面选择推荐片段或整曲后核对实际范围的开工估算。'],
  },
  'autopilot create': {
    request_kind: 'json',
    response_description: '{production, reused, state, exit_code, next}：production 是完整服务端状态。新 MV 草稿先等用户选择范围，随后展示开工估算；reused:true 表示同幂等键同需求返回已有制作。草稿退出 21，next.actor=user。',
    examples: [example('为已定稿歌曲建剧本优先的 MV 制作草稿。', ['autopilot', 'create', '--input-file', 'brief.json', '--idempotency-key', 'agent-session-1-mv'], MV_BRIEF), example('建一集漫剧草稿（不给幂等键，用需求指纹）。', ['autopilot', 'create', '--input-file', 'drama.json'], DRAMA_BRIEF)],
    recovery: [PHASE_NOTE + '。', WAITING_NOTE, 'AUTOPILOT_IDEMPOTENCY_CONFLICT：同一个幂等键带了不同的需求；换键，或用原需求重跑。AUTOPILOT_MV_RUN_EXISTS：这首歌这个画幅已有未结束的 MV 制作，去原制作继续（acp autopilot list）。',
      '退出 6 之后原样重跑同一条命令是安全的：幂等键相同，不会建第二个制作。'],
  },
  'autopilot list': {
    request_kind: 'none',
    response_description: '{productions:[{production_id, kind, title, state, revision, round, created_via, waiting_kind, waiting_label, refs, created_at, updated_at}]}，最新的在前；空数组就是没有符合条件的制作。',
    examples: [example('哪些制作在等用户。', ['autopilot', 'list', '--state', 'waiting_user']), example('最近 10 个漫剧制作。', ['autopilot', 'list', '--kind', 'drama', '--limit', '10'])],
    recovery: [PHASE_NOTE + '。', '只读，不改任何东西；状态取值见 --state 的说明。'],
  },
  'autopilot get': {
    request_kind: 'none',
    response_description: 'AutopilotProductionView 加 exit_code 和 next：schema、production_id、kind、state、revision、round、brief、estimate、steps（新 MV 为 9 步，其余为 8 步）、mv_preparation（新 MV 的范围和大纲；新大纲的段落表在 mv_preparation.outline.structure，schema 为 mv-outline-v2：人物、场景和逐段的时间、唱或演、出镜人物、动作与衔接）、waiting、spend、elapsed_ms、refs、end。',
    examples: [example('看一个制作现在在哪一步、等什么。', ['autopilot', 'get', 'ap_example']), example('等用户做完决定、状态一变就返回（最多等 30 分钟）。', ['autopilot', 'get', 'ap_example', '--until-change', '--max-minutes', '30'])],
    recovery: [PHASE_NOTE + '。', WAITING_NOTE, '24 进行中：Runtime 在自动制作，按 next.command 等变化，不要自己再跑一遍同一个流程。25 对账中：不会重提，等对账结束。', ID_NOTE],
  },
  'autopilot events': {
    request_kind: 'none',
    response_description: '{production_id, events:[{seq, type, data, created_at}], next_after, has_more}：事件只追加；next_after 是下一次读的游标。',
    examples: [example('读一个制作的全部事件。', ['autopilot', 'events', 'ap_example']), example('只读上次之后的新事件。', ['autopilot', 'events', 'ap_example', '--after', '12'])],
    recovery: [PHASE_NOTE + '。', ID_NOTE],
  },
  'autopilot drive': {
    request_kind: 'none',
    response_description: '{production_id, state, accepted, detail, exit_code}：accepted:true 表示驱动已被唤醒（进行中的制作退出 24，next.command 等变化）；accepted:false 表示这个制作现在不会被驱动（草稿、暂停或已结束），detail 说明原因。',
    examples: [example('环境修好后让被挡住的制作续跑。', ['autopilot', 'drive', 'ap_example'])],
    recovery: [PHASE_NOTE + '。', '它只唤醒驱动，不会发规划器本来不会发的作业；重复运行安全。', ID_NOTE],
  },
  'autopilot pause': {
    request_kind: 'none',
    response_description: '暂停后的 AutopilotProductionView（state=paused，revision 加 1）。',
    examples: [example('暂停一个制作。', ['autopilot', 'pause', 'ap_example'])],
    recovery: [PHASE_NOTE + '。', 'AUTOPILOT_REVISION_CONFLICT（409）：制作在你读之后变了，重读 acp autopilot get 再决定。AUTOPILOT_PRODUCTION_FINAL（409）：已完成或失败，不能再改。', ID_NOTE],
  },
  'autopilot resume': {
    request_kind: 'none',
    response_description: '继续后的 AutopilotProductionView（驱动按当前事实接着做）。',
    examples: [example('继续一个暂停的制作。', ['autopilot', 'resume', 'ap_example'])],
    recovery: [PHASE_NOTE + '。', 'AUTOPILOT_REVISION_CONFLICT（409）：制作在你读之后变了，重读 acp autopilot get 再决定。', ID_NOTE],
  },
  'autopilot end': {
    request_kind: 'none',
    response_description: '结束后的 AutopilotProductionView（state=failed，end.reason=user_ended，end.user_words 是用户原话）。',
    examples: [example('用户说不做了，结束这个制作。', ['autopilot', 'end', 'ap_example', '--reason', '用户决定不做', '--user-words', '不做了'])],
    recovery: [PHASE_NOTE + '。', '--user-words 必须是用户亲口说的话：没有用户的决定就不要结束。已花的钱和已生成的素材原样保留。', ID_NOTE],
  },
  'autopilot confirm': {
    request_kind: 'none',
    response_description: '总是拒绝（退出码 22）：开工、加预算、再来一轮只能由用户在「制作」页点按钮。CLI 不发出任何请求；用 acp autopilot get <id> 读出等的是什么，讲给用户。',
    examples: [example('这条命令只会被拒绝；用 get 看要用户决定什么。', ['autopilot', 'confirm', 'ap_example'])],
    recovery: ['不要尝试用别的办法代点：确认开工绑定用户在页面上看到的估算和版本，伪造或绕过都是红线。', 'acp autopilot get <id> 的 waiting 写着现在等什么；用户点完后 acp autopilot get <id> --until-change 会返回。'],
  },
};
