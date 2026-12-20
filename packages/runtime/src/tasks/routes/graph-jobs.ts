import { prepareGenerationCopies } from '../../execution/generation-copies.ts';
import type { GraphService } from '../../graph-service.ts';
import type { RuntimeService } from '../../store.ts';
import type { MusicWorkspaceService } from '../../workbench/music-workspace-service.ts';
import type { WorkflowService } from '../../workflows/workflow-service.ts';
import { PreparedGenerationCopies } from '@acp/contract';
import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { GraphJob, GraphJobListResponse, GraphJobEvent, PlatformError, SubmitGraphJobInput, RecoverCloudGraphJobInput,
  CreatePaidAuthorizationInput, PaidAuthorizationResult, PaidQuote, PaidQuoteRequest, GraphJobProviderTasks, GraphJobListQuery, GraphCloudQueueLoad } from "@acp/contract";
import type { GraphJobService } from "../../graph-job-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";

export function registerGraphJobRoutes(app: FastifyInstance, jobs?: GraphJobService, graphs?: GraphService, workflows?: WorkflowService, runtime?: RuntimeService, music?: MusicWorkspaceService): void {
  const requireJobs = (): GraphJobService => {
    if (!jobs) throw new PlatformError("ADAPTER_UNAVAILABLE", "持久图任务服务未启用", "使用版本化 Runtime 存储。", 503);
    return jobs;
  };
  app.post('/projects/:id/graph/nodes/:nodeId/generation-copies', async req => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    if (!graphs || !workflows) throw new PlatformError('ADAPTER_UNAVAILABLE', '多份生成准备服务未启用', '启用图与工作流服务。', 503);
    return responseContract(PreparedGenerationCopies, await prepareGenerationCopies(graphs, workflows, id, nodeId, parseBody(req.body), runtime, music, jobs ? node => jobs.snapshotCandidateInputs(id, node) : undefined));
  });
  app.get('/graph/queue-load',async()=>{const load=requireJobs().cloudQueueLoad();return responseContract(GraphCloudQueueLoad,{cn:load.get('cn')??0,international:load.get('international')??0});});
  app.post("/projects/:id/graph/nodes/:nodeId/jobs", async (req, reply) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const input = coerce(SubmitGraphJobInput, parseBody(req.body));
    const { idempotency_key, ...options } = input;
    const job = await requireJobs().submit(id, nodeId, idempotency_key, options);
    return reply.code(job.status === "queued" ? 202 : 200).send(responseContract(GraphJob, job));
  });
  // Server-side paid gate: read-only quote (what a job on this node costs in paid submissions) and the authorization that a later job submit needs.
  app.post("/projects/:id/graph/nodes/:nodeId/paid-quote", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const { idempotency_key } = coerce(PaidQuoteRequest, parseBody(req.body));
    return responseContract(PaidQuote, requireJobs().paidQuote(id, nodeId, idempotency_key));
  });
  app.post("/paid-authorizations", async (req) =>
    responseContract(PaidAuthorizationResult, requireJobs().createPaidAuthorization(coerce(CreatePaidAuthorizationInput, parseBody(req.body)))));
  app.get("/graph/jobs/:jobId", async (req) => {
    const { jobId } = req.params as { jobId: string };
    return responseContract(GraphJob, requireJobs().get(jobId));
  });
  // Read-only: the provider identity (provider, request_hash, external task id, state, site) of every node run of a job; the input of `graph reconcile-cloud`.
  app.get("/graph/jobs/:jobId/provider-tasks", async (req) => {
    const { jobId } = req.params as { jobId: string };
    const diagnostics = req.headers['x-acp-provider-diagnostics'];
    return responseContract(GraphJobProviderTasks, requireJobs().providerTasks(jobId, diagnostics === 'v1' || diagnostics === 'v2' || diagnostics === 'v3', diagnostics === 'v2' || diagnostics === 'v3', diagnostics === 'v3'));
  });
  app.get("/projects/:id/graph/jobs", async (req) => {
    const { id } = req.params as { id: string };
    const query=coerce(GraphJobListQuery,(req.query??{}) as Record<string,unknown>);
    return responseContract(GraphJobListResponse, { jobs: requireJobs().listProject(id,query.node_id) });
  });
  app.get("/graph/jobs/:jobId/events", async (req) => {
    const { jobId } = req.params as { jobId: string };
    const { since } = req.query as { since?: string };
    return responseContract(GraphJobEvent.array(), requireJobs().events(jobId, since === undefined ? 0 : Number(since)));
  });
  app.post("/graph/jobs/:jobId/cancel", async (req) => {
    const { jobId } = req.params as { jobId: string };
    return responseContract(GraphJob, await requireJobs().cancel(jobId));
  });
  app.post("/graph/jobs/:jobId/reconcile-cloud", async (req) => {
    const { jobId } = req.params as { jobId: string };
    const input = coerce(RecoverCloudGraphJobInput, parseBody(req.body));
    return responseContract(GraphJob, await requireJobs().recoverCloudFailedJob(jobId, input));
  });
}
