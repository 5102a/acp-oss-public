import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { SopExecutionOperator, PlatformError, type ProjectGraph, type Project, type ProjectBaseline } from "@acp/contract";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { DramaSopExecutionBridge, ExecutionSnapshot } from "../sop/execution-bridge.ts";

/** Only local operator configuration installs executors. No request can register arbitrary jobs. */
export function installSopExecutionProfiles(dataRoot: string, bridge: DramaSopExecutionBridge,
  runtime: { getProject(id: string): Project; getCurrentBaseline(id: string): ProjectBaseline },
  graph: { getGraph(projectId: string): ProjectGraph },
  executor: { snapshotRunInput(projectId: string, nodeId: string): ExecutionSnapshot }): number {
  const path = join(dataRoot, "sop", "execution-profiles.json");
  if (!existsSync(path)) return 0;
  const root = realpathSync(dataRoot), actual = realpathSync(path), rel = relative(root, actual);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(actual).isFile() || statSync(actual).size > 4 * 1024 * 1024) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP执行profile配置路径或大小无效", "检查本机operator配置。", 503);
  let configuration: SopExecutionOperator;
  try { configuration = SopExecutionOperator.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(actual)))); }
  catch { throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP执行profile配置不符合契约", "只登记真实项目及冻结节点，不提供通过标记。", 503); }
  const keys = configuration.profiles.map(p => `${p.project_id}\u0000${p.profile_id}`);
  if (new Set(keys).size !== keys.length) throw new PlatformError("VALIDATION_FAILED", "SOP执行profile重复", "每个profile ID只能指向一个不可变执行配置。", 422);
  for (const profile of configuration.profiles) {
    const project = runtime.getProject(profile.project_id), baseline = runtime.getCurrentBaseline(profile.project_id), current = graph.getGraph(profile.project_id);
    if (project.status !== "active" || !baseline.locked || snapshotHash(baseline) !== profile.baseline_sha256 || current.revision !== profile.graph_revision || snapshotHash(current) !== profile.graph_sha256 || profile.nodes.some(node => snapshotHash(executor.snapshotRunInput(profile.project_id, node.node_id)) !== node.snapshot_sha256)) throw new PlatformError("GRAPH_CONFLICT", "SOP执行profile与实际基线、图或输入快照不一致", "重新审查冻结配置；不能替换既有profile。", 409);
  }
  return bridge.registerProfiles(configuration.profiles);
}
