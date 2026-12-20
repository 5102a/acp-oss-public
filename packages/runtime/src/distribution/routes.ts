import { responseContract } from "../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { ObserveReleaseInput,ReleaseObservation,ReleaseObservations,ReleaseDelivery,ReleaseReport,ReleaseList,ReleaseListQuery,ReleaseStandards,ReleaseReviewPacket,RecordReleaseReview,AttentionList, AttentionListQuery, AttentionEvaluation,  AttentionSnapshot, AttentionGate, AttentionRubric, DistributionChannelHealth, DistributionHealthQuery, DistributionRun, DistributionRunSpecsResponse, DistributionRunsQuery, DistributionRunsResponse, DistributionStartInput, PlatformError } from "@acp/contract";
import { ATTENTION_RUBRIC } from './attention-service.ts';
import {RELEASE_STANDARDS} from './release-standards.ts';
import type {LlmSettingsService} from '../system/llm-settings.ts';
import type { RuntimeService } from '../store.ts';
import { DistributionManager } from "./distribution-manager.ts";
import { coerce, parseBody } from "../api/validation.ts";

/** Distribution routes are retained for existing clients; callers must explicitly request a run. */
export function registerDistributionRoutes(app: FastifyInstance, configured?: DistributionManager, runtime?: RuntimeService, llmSettings?:LlmSettingsService): void {
  const distribution = configured ?? new DistributionManager();
  app.get('/release-evaluations/standards',async()=>responseContract(ReleaseStandards,RELEASE_STANDARDS));
  app.get('/release-evaluations',async req=>responseContract(ReleaseList,distribution.getReleaseEvaluationService().history().list(coerce(ReleaseListQuery,(req.query??{}) as Record<string,unknown>))));
  app.post('/release-evaluations',async req=>responseContract(ReleaseReport,await distribution.getReleaseEvaluationService(runtime).start(coerce(ReleaseDelivery,parseBody(req.body)))));
  app.get<{Params:{id:string}}>('/release-evaluations/:id',async req=>responseContract(ReleaseReport,distribution.getReleaseEvaluationService().history().get(req.params.id)));
  app.post<{Params:{id:string}}>('/release-evaluations/:id/prepare',async req=>responseContract(ReleaseReport,await distribution.getReleaseEvaluationService(runtime).prepare(req.params.id)));
  app.get<{Params:{id:string;assignment:string}}>('/release-evaluations/:id/packets/:assignment',async req=>responseContract(ReleaseReviewPacket,distribution.getReleaseEvaluationService().packet(req.params.id,req.params.assignment)));
  app.post<{Params:{id:string}}>('/release-evaluations/:id/reviews',async req=>responseContract(ReleaseReport,await distribution.getReleaseEvaluationService(runtime).record(req.params.id,coerce(RecordReleaseReview,parseBody(req.body)))));
  app.get<{Params:{id:string;assignment:string}}>('/release-evaluations/:id/observations/:assignment',async req=>responseContract(ReleaseObservations,distribution.getReleaseEvaluationService().observations(req.params.id,req.params.assignment)));
  app.post<{Params:{id:string}}>('/release-evaluations/:id/observe',async req=>{const input=coerce(ObserveReleaseInput,parseBody(req.body));return responseContract(ReleaseObservation,await distribution.getReleaseEvaluationService(runtime,llmSettings?()=>llmSettings.route():undefined).observe(req.params.id,input.assignment_id,input.material_id,input.transcript_material_id,input.retry_unknown_receipt_sha256));});
  app.get('/distribution/attention/rubric', async()=>responseContract(AttentionRubric,ATTENTION_RUBRIC));
  app.get('/distribution/attention/evaluations',async req=>responseContract(AttentionList,distribution.getAttentionService().list(coerce(AttentionListQuery,(req.query??{}) as Record<string,unknown>))));
  app.get<{Params:{id:string}}>('/distribution/attention/evaluations/:id',async req=>responseContract(AttentionEvaluation,distribution.getAttentionService().get(req.params.id)));
  app.post('/release-evaluations/check',async req=>responseContract(AttentionGate,distribution.getReleaseEvaluationService().check(coerce(AttentionSnapshot,parseBody(req.body)))));
  const runId = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) {
      throw new PlatformError("VALIDATION_FAILED", "distribution run ID must be a non-empty string", "Use the distribution_run_id returned by the API.", 400);
    }
    return value;
  };
  app.get("/distribution/channels/health", async (req) => responseContract(DistributionChannelHealth, await distribution.checkChannelsHealth(coerce(DistributionHealthQuery, (req.query ?? {}) as Record<string, unknown>))));
  app.post("/distribution/runs", async (req) => {
    // Formal modes need the target Runtime human credential (Bearer); draft_only stays open to agents.
    const header = req.headers.authorization, credential = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : undefined;
    const input=coerce(DistributionStartInput,parseBody(req.body));
    const platform_options:Parameters<DistributionManager['startDistributionRun']>[0]['platform_options']={};
    for(const platform of input.platforms){
      const id=input.platform_specs?.[platform]?.cover_image_id??input.cover_image_id;
      if(id&&runtime){const cover=runtime.readMaterialV2Bytes(id);platform_options[platform]={cover_bytes:cover.bytes,cover_mime_type:cover.mime};}
    }
    return responseContract(DistributionRun, await distribution.startDistributionRun({...input,platform_options}, { credential }));
  });
  app.get("/distribution/runs", async (req) => {
    const query = coerce(DistributionRunsQuery, (req.query ?? {}) as Record<string, unknown>);
    return responseContract(DistributionRunsResponse, { runs: distribution.listDistributionRuns(query.delivery_id) });
  });
  app.get("/distribution/runs/:id", async (req) => {
    const id = runId((req.params as { id: unknown }).id);
    const run = distribution.getDistributionRun(id);
    if (!run) throw new PlatformError("TASK_NOT_FOUND", `Distribution run ${id} not found`, "Check the distribution run ID and retry.", 404);
    return responseContract(DistributionRun, run);
  });
  app.get("/distribution/runs/:id/specs", async (req) => {
    const id = runId((req.params as { id: unknown }).id);
    const run = distribution.getDistributionRun(id);
    if (!run) throw new PlatformError("TASK_NOT_FOUND", `Distribution run ${id} not found`, "Check the distribution run ID.", 404);
    return responseContract(DistributionRunSpecsResponse, { distribution_run_id: id, specs: distribution.getRunSpecs(id) });
  });
}
