import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export async function runWorkflowCommand(api: Pick<HttpCreativePlatformApi, 'listWorkflowDocuments' | 'createWorkflowDocument' | 'getWorkflowDocument' | 'updateWorkflowDocument'>, sub: string | undefined, positional: string[], flags: Record<string, string | boolean>,
  readBody: (flags: Record<string, string | boolean>) => Record<string, unknown>, print: (value: unknown) => void) {
  const projectId = positional[0], workflowId = positional[1];
  if (!projectId) throw new PlatformError("VALIDATION_FAILED", "workflows需要project_id", "acp workflows <create|get|list|update> <project_id> [workflow_id]", 400);
  if (sub === "list") { print(await api.listWorkflowDocuments(projectId)); return; }
  if (sub === "create") { print(await api.createWorkflowDocument(projectId, readBody(flags) as any)); return; }
  if (!workflowId) throw new PlatformError("VALIDATION_FAILED", "workflows get/update需要workflow_id", "指定本项目真实工作流ID。", 400);
  if (sub === "get") {
    const rawRevision = flags.revision;
    if (rawRevision !== undefined && (typeof rawRevision !== "string" || !/^[1-9]\d*$/.test(rawRevision) || !Number.isSafeInteger(Number(rawRevision)))) throw new PlatformError("VALIDATION_FAILED", "revision必须为正整数", "acp workflows get <project> <workflow> --revision 1", 400);
    print(await api.getWorkflowDocument(projectId, workflowId, rawRevision === undefined ? undefined : Number(rawRevision))); return;
  }
  if (sub === "update") {
    const body = readBody(flags) as Record<string, unknown>;
    if (!Number.isSafeInteger(body.expected_revision) || Number(body.expected_revision) < 1) throw new PlatformError("VALIDATION_FAILED", "工作流更新必须给expected_revision", "先get当前版本，再提交完整更新。", 400);
    print(await api.updateWorkflowDocument(projectId, workflowId, body)); return;
  }
  throw new PlatformError("VALIDATION_FAILED", "未知workflows子命令", "create|get|list|update", 400);
}
