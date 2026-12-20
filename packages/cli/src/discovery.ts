import { PlatformError } from '@acp/contract';
import { SUBS, DIRECT_COMMANDS, GLOBAL_FLAGS_HELP, OUTPUT_TEXT, catalogEntries, catalogRevision, commandHelp, type CatalogEntry } from './command-registry.ts';
import { EFFECT_ORDER } from './command-spec.ts';
import { EXIT_CODE_SET, EXIT_CODE_TABLE, exitCodeDelta } from './exit-codes.ts';
import { EXIT_CLASSES } from '@acp/contract/system';
import { LOCALITIES, retiredCommand, retiredCommandError } from './command-metadata.ts';

/**
 * Progressive discovery: `acp help` is an overview, `acp help <group>` one group, `acp help <group> <sub>` one command, `acp commands` a compact index.
 * Everything is offline and read-only. The full catalog (`acp commands --full`, `acp help --full`) is the old protocol 2 payload: it stays available but is never the default.
 * Size budgets (characters of the printed JSON) are asserted by scripts/check-cli-self-explanation.mjs.
 */
// overview 10_000 -> 10_200 (2026-11-08): the new style-preset group adds one overview line (about 90 characters).
// overview 10_200 -> 10_400 (2026-11-11): the new autopilot group adds one overview line (about 90 characters).
// overview 10_400 -> 10_600: screenwriting adds one independent authoring group.
export const DISCOVERY_BUDGET = { overview: 10_600, index: 80_000, group: 60_000, group_music_eval: 120_000, command: 40_000 } as const;
/** What a compact-index row means when it does not name the field. */
export const INDEX_DEFAULTS = { mode: 'sync', resumable: false, dry_run: false, locality: 'remote_ok', requires_credential: 'none' } as const;
/** Width of the description column of the compact index; chosen so the whole index stays under DISCOVERY_BUDGET.index. */
const INDEX_DESCRIPTION_CHARS = 44;

/** One line per group for the overview. A group missing here falls back to the first sentence of its first command's description (the unit test lists the gaps). */
export const GROUP_PURPOSES: Readonly<Record<string, string>> = {
  'advanced-creation': '演唱/参考视频/MV只读计划',
  'agent': '受约束的图 Agent',
  'agent-bindings': 'Agent 角色绑定',
  'agent-session': 'Agent 会话',
  'asset-forge': '本地图集扫描、核对与登记',
  'asset-generation': '资产形象档案与候选图生成',
  'autopilot': '立项到交付自动跑：建制作草稿、看进展',
  'attempts': '任务尝试记录',
  'baselines': '项目基线与变更提案',
  'batch': '批量提交与续跑',
  'bindings': '项目素材绑定',
  'canvas': '项目画布视图',
  'capabilities': '平台能力与工作流目录',
  'dance-motion': '舞蹈动作迁移',
  'release-eval': '成品独立准出',
  'distribution': '分发渠道与发布记录',
  'evaluation': '制作评测',
  'graph': '项目图、剪辑与节点任务',
  'h3': 'H3 提示词离线检查',
  'h3-motion-sop': 'H3 动作迁移 SOP',
  'health': '后端与 GPU 健康探测',
  'image-workspace': '图片生成与候选',
  'leases': '驱动租约：谁在驱动哪个长流程',
  'material-library': '素材库与资产目录',
  'materials': '原子任务素材',
  'materials-v2': 'CAS 素材登记与血缘',
  'media-review': '音画双模型审查',
  'migration': '旧图迁移预览与应用',
  'music-create': '做歌创作阶段（创作冻结）',
  'music-eval': '歌曲评估、渲染后期与发行准备',
  'music-library': '歌库浏览与标签',
  'music-workspace': '歌曲渲染与版本工作区',
  'mv': 'MV 全流程（自检到成片）',
  'node-runs': '图节点运行记录',
  'ops': '凭据类 SOP 管理操作',
  'paid': '付费闸门：报价、额度、放行',
  'production': '短剧制作 Recipe',
  'production-media': '本地媒体校验与装配',
  'production-plan': '制作计划与审核',
  'profiles': '执行配置',
  'projects': '项目创建与管理',
  'recipe': 'Recipe 实例与阶段',
  'runs': '长命令运行与结束记录',
  'resources': '固定模型资源下载',
  'scheduler': '调度器状态',
  'screenwriting': '统一编剧、续写、评测与资产复用',
  'schema': '契约 JSON Schema（离线）',
  'service': 'Runtime 与本机服务',
  'skills': 'Skill 能力与共享操作',
  'songs': '歌曲状态与版本选择',
  'sop': '短剧 SOP 阶段流程',
  'speech': '转写与语音',
  'stage': '阶段门禁',
  'style-preset': '风格预设查询与创建',
  'subjects': '全局主体',
  'tasks': '原子任务列表',
  'template-cases': '模板案例图',
  'uploads': '文件上传与续传',
  'video-timeline': '视频时间线与导出',
  'video-workspace': '单镜视频生成与候选',
  'workbench': '任务、进度与续跑总览',
  'workflows': '工作流库',
  'workitems': 'WorkItem 任务',
};

/** First sentence of a description, at most `cap` characters. */
export function firstSentence(text: string, cap: number): string {
  const sentence = (text.split(/[。；;\n]|\.\s|\.$/)[0] ?? '').trim();
  return sentence.length > cap ? `${sentence.slice(0, cap - 1)}…` : sentence;
}

const isGroup = (name: string): boolean => Object.hasOwn(SUBS, name);
const isDirect = (name: string): boolean => (DIRECT_COMMANDS as readonly string[]).includes(name);
const known = (): string[] => [...Object.keys(SUBS), ...DIRECT_COMMANDS];

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length]!;
}
/** The registered names closest to a mistyped one (a substring, or an edit distance of at most a quarter of its length). */
export function suggestNames(name: string, names: readonly string[]): string[] {
  const lower = name.toLowerCase();
  const limit = Math.max(1, Math.floor(lower.length / 4));
  return names.filter(n => (lower.length >= 3 && (n.includes(lower) || (n.length >= 3 && lower.includes(n)))) || distance(n, lower) <= limit).slice(0, 5);
}
const didYouMean = (name: string, names: readonly string[]): string => {
  const close = suggestNames(name, names);
  return close.length ? `；你是不是想找：${close.join('、')}` : '';
};

/** Error for a command nobody registered; used by `help` and by the dispatcher's default branch. */
export function unknownCommandError(group: string, sub?: string): PlatformError {
  // A command that once existed: say so, name the replacement.
  const retired = retiredCommand(group, sub);
  if (retired) return retiredCommandError(retired);
  if (sub !== undefined && (isGroup(group) || isDirect(group))) {
    return new PlatformError('VALIDATION_FAILED', `${group} 没有子命令 ${sub}`, `acp help ${group} 列出该命令或分组的详情${didYouMean(sub, SUBS[group] ?? [])}。`, 400);
  }
  return new PlatformError('VALIDATION_FAILED', `未知命令 ${group}`, `acp help 看全部分组；acp commands --grep <关键字> 按名称或描述搜索${didYouMean(group, known())}。`, 400);
}

// ---- views --------------------------------------------------------------------------------------------------------------------------

function effectHistogram(entries: CatalogEntry[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) { const effect = (entry as { effect?: string }).effect || 'unknown'; counts.set(effect, (counts.get(effect) ?? 0) + 1); }
  return Object.fromEntries([...EFFECT_ORDER, 'unknown'].filter(effect => counts.has(effect)).map(effect => [effect, counts.get(effect)!]));
}

/** `acp` / `acp help`: protocol, exit-code table with classes, the groups (commands, effect histogram, purpose), global flags and where to go next. */
export function discoveryOverview() {
  const entries = catalogEntries();
  const groups = Object.keys(SUBS).sort().map(name => {
    const own = entries.filter(entry => entry.command.startsWith(`${name} `));
    return { name, commands: own.length, effects: effectHistogram(own), purpose: GROUP_PURPOSES[name] ?? firstSentence(own[0]?.description ?? '', 24) };
  });
  return {
    protocol_version: 2, view: 'overview', catalog_revision: catalogRevision(),
    exit_codes: EXIT_CODE_TABLE, exit_classes: EXIT_CLASSES,
    groups, direct_commands: [...DIRECT_COMMANDS],
    global_flags: GLOBAL_FLAGS_HELP, output: OUTPUT_TEXT,
    discovery: 'acp doctor 自检；acp help <group> 看分组；acp help <group> <sub> 看单条详情；acp commands --group <g> 看紧凑索引（另有 --effect / --grep / --fields，--full 才是全量目录）',
  };
}

type Selection = { group: string; sub?: string };
/**
 * Group or command help from the catalog. A group lists its commands with `exit_codes` reduced to what the shared table does not say (and `exit_code_set` naming that table);
 * one command keeps its complete exit-code list. `--full` is the old payload: every command with its inline table and complete schemas.
 */
function selectionView(selection: Selection, full: boolean, expandSchema: boolean) {
  const base = commandHelp(selection.group, selection.sub);
  if (!base.commands.length) throw unknownCommandError(selection.group, selection.sub);
  if (full) return base;
  const single = base.commands.length === 1;
  const reduce = (entry: CatalogEntry): CatalogEntry => single || !('exit_codes' in entry) || !entry.exit_codes ? entry
    : Object.fromEntries(Object.entries(entry).flatMap(([key, value]) => key === 'exit_codes' ? [[key, exitCodeDelta(value as Record<string, string>, entry as { effect?: string; resumable?: boolean })], ['exit_code_set', EXIT_CODE_SET]] : [[key, value]])) as CatalogEntry;
  let result = { protocol_version: base.protocol_version, view: single ? 'command' : 'group', catalog_revision: base.catalog_revision, exit_codes: base.exit_codes, ...(single ? {} : { exit_code_set: EXIT_CODE_SET }),
    commands: base.commands.map(reduce), ...(base.retired ? { retired: base.retired } : {}), global_flags: base.global_flags, output: base.output, discovery: base.discovery };
  if (single && !expandSchema && JSON.stringify(result, null, 2).length > DISCOVERY_BUDGET.command) result = omitSchemas(result, selection);
  return result;
}

/** A command whose help would exceed the budget keeps everything except the two JSON Schemas; `--schema` brings them back. */
function omitSchemas<T extends { commands: CatalogEntry[] }>(payload: T, selection: Selection): T {
  const expand = `acp help ${selection.group}${selection.sub ? ` ${selection.sub}` : ''} --schema`;
  const hint = `Schema 较大已省略：${expand} 展开；命名契约也可用 acp schema get <契约名> 读取`;
  const commands = payload.commands.map(entry => {
    const details = (entry as { details?: { request?: object; response?: object } }).details;
    if (!details) return entry;
    return { ...entry, details: { ...details, request: { ...details.request, json_schema: null, json_schema_omitted: hint }, response: { ...details.response, json_schema: null, json_schema_omitted: hint } } } as CatalogEntry;
  });
  return { ...payload, commands };
}

export interface IndexOptions { groups?: string[]; effects?: string[]; localities?: string[]; grep?: string; fields?: string[]; full?: boolean }

const list = (value: string | boolean | undefined): string[] | undefined => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : undefined;
const reject = (message: string, fix: string): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };

/** `acp commands`: a compact index by default (one row per command), the projected entries with `fields`, the full protocol 2 catalog with `full`. */
export function commandsIndex(options: IndexOptions) {
  const base = commandHelp();
  const names = known();
  for (const group of options.groups ?? []) if (!names.includes(group)) reject(`未知分组 ${group}`, `acp help 列出全部分组${didYouMean(group, names)}。`);
  for (const effect of options.effects ?? []) if (!(EFFECT_ORDER as readonly string[]).includes(effect)) reject(`未知副作用 ${effect}`, `可用值：${EFFECT_ORDER.join('、')}。`);
  for (const locality of options.localities ?? []) if (!(LOCALITIES as readonly string[]).includes(locality)) reject(`未知位置 ${locality}`, `可用值：${LOCALITIES.join('、')}。`);
  const needle = options.grep?.toLowerCase();
  const matched = base.commands.filter(entry =>
    (!options.groups?.length || options.groups.some(group => entry.command === group || entry.command.startsWith(`${group} `)))
    && (!options.effects?.length || ('effect' in entry && options.effects.includes(entry.effect as string)))
    && (!options.localities?.length || ('locality' in entry && options.localities.includes(entry.locality as string)))
    && (!needle || `${entry.command}\n${entry.description}`.toLowerCase().includes(needle)));
  const filters = { ...(options.groups?.length ? { group: options.groups } : {}), ...(options.effects?.length ? { effect: options.effects } : {}), ...(options.localities?.length ? { locality: options.localities } : {}), ...(needle ? { grep: options.grep } : {}) };
  if (options.fields?.length) {
    const allowed = new Set(base.commands.flatMap(entry => Object.keys(entry)));
    const unknown = options.fields.filter(field => !allowed.has(field));
    if (unknown.length) reject(`未知字段 ${unknown.join('、')}`, `可用字段：${[...allowed].join('、')}。`);
    const rows = matched.map(entry => Object.fromEntries(['command', ...options.fields!.filter(field => field !== 'command')].filter(field => field in entry).map(field => [field, (entry as Record<string, unknown>)[field]])));
    return { protocol_version: 2, view: 'fields', catalog_revision: base.catalog_revision, total: base.commands.length, matched: rows.length, filters, commands: rows, discovery: '字段取自完整条目；acp help <group> <sub> 看单条详情' };
  }
  if (options.full) return { ...base, commands: matched };
  // A row names a field only when it differs from INDEX_DEFAULTS (the index would not fit its budget with every default spelled out); --fields and --full carry every field.
  const rows = matched.map(entry => {
    const e = entry as Record<string, unknown>;
    return {
      command: entry.command, effect: e.effect,
      ...(e.mode !== undefined && e.mode !== INDEX_DEFAULTS.mode ? { mode: e.mode } : {}),
      ...(e.resumable === true ? { resumable: true } : {}),
      ...(e.dry_run === true ? { dry_run: true } : {}),
      ...(e.locality !== undefined && e.locality !== INDEX_DEFAULTS.locality ? { locality: e.locality } : {}),
      ...(e.requires_credential !== undefined && e.requires_credential !== INDEX_DEFAULTS.requires_credential ? { requires_credential: e.requires_credential } : {}),
      description: firstSentence(entry.description, INDEX_DESCRIPTION_CHARS),
    };
  });
  return { protocol_version: 2, view: 'index', catalog_revision: base.catalog_revision, total: base.commands.length, matched: rows.length, filters, defaults: INDEX_DEFAULTS, commands: rows,
    discovery: '一行没写的字段取 defaults 的值（mode、resumable、dry_run、locality、requires_credential）；acp help <group> <sub> 看单条详情；acp commands --fields command,flags,exit_codes 取完整条目的指定键；--locality remote_ok 只列能在任何机器上运行的命令；--full 输出全量目录（含 retired：已退役命令和替代命令）' };
}

// ---- printing -----------------------------------------------------------------------------------------------------------------------

/** The printed JSON is the plain 2-space JSON `print` has always produced, except that the listed top-level keys take one line per element (or per exit code): the first look at the catalog stays short. */
export function stringifyCompact(payload: object, keys: readonly string[], oneLine: readonly string[] = []): string {
  const blocks: string[] = [];
  const text = JSON.stringify(payload, function (this: unknown, key: string, value: unknown) {
    if (this !== payload || !value || typeof value !== 'object') return value;
    if (oneLine.includes(key)) { blocks.push(JSON.stringify(value)); return `@@block${blocks.length - 1}`; }
    if (!keys.includes(key)) return value;
    const rows = Array.isArray(value) ? value.map(item => JSON.stringify(item)) : Object.entries(value).map(([name, item]) => `${JSON.stringify(name)}: ${JSON.stringify(item)}`);
    const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
    blocks.push(rows.length ? `${open}\n${rows.map(row => `    ${row}`).join(',\n')}\n  ${close}` : `${open}${close}`);
    return `@@block${blocks.length - 1}`;
  }, 2);
  return `${text.replace(/"@@block(\d+)"/g, (_match, index: string) => blocks[Number(index)]!)}\n`;
}

export interface DiscoveryRequest { command: string; sub?: string; positional: string[]; flags: Record<string, string | boolean> }

/** Is this invocation a discovery request (`help`, `commands`, `--help`, or any command with --help)? */
export function isDiscoveryRequest(command: string, flags: Record<string, string | boolean>): boolean {
  return command === 'help' || command === 'commands' || command === '--help' || flags.help === true;
}

/** The text `acp help`, `acp commands` and `acp <command> --help` print. */
export function renderDiscovery(request: DiscoveryRequest): string {
  const { command, sub, positional, flags } = request;
  const full = flags.full === true, schema = flags.schema === true;
  if (command === 'commands' && flags.help !== true) {
    const options: IndexOptions = { groups: list(flags.group), effects: list(flags.effect), localities: list(flags.locality), grep: typeof flags.grep === 'string' ? flags.grep : undefined, fields: list(flags.fields), full };
    const payload = commandsIndex(options);
    return stringifyCompact(payload, options.full && !options.fields?.length ? ['exit_codes'] : ['commands']);
  }
  // `acp help [group [sub]]` and `acp --help [group [sub]]`; for any other command the command itself (and its sub) is the selection, and `acp help --help` / `acp commands --help` explain those two commands.
  const asHelp = command === 'help' && flags.help !== true || command === '--help';
  const selection: Selection | undefined = asHelp ? (positional[0] ? { group: positional[0], sub: positional[1] } : undefined)
    : { group: command, sub: sub ?? (Object.hasOwn(SUBS, command) ? positional[0] : undefined) };
  if (!selection) return full ? stringifyCompact(commandHelp(), ['exit_codes']) : stringifyCompact(discoveryOverview(), ['exit_codes', 'groups'], ['exit_classes', 'direct_commands']);
  return stringifyCompact(selectionView(selection, full, schema), ['exit_codes']);
}
