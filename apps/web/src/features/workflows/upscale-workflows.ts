import type { WorkflowIOSchema } from '@acp/contract/workflows';
import imageDoc from '../../../../../packages/adapter-comfyui/resources/vosr2/image_upscale.visual.json';
import imageIO from '../../../../../packages/adapter-comfyui/resources/vosr2/image_upscale.io.json';
import videoDoc from '../../../../../packages/adapter-comfyui/resources/vosr2/video_upscale.visual.json';
import videoIO from '../../../../../packages/adapter-comfyui/resources/vosr2/video_upscale.io.json';

export const UPSCALE_WORKFLOWS = [
  { id: 'vosr2_image', category: '图像超分', name: 'VOSR2 图片超分', description: '原图按倍率超分，默认 3 倍，输出 PNG', doc: imageDoc, io: imageIO as WorkflowIOSchema },
  { id: 'vosr2_video', category: '视频超分', name: 'VOSR2 低分辨率视频放大', description: '原尺寸默认放大 2 倍，保留读取帧率并接回原音频，输出 MP4', doc: videoDoc, io: videoIO as WorkflowIOSchema },
] as const;

type LibraryClient = {
  listWorkflows(projectId: string): Promise<{ workflows: Array<{ workflow_id: string; name: string; revision: number }> }>;
  createWorkflow(projectId: string, input: { name: string; doc: Record<string, unknown>; io_schema: WorkflowIOSchema }): Promise<{ workflow_id: string; name: string; revision: number }>;
  getWorkflow(projectId: string, workflowId: string): Promise<{ doc: Record<string, unknown> }>;
};
const pending = new Map<string, Promise<{ workflow_id: string; name: string; revision: number }>>();

/** Import on selection, through the project's existing versioned library API. */
export async function ensureUpscaleWorkflow(client: LibraryClient, projectId: string, builtinId: string) {
  const builtin = UPSCALE_WORKFLOWS.find(entry => entry.id === builtinId);
  if (!builtin) throw new Error(`未知超分工作流：${builtinId}`);
  const key = `${projectId}:${builtinId}`;
  if (pending.has(key)) return pending.get(key)!;
  const operation = (async () => {
    const { workflows } = await client.listWorkflows(projectId);
    // A matching name alone does not establish template identity.
    const name = `${builtin.category} / ${builtin.name}`;
    for (const entry of workflows.filter(workflow => workflow.name === name)) {
      const detail = await client.getWorkflow(projectId, entry.workflow_id);
      const extra = detail.doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined;
      if (extra?.acp?.builtin_workflow_id === builtinId) return entry;
    }
    return client.createWorkflow(projectId, { name, doc: structuredClone(builtin.doc), io_schema: structuredClone(builtin.io) });
  })();
  pending.set(key, operation);
  try { return await operation; } finally { pending.delete(key); }
}
