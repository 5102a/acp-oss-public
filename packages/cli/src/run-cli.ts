import { machineConfig } from './machine-config.ts';
import { EXIT_CODE } from './exit-codes.ts';
import { runProjectsCommand } from './projects/commands.ts';
import { runSystemCommand } from './system/commands.ts';
import { runAgentCommand } from './agent/commands.ts';
import { runSopCommand } from './sop/commands.ts';
import { runWorkflowCommand } from './workflows/commands.ts';
import { runAssetsCommand } from './assets/commands.ts';
import { runVideoCommand } from './video/commands.ts';
import { runMusicCommand } from './music/commands.ts';
import { runImageCommand } from './image/commands.ts';
import { SUBS, DIRECT_COMMANDS } from './command-registry.ts';
import { isDiscoveryRequest, renderDiscovery, unknownCommandError } from './discovery.ts';
import { retiredCommand, retiredCommandError } from './command-metadata.ts';
import { COMMON_COMMANDS, runCommonCommand } from './common-commands.ts';
import { runTasksCommand } from './tasks/commands.ts';
import { COMMAND_SPECS, HUMAN_ONLY_FIX, effectOf } from './command-spec.ts';
import { exit6Advice } from './exit6-advice.ts';
import { ownsRunNext } from './autopilot/result.ts';
import { parseArgv, assertRunnable, validateSpecArgs, readRequestBody } from './args.ts';
import { readFileSync, writeFileSync } from "node:fs";
import { ZodError } from 'zod';
import { EnvironmentResolutionError, PlatformError,NativeAVReconcileInput } from "@acp/contract";
import { HttpCreativePlatformApi } from "@acp/sdk/client";
import { runProductionMediaCLI } from "./production-media.ts";
import { createSopHttpFetch } from './sop-http-transport.ts';
import { EXIT_INTERNAL_ERROR, EXIT_RETRY_LATER, EXIT_RUNTIME_UNREACHABLE, RuntimeUnavailable, createRuntimeFetch, isNetworkError } from './runtime-retry.ts';
import { createEmit, type Emit, type FinalizeContext } from './result-protocol.ts';
import { beginOperationRun, type OperationRunRecorder } from './operation-run.ts';
import { confineBody, confineInvocation, writePathPolicyAudit } from './path-policy.ts';

/**
 * @acp/cli — machine-protocol client, as a function: `runCli(argv, io)` runs one command line. index.ts is the process entry (it calls this with the process streams);
 * the MCP server calls it in its own process for short read commands (packages/mcp/src/executor.ts). Everything that is per call lives inside the call (the invocation, the emit
 * function, the operation-run recorder) or comes in through `io` (where stdout goes, where the exit code goes, stdin, the environment); nothing here prints, reads stdin or sets an exit
 * code on its own, so two calls in one process never see each other.
 *   stdout : pure JSON only (the result, or an error envelope).
 *   stderr : human/debug logs only.
 *   exit   : the code's class says what it means (`acp help` prints the table): 0 ok; 21 waiting for the user; 24 in progress (run next.command);
 *            25 outcome unknown (reconcile read-only); 26 retry later; 27-29 paid gate; every other non-zero code is a failure (see EXIT_CODE).
 *   result : every result object also says so itself (`ok`, `exit_code`, `exit_class`, `error`, `next`: result-protocol.ts); `print` below is the one place that prints it and sets the exit code.
 *
 * Request bodies come from --input-file <path>, or stdin for --input-file -.
 * Legacy commands (including general specs declaring stdin_mode=legacy) retain implicit piped stdin.
 * Target host: --base-url <url> or ACP_URL env (default http://127.0.0.1:8789).
 */



/** ACP_URL / ACP_PORT (or another machine setting) that cannot be used: a wrong input, not a CLI bug. */
function configInvalid(error: unknown): PlatformError | EnvironmentResolutionError {
  if (error instanceof EnvironmentResolutionError) return error;
  return new PlatformError('VALIDATION_FAILED', `配置无效：${error instanceof Error ? error.message : String(error)}`, '检查 ACP_URL（有效的 http(s) 地址）、ACP_PORT（端口号）等环境变量，或用 --base-url 指定；acp doctor 会逐项列出生效配置。', 422);
}

/** Everything a command line needs from the process around it. The process entry (index.ts) passes the process streams; a host that runs commands inside its own process (MCP) passes buffers. */
export interface CliIo {
  /** Receives what the command prints on stdout: its result JSON, or the NDJSON lines of a poll mode. */
  stdout: (text: string) => void;
  /** Receives the diagnostics runCli itself raises (an operation run that could not be recorded). Handlers deeper in the CLI still write process.stderr for their progress lines. */
  stderr: (text: string) => void;
  /** The exit code of the command: the last call wins, like assigning process.exitCode. */
  setExitCode: (code: number) => void;
  /** After a failure the process entry arranges a delayed hard exit for a process something still holds open; a host that is not the process has nothing to exit. */
  scheduleHardExit?: (code: number) => void;
  /** The whole stdin text, read when a command takes `--input-file -` (or, for a legacy command, a piped body). Default: the process's own stdin. */
  readStdin?: () => string;
  /** Whether stdin is a terminal, which decides if a legacy command reads a piped body. Default: process.stdin.isTTY. */
  stdinIsTTY?: boolean;
  /** The environment the command line reads at its own level (ACP_URL, the human / operator tokens, ACP_EXPECT_ROLE ...). Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** The command runs inside a long-lived host process: a recorded operation run is finished when the command returns instead of when the process ends. */
  hosted?: boolean;
}

/**
 * The error JSON goes through the same emit as every result (ok / exit_code / exit_class / error / next), then the exit code is set.
 * No immediate process.exit(): on Windows, exiting while fetch sockets are still closing can abort the process (0xC0000409) after the JSON was printed, so the
 * agent would see a crash code instead of the real one. The exit code is set and the event loop drains; the process entry's unref'd timer (CliIo.scheduleHardExit) ends a process something still holds open.
 */
function failureHandler(print: Emit, io: CliIo, env: NodeJS.ProcessEnv): (err: unknown, command?: string, schema?: string, baseUrl?: string) => void {
  return function fail(err, command, schema, baseUrl) {
    const stop = (payload: Record<string, unknown>, exitCode: number): void => { print(payload, { exitCode }); io.setExitCode(exitCode); io.scheduleHardExit?.(exitCode); };
    if(err instanceof ZodError){
      return stop({code:'VALIDATION_FAILED',message:err.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('；'),fix:command?`运行 acp ${command} --help${schema?`；acp schema get ${schema}`:''}，按具体字段修正后重试。`:'使用 acp help 和 acp schema get 查询输入契约。',
        details:{issues:err.issues.map(i=>({path:i.path.join('.'),message:i.message,code:i.code}))}},2);
    }
    if (err instanceof EnvironmentResolutionError) {
      return stop({ code: err.code, message: err.message, fix: err.fix, ...(err.details !== undefined ? { details: err.details } : {}) }, err.exitCode);
    }
    // What to do after exit 6 depends on the command: a read or a task-id / idempotency-key resume may run again, any other write may already have taken effect.
    const again = exit6Advice(command ? { effect: effectOf(command), resumable: COMMAND_SPECS[command]?.resumable } : undefined);
    if (err instanceof PlatformError) {
      // The Runtime's request_id and details (which fields were rejected) ride along when the error came from a Runtime answer.
      return stop({ code: err.code, message: err.message, fix: err instanceof RuntimeUnavailable ? `${err.fix}恢复后${again}。` : err.fix, ...(err.requestId !== undefined ? { request_id: err.requestId } : {}), ...(err.details !== undefined ? { details: err.details } : {}), ...ownsRunNext(err) },
        Object.hasOwn(EXIT_CODE, err.code) ? EXIT_CODE[err.code as keyof typeof EXIT_CODE] : EXIT_INTERNAL_ERROR);
    }
    const message = err instanceof Error ? err.message : String(err);
    // No HTTP answer at all (refused, reset, timed out): the Runtime is unreachable, not a CLI bug.
    if (isNetworkError(err)) {
      return stop({ code: "ADAPTER_UNAVAILABLE", message: `Runtime 不可达：${message}`, fix: `acp service maintenance-status --base-url ${JSON.stringify(baseUrl ?? machineConfig(env).runtimeUrl)} 看 Runtime 是否在维护或重启；Runtime 进程不在线时这条命令同样退出 6，用 acp service runtime-start 拉起（已在线时它什么都不做；service status 查的是 ComfyUI，不是 Runtime）；恢复后用 acp service build-info 确认版本，再${again}。` }, EXIT_RUNTIME_UNREACHABLE);
    }
    return stop({ code: "INTERNAL_ERROR", message, fix: command ? `看 stderr 日志；acp help ${command} 核对参数后重试，仍复现请带上命令和 stderr 反馈。` : "看 stderr 日志；acp help 核对命令后重试。" }, EXIT_INTERNAL_ERROR);
  };
}

/** What a command handler gets: the parsed command line, the Runtime client built for it, and the one emit function. */
interface CommandContext {
  api: HttpCreativePlatformApi;
  command: string;
  sub: string | undefined;
  positional: string[];
  flags: Record<string, string | boolean>;
  baseUrl: string;
  readBody: (flags: Record<string, string | boolean>) => Record<string, unknown>;
  print: Emit;
  env: NodeJS.ProcessEnv;
}
type CommandHandler = (c: CommandContext) => Promise<void>;

// The domain routers, each called the way it takes its arguments.
const assetsGroup: CommandHandler = c => runAssetsCommand(c.api, c.command, c.sub, c.positional, c.flags, c.baseUrl, c.readBody, c.print);
const musicGroup: CommandHandler = c => runMusicCommand(c.api, c.command, c.sub, c.positional, c.flags, c.baseUrl, c.readBody, c.print);
const videoGroup: CommandHandler = c => runVideoCommand(c.api, c.command, c.sub, c.positional, c.flags, c.baseUrl, c.readBody, c.print);
const tasksGroup: CommandHandler = c => runTasksCommand(c.api, c.command, c.sub, c.positional, c.flags, c.baseUrl, c.readBody, c.print);
const systemGroup: CommandHandler = c => runSystemCommand(c.api, c.command, c.sub, c.positional, c.flags, c.baseUrl, c.readBody, c.print, c.env);
const sopGroup: CommandHandler = c => runSopCommand(c.api, c.command, c.sub, c.positional, c.flags, c.readBody, c.print);
const agentGroup: CommandHandler = c => runAgentCommand(c.api, c.command, c.sub, c.positional, c.flags, c.readBody, c.print);
const projectsGroup: CommandHandler = c => runProjectsCommand(c.api, c.command, c.sub, c.positional, c.flags, c.readBody, c.print);
const workflowsGroup: CommandHandler = c => runWorkflowCommand(c.api, c.sub, c.positional, c.flags, c.readBody, c.print);
const imageGroup: CommandHandler = async c => { c.print(await runImageCommand(c.api, c.sub, c.positional, () => c.readBody(c.flags))); };

const opsGroup: CommandHandler = async ({ sub, flags, baseUrl, readBody, print }) => {
  if(Object.keys(flags).some(k=>!['base-url','input-file','dry-run'].includes(k))||(flags['dry-run']!==undefined&&flags['dry-run']!==true))throw new PlatformError('VALIDATION_FAILED','未知 ops 参数或 --dry-run 带了值','--dry-run 是无值开关。',400);
  const {runOperation}=await import('./operations.ts'),body=readBody(flags);
  if((sub==='sop-operator'||sub==='sop-stage')&&body.base_url===undefined)body.base_url=baseUrl;
  const result=await runOperation(sub,body,flags['dry-run']===true);print(result,'exit_code' in result?{exitCode:result.exit_code??1}:{});
};
const schemaGroup: CommandHandler = async ({ sub, positional, flags, print }) => {
  const {runSchemaCommand}=await import('./schema-command.ts');print(runSchemaCommand(sub,positional[0],flags),{raw:sub==='get'||sub==='example'});
};

const mediaReview: CommandHandler = async ({ api, sub, positional, flags, readBody, print, env }) => {
  if(sub==='reconcile-lock'||sub==='reconcile-completed-image'||sub==='reconcile-gateway-lost'){
    const input=NativeAVReconcileInput.parse(readBody(flags));
    print(sub==='reconcile-gateway-lost'?await api.reconcileNativeAVGatewayLost(input):sub==='reconcile-completed-image'?await api.reconcileNativeAVCompletedImage(input):await api.reconcileNativeAVLock(input));return;
  }
  if(sub==='rubric'){
    const {PORTRAIT_RUBRIC_VERSION,PORTRAIT_DIMENSIONS,PORTRAIT_ANCHORS}=await import('@acp/contract');
    const rubric={version:PORTRAIT_RUBRIC_VERSION,dimensions:PORTRAIT_DIMENSIONS,anchors:PORTRAIT_ANCHORS,formula:'sum(weight * rating / 5)',aggregation:'mean of independent reviewers; retain range and per-dimension disagreements',acceptance:'Technical pass/fail is separate from aesthetic score; >=80 recommended, >=60 usable with improvements, <60 needs refinement. Unknown dimensions do not receive invented points.'};
    if(typeof flags.out==='string')writeFileSync(flags.out,JSON.stringify(rubric,null,2)+'\n');print(rubric);return;
  }
  const {nativeReviewReport,compareNativeReviews}=await import('./media-review.ts');
  if(sub==='configure'){print(await api.configureNativeReview(readBody(flags) as never,env.ACP_SOP_OPERATOR_TOKEN??''));return;}
  if(sub==='compare'){
    const body=readBody(flags);
    if(typeof body.baseline_run_id!=='string'||typeof body.candidate_run_id!=='string'||Object.keys(body).some(k=>!['baseline_run_id','candidate_run_id'].includes(k)))throw new PlatformError('VALIDATION_FAILED','比较需要两个真实审查运行ID','提供 baseline_run_id 与 candidate_run_id。',400);
    const report=compareNativeReviews(await nativeReviewReport(api,body.baseline_run_id),await nativeReviewReport(api,body.candidate_run_id));
    if(typeof flags.out==='string')writeFileSync(flags.out,JSON.stringify(report,null,2)+'\n');print(report);return;
  }
  const id=positional[0];if(!id)throw new PlatformError('VALIDATION_FAILED','缺少项目或运行ID','media-review run <project> <judge-node> 或 get <node-run> [--out report.json]',400);
  let runId=id;
  if(sub==='run'){
    const nodeId=positional[1];if(!nodeId)throw new PlatformError('VALIDATION_FAILED','缺少Judge节点','指定 native_av 节点。',400);
    const graph=await api.getGraph(id),node=graph.nodes.find(n=>n.id===nodeId);
    if(node?.type_id!=='agent.judge'||node.config?.review_mode!=='native_av')throw new PlatformError('VALIDATION_FAILED','必须选择完整音画Judge节点','配置 review_mode=native_av 后执行。',400);
    runId=(await api.runGraphNodeSync(id,nodeId,{})).node_run_id;
  }else if(sub!=='get')throw new PlatformError('VALIDATION_FAILED','未知 media-review 命令','configure|run|get',400);
  const report=await nativeReviewReport(api,runId,typeof flags.out==='string'?flags.out:undefined);print(report,report.verdict!=='pass'?{exitCode:2}:{});
};

const h3Diagnostics: CommandHandler = async ({ sub, flags, readBody, print }) => {
  if (sub !== "check-prompt" && sub !== "preflight") throw new PlatformError("VALIDATION_FAILED", "未知H3诊断命令", "acp h3 check-prompt|preflight --input-file request.json", 422);
  const result = await runProductionMediaCLI(sub, readBody(flags), flags);
  print(result, (result as { execution_status?: string }).execution_status === "failed" ? { exitCode: 2 } : {});
};
const productionMedia: CommandHandler = async ({ sub, flags, readBody, print }) => {
  const result = await runProductionMediaCLI(sub, sub === "verify-package" ? {} : readBody(flags), flags);
  print(result, (result as { execution_status?: string }).execution_status === "failed" ? { exitCode: 2 } : {});
};

const describePipeline: CommandHandler = async ({ api, positional, print }) => {
  const pipeline = positional[0];
  if (!pipeline) throw new PlatformError("VALIDATION_FAILED", "describe requires a pipeline id", "Usage: acp describe <pipeline>", 400);
  print(await api.describe(pipeline));
};
const validateRequest: CommandHandler = async c => { c.print(await c.api.validate(c.readBody(c.flags) as any)); };
const planRequest: CommandHandler = async c => { c.print(await c.api.plan(c.readBody(c.flags) as any)); };
const estimateRequest: CommandHandler = async c => { c.print(await c.api.estimate(c.readBody(c.flags) as any)); };
const resources: CommandHandler = async ({ sub, flags, readBody, print }) => {
  if (!["fetch-h3-control","inspect-h3-cloud","inspect-owned-h3-cloud"].includes(sub!)) throw new PlatformError("VALIDATION_FAILED", "未知资源操作", "acp resources fetch-h3-control --input-file request.json", 400);
  // Optional local resource tooling must not prevent unrelated HTTP/SOP
  // commands from starting when one of its dependencies is unavailable.
  const { fetchH3ControlResource, inspectH3ControlCloud, inspectH3OwnedCloud } = await import('@acp/runtime/h3-tools');
  print(await (sub === "inspect-owned-h3-cloud" ? inspectH3OwnedCloud : sub === "inspect-h3-cloud" ? inspectH3ControlCloud : fetchH3ControlResource)(readBody(flags)));
};

const graph: CommandHandler = async ({ api, sub, positional, flags, readBody, print }) => {
  if (sub === "run-get") {
    const runId = positional[0];
    if (!runId) throw new PlatformError("VALIDATION_FAILED", "graph run-get需要node_run_id", "acp graph run-get <node_run_id>", 400);
    print(await api.getNodeRun(runId)); return;
  }
  if (sub === "inspect") {
    const snapId = positional[0];
    if (!snapId) throw new PlatformError("VALIDATION_FAILED", "graph inspect requires a snapshot_id", "Usage: acp graph inspect <snapshot_id>", 400);
    print(await api.inspectSnapshot(snapId));
    return;
  }
  const projectId = positional[0];
  if (!projectId) throw new PlatformError("VALIDATION_FAILED", "graph requires a project_id", "Usage: acp graph <get|revisions|patch|validate|compile|impact> <project_id>", 400);
  if (sub === "run" || sub === "run-latest") {
    const nodeId = positional[1];
    if (!nodeId) throw new PlatformError("VALIDATION_FAILED", "graph节点执行需要node_id", "acp graph <run|run-latest> <project_id> <node_id>", 400);
    if (sub === "run-latest") print(await api.getLatestNodeRun(projectId, nodeId));
    else print(await api.runGraphNodeSync(projectId, nodeId, readBody(flags) as never));
    return;
  }
  if (sub === "get") { print(await api.getGraph(projectId)); return; }
  if (sub === "run-snapshot") {
    const nodeId=positional[1];if(!nodeId)throw new PlatformError("VALIDATION_FAILED", "run-snapshot需要node_id", "acp graph run-snapshot <project_id> <node_id>",400);
    print(await api.getGraphNodeRunSnapshot(projectId,nodeId));return;
  }
  if (sub === "revisions") { print(await api.listGraphRevisions(projectId)); return; }
  if (sub === "validate") { print(await api.validateGraph(projectId)); return; }
  if (sub === "compile") {
    const rev = typeof flags["revision"] === "string" ? Number(flags["revision"]) : undefined;
    print(await api.compileGraph(projectId, Number.isFinite(rev) ? rev : undefined));
    return;
  }
  if (sub === 'timeline-edit') { print(await api.editTimeline(projectId, positional[1]!, readBody(flags) as never)); return; }
  if (sub === "patch") { print(await api.applyGraphPatch(projectId, readBody(flags) as any)); return; }
  if (sub === "impact") {
    const body = readBody(flags);
    const changed = Array.isArray(body["changed_node_ids"]) ? (body["changed_node_ids"] as string[]) : [];
    print(await api.impactAnalysis(projectId, changed));
    return;
  }
  print(await api.getGraph(projectId));
};

const distribution: CommandHandler = async ({ api, sub, positional, flags, readBody, print, env }) => {
  if (sub === "health") { print(await api.getDistributionChannelHealth()); return; }
  if (sub === "start") { print(await api.startDistribution(readBody(flags) as never, env.ACP_SOP_HUMAN_TOKEN)); return; }
  const id = positional[0];
  if (!id) throw new PlatformError("VALIDATION_FAILED", "distribution run id is required", "Usage: acp distribution get <run_id>", 400);
  print(await api.getDistributionRun(id));
};
const templateCases: CommandHandler = async ({ api, sub, positional, flags, readBody, print }) => {
  if (sub === "list") { print(await api.listTemplateCases()); return; }
  const id = positional[0];
  if (sub !== "set" || !id) throw new PlatformError("VALIDATION_FAILED", "template id is required", "Usage: acp template-cases set <template_id> --input-file cases.json", 400);
  const body = readBody(flags);
  if (!Array.isArray(body.case_images) || body.case_images.some((item) => typeof item !== "string")) throw new PlatformError("VALIDATION_FAILED", "case_images must be a string array", "Provide {case_images:[...]}.", 400);
  print(await api.saveTemplateCases(id, body.case_images as string[]));
};

/**
 * The dispatch tables. A command line runs the first of: its common-commands.ts entry, its SUB_HANDLERS entry ("group sub"), its group's GROUP_HANDLERS entry;
 * a command in none of them is unknown. Frozen object literals of named handlers on purpose: the CLI coverage check (scripts/check-general-cli-coverage.mjs) reads them to follow
 * each command to its SDK calls and fails when it cannot (a table built or changed in code), and check:cli (dispatchRoute below) refuses a registered command that reaches no handler.
 */
const SUB_HANDLERS: Readonly<Record<string, CommandHandler>> = Object.freeze({
  // The group's other subcommands are common commands, or (graph) its own handler.
  'skills operations': agentGroup,
  'workbench tasks': tasksGroup, 'workbench task': tasksGroup, 'workbench board': tasksGroup, 'workbench progress': tasksGroup,
  'graph reconcile-cloud': tasksGroup, 'graph job-get': tasksGroup, 'graph provider-tasks': tasksGroup, 'graph reconcile-local-plan': tasksGroup, 'graph job-submit': tasksGroup,
});
const GROUP_HANDLERS: Readonly<Record<string, CommandHandler>> = Object.freeze({
  'media-review': mediaReview,
  'asset-generation': assetsGroup, 'style-preset': assetsGroup, 'material-library': assetsGroup, 'asset-forge': assetsGroup, materials: assetsGroup, 'materials-v2': assetsGroup, bindings: assetsGroup,
  songs: musicGroup, 'music-create': musicGroup, 'music-library': musicGroup, 'music-eval': musicGroup, 'music-workspace': musicGroup,
  mv: videoGroup, 'h3-motion-sop': videoGroup, 'dance-motion': videoGroup, 'advanced-creation': videoGroup, 'video-timeline': videoGroup, 'video-workspace': videoGroup,
  'image-workspace': imageGroup,
  sop: sopGroup, evaluation: sopGroup,
  h3: h3Diagnostics, 'production-media': productionMedia,
  service: systemGroup, profiles: systemGroup, scheduler: systemGroup,
  describe: describePipeline, validate: validateRequest, plan: planRequest, estimate: estimateRequest, resources,
  submit: tasksGroup, status: tasksGroup, events: tasksGroup, cancel: tasksGroup, reconcile: tasksGroup, inspect: tasksGroup, 'production-plan': tasksGroup, workitems: tasksGroup, attempts: tasksGroup, paid: tasksGroup, batch: tasksGroup,
  workflows: workflowsGroup, projects: projectsGroup, baselines: projectsGroup,
  graph, agent: agentGroup, 'agent-session': agentGroup,
  distribution, 'template-cases': templateCases,
  ops: opsGroup, schema: schemaGroup,
});

/** Groups that ran a default when called alone before the dispatch tables existed (`acp projects` / `acp materials` list, `acp batch --state-file ...` submits): kept, so a script using them keeps working. Every other group alone is refused. */
const LEGACY_BARE_GROUPS: ReadonlySet<string> = new Set(['projects', 'materials', 'materials-v2', 'profiles', 'scheduler', 'workitems', 'batch']);

/** Where a registered command line goes: answered offline (help, commands, whoami, doctor), a common command, a SUB_HANDLERS or GROUP_HANDLERS entry, or nowhere (undefined). */
export function dispatchRoute(command: string, sub?: string): 'offline' | 'common' | 'sub' | 'group' | undefined {
  if (isDiscoveryRequest(command, {}) || command === 'whoami' || command === 'doctor') return 'offline';
  const key = `${command} ${sub}`;
  if (Object.hasOwn(COMMON_COMMANDS, key)) return 'common';
  if (Object.hasOwn(SUB_HANDLERS, key)) return 'sub';
  return Object.hasOwn(GROUP_HANDLERS, command) ? 'group' : undefined;
}

/** Runs one command line (the arguments after `acp`, without the launcher). Resolves when the command has printed its result and set its exit code through `io`; it never calls process.exit. */
export function runCli(argv: readonly string[], io: CliIo): Promise<void> {
  return main(argv, io);
}

async function main(argv: readonly string[], io: CliIo): Promise<void> {
  const env = io.env ?? process.env;
  // What the result protocol needs to know about this invocation: the arguments to run the same command again, and the command whose help a rejected input points at. Per call.
  const invocation: FinalizeContext = {};
  // The operation run this call recorded for its command (operation-run.ts), finished with the result the emit function prints; null when the command is not recorded.
  let recording: OperationRunRecorder | null = null;
  // The one place a command's final JSON is printed: decorated with the result protocol, and the exit code is set from the result's `exit_code` (or the explicit `exitCode`).
  const print: Emit = createEmit({ write: text => { io.stdout(text); }, setExitCode: code => { io.setExitCode(code); }, context: invocation, onResult: (result, exitCode) => { void recording?.finish(result, exitCode); } });
  const fail = failureHandler(print, io, env);
  const droppedScript = [...argv];
  // The one-line note for a flag spelled by its old name goes where this call's stderr goes.
  const { command, sub, positional, flags, repeated, spec } = parseArgv(droppedScript, { subs: SUBS, specs: COMMAND_SPECS, warn: text => { io.stderr(text); } });
  // The result protocol points a result at "run it again" and a rejected input at its help: both need the invocation.
  invocation.argv = droppedScript;
  const commandKey = [command, sub].filter(Boolean).join(' ');
  if (spec || (sub !== undefined ? SUBS[command]?.includes(sub) : (DIRECT_COMMANDS as readonly string[]).includes(command))) invocation.helpTarget = commandKey;
  // On the MCP surface (the marker is read from the env this call was given, never from process.env) the parsed body is confined too (path-policy.ts); anywhere else this is readRequestBody itself.
  const readBody = (f: Record<string, string | boolean>) => confineBody(commandKey, readRequestBody(f, { strict: spec !== undefined && spec.stdin_mode !== 'legacy', ...(io.readStdin ? { readStdin: io.readStdin } : {}), ...(io.stdinIsTTY !== undefined ? { stdinIsTTY: io.stdinIsTTY } : {}) }), env, invocation);
  // An invalid ACP_URL / ACP_PORT must not crash help, whoami or doctor: those report it; every other command refuses it below.
  let baseUrl = typeof flags["base-url"] === "string" ? flags["base-url"] : "", configError: unknown;
  if (!baseUrl) { try { baseUrl = machineConfig(env).runtimeUrl; } catch (e) { configError = e; } }
  try {
    // Discovery is offline: `acp help [group [sub]]`, `acp commands [filters]`, `acp <command> --help`. help and commands have specs, so a typo in their flags is refused like anywhere else.
    if(isDiscoveryRequest(command,flags)){
      const discoverySpec=flags.help===true?undefined:spec??(command==='--help'?COMMAND_SPECS.help:undefined);
      if(discoverySpec)validateSpecArgs(command==='--help'?'help':command,discoverySpec,{flags,positional,repeated});
      io.stdout(renderDiscovery({command,sub,positional,flags}));return;
    }
    if(command==='whoami'||command==='doctor'){
      if(spec)validateSpecArgs(command,spec,{flags,positional,repeated});
      const doctor=await import('./doctor.ts'),flagUrl=typeof flags["base-url"]==='string'?flags["base-url"]:undefined;
      if(command==='whoami'){if(configError)throw configInvalid(configError);print(doctor.whoami({baseUrl:flagUrl,env}));return;}
      print(await doctor.runDoctor({baseUrl:flagUrl,offline:flags.offline===true,env}));return;
    }
    if(configError)throw configInvalid(configError);
    // A command group runs nothing without one of its subcommands: an unknown word, or none at all, is refused before any request (LEGACY_BARE_GROUPS keep their old default).
    if (!sub && !spec) { const gone = retiredCommand(command, positional[0]); if (gone) throw retiredCommandError(gone); }
    if(Object.hasOwn(SUBS,command)&&!sub){
      if(positional.length>0)throw new PlatformError('VALIDATION_FAILED',`未知 ${command} 子命令`,'运行 acp help '+command,400);
      if(!LEGACY_BARE_GROUPS.has(command))throw new PlatformError('VALIDATION_FAILED',`acp ${command} 是命令组，需要子命令`,`运行 acp help ${command} 看它的子命令（${SUBS[command]!.slice(0,6).join('、')}${SUBS[command]!.length>6?' 等':''}）`,400);
    }
    // A command with a CommandSpec is refused (human_only) or checked strictly here, before any request exists.
    if(spec){const key=sub?`${command} ${sub}`:command;assertRunnable(key,spec,HUMAN_ONLY_FIX,env);validateSpecArgs(key,spec,{flags,positional,repeated});}
    // The MCP surface only (a no-op unless the env of this call carries ACP_SURFACE=mcp): host paths in the flags and positional arguments stay inside the sandbox / platform workspace, before anything runs.
    confineInvocation(commandKey,spec,{flags,positional},env,invocation);
    // ACP_EXPECT_ROLE (optional): a command that is not `read` must find the instance role it expects before it sends anything. Unset: no request, no cost.
    if(env.ACP_EXPECT_ROLE?.trim()){const effect=effectOf(sub?`${command} ${sub}`:command);if(effect!=='read')await (await import('./doctor.ts')).assertExpectedRole(baseUrl,effect,env);}
    delete flags.json; // --json is accepted by every command and does nothing: stdout is JSON already
    // A `mode: job` command is recorded as an operation run in the Runtime (start now, heartbeats while it runs, finish with the printed result). Best effort: it never changes the command's result or exit code.
    // Inside a host process there is no process end to finish an unfinished run at: the call itself does it when it returns (the finally below).
    recording = await beginOperationRun({ key: commandKey, spec, argv: droppedScript, positional, flags, baseUrl }, { env, warn: line => { io.stderr(JSON.stringify(line) + String.fromCharCode(10)); }, ...(io.hosted ? { onProcessEnd: () => () => undefined } : {}) });
    // The run commands and mv wait through a restarting or draining Runtime (ACP_RUNTIME_RETRY_MAX_MIN); every write of a run command carries its idempotency key.
    // `music-workspace auto` also waits: every write it makes (prepare, submit, register, pronunciation check) carries an idempotency key or is idempotent by version.
    const waitsForRuntime = command === 'mv' || (['music-workspace', 'image-workspace', 'video-workspace'].includes(command) && sub === 'run') || (command === 'music-workspace' && sub === 'auto') || (command === 'music-create' && (sub === 'freeze' || sub === 'revise-init'));
    const api = new HttpCreativePlatformApi(command === 'sop' ? {baseUrl,fetch:createSopHttpFetch(baseUrl)} : waitsForRuntime ? {baseUrl,fetch:createRuntimeFetch({runtimeUrl:baseUrl,idempotentWrites:command !== 'mv'})} : baseUrl);
    // The dispatch tables above dispatchRoute say which handler runs; a command in none of them is unknown.
    const key = `${command} ${sub}`, context: CommandContext = { api, command, sub, positional, flags, baseUrl, readBody, print, env };
    const common=COMMON_COMMANDS[key];
    if(common){print(await runCommonCommand(key,{api,positional,flags,body:()=>readBody(flags)}));return;}
    if (Object.hasOwn(SUB_HANDLERS, key)) { await SUB_HANDLERS[key]!(context); return; }
    if (!Object.hasOwn(GROUP_HANDLERS, command)) throw unknownCommandError(command);
    await GROUP_HANDLERS[command]!(context);
  } catch (e) {
    fail(e, [command, sub].filter(Boolean).join(' '), spec?.input_schema, baseUrl);
  } finally {
    writePathPolicyAudit(commandKey, env, invocation);
    if (io.hosted && recording && !recording.finished) await recording.finish(undefined, undefined);
  }
}
