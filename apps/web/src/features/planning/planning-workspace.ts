import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export type PlanningClient = Pick<HttpCreativePlatformApi, 'getGraph' | 'listProjectNodeRuns'>;
export const PLANNING_TYPES: Record<string, string> = {
  'material.text': '文本', 'agent.writer': '编剧', 'agent.stylist': '造型', 'agent.director': '导演', 'creative.timeline': '时间线',
};

export async function readPlanningWorkspace(client: PlanningClient, projectId: string) {
  const [graph, history] = await Promise.all([client.getGraph(projectId), client.listProjectNodeRuns(projectId)]);
  if (graph.project_id !== projectId) throw new Error('策划数据不属于当前作品，请刷新后核对。');
  const nodes = graph.nodes.filter(node => node.type_id && Object.hasOwn(PLANNING_TYPES, node.type_id));
  const nodeIds = new Set(nodes.map(node => node.id));
  return { project_id: projectId, graph_revision: graph.revision, nodes, runs: history.runs.filter(run => nodeIds.has(run.node_id)) };
}

export type PlanningWorkspaceView = Awaited<ReturnType<typeof readPlanningWorkspace>>;
