import type { FastifyInstance } from "fastify";
import { DramaSopCreateRequest, DramaSopActionRequest, DramaSopValidateRequest, DramaSopReviewRequest, DramaSopReviseRequest, DramaSopDecideRequest, DramaSopRun, DramaSopEvent, DramaSopEntryCheck, DramaSopPrepareRequest, DramaSopPrepareResult, PlatformError } from "@acp/contract";
import type { DramaSopService } from "../../sop/service.ts";
import type { DramaSopPreparationService } from "../../sop/prepare.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import{SopReviewResultReconcileRequest,SopReviewKnownFormatReconcileResult,SopReviewKnownDurationBoundaryResult,SopReviewAbandonUnknownRequest,SopReviewAbandonUnknownResult,SopReviewResumeAbandonedRequest}from '@acp/contract';
import type{SopProfileOperatorAuthority}from '../../sop/profile-refresh.ts';
import { SopAcceptanceStandard,SopAcceptanceStandardSetRequest,SopAcceptanceStandardQuery } from '@acp/contract';
import { registerSopWizardRoutes } from "./sop-wizard.ts";
import { assertRunNotOwnedByAutopilot, type OwnershipSource } from "./autopilot-ownership.ts";

/** Every write goes through the Runtime state machine; caller identities and scores are not trusted. */
export function registerDramaSopRoutes(app: FastifyInstance, service: DramaSopService, preparation?: DramaSopPreparationService,operator?:SopProfileOperatorAuthority, ownership?: OwnershipSource): void {
  app.post("/production/sop-prepare", async req => {
    if (!preparation) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP模板准备器未接入", "配置实际项目/CAS/编译快照读取器。", 503);
    return responseContract(DramaSopPrepareResult, preparation.prepare(coerce(DramaSopPrepareRequest, parseBody(req.body))));
  });
  app.post("/production/sop-runs", async req => responseContract(DramaSopRun, await service.create(coerce(DramaSopCreateRequest, parseBody(req.body)))));
  app.get("/projects/:projectId/sop-runs", async req => responseContract(DramaSopRun.array(), await service.list((req.params as { projectId: string }).projectId)));
  const path = "/projects/:projectId/sop-runs/:runId";
  const ids = (params: unknown) => params as { projectId: string; runId: string };
  app.get(`${path}/acceptance-standard`,async req=>{const{projectId,runId}=ids(req.params),query=coerce(SopAcceptanceStandardQuery,req.query as Record<string,unknown>);return responseContract(SopAcceptanceStandard.nullable(),service.getAcceptanceStandard(projectId,runId,query.standard_sha256));});
  app.post(`${path}/acceptance-standard`,async req=>{const{projectId,runId}=ids(req.params),header=req.headers.authorization,principal=operator&&header?.startsWith('Bearer ')?await operator.authenticate(header.slice(7),projectId):null;if(!principal)throw new PlatformError('TASK_NOT_RUNNABLE','验收标准登记须独立operator授权','使用现有配置管理员，不允许caller自报身份。',403);return responseContract(SopAcceptanceStandard,service.setAcceptanceStandard(projectId,runId,coerce(SopAcceptanceStandardSetRequest,parseBody(req.body)),principal));});
  app.post(`${path}/review-result-reconcile`,async req=>{
    const{projectId,runId}=ids(req.params),credential=req.headers.authorization;
    const actor=operator&&credential?.startsWith('Bearer ')?await operator.authenticate(credential.slice(7),projectId):null;
    if(!actor)throw new PlatformError('TASK_NOT_RUNNABLE','缺少真实SOP配置管理员授权','使用既有DPAPI配置管理员凭据；不得自报身份。',403);
    const input=coerce(SopReviewResultReconcileRequest,parseBody(req.body)),result=await service.reconcileReviewResult(projectId,runId,input,actor);
    return 'mode' in input?responseContract(SopReviewKnownDurationBoundaryResult,result):responseContract(SopReviewKnownFormatReconcileResult,result);
  });
  for(const action of ['review-abandon-unknown','review-resume-abandoned']as const)app.post(`${path}/${action}`,async req=>{const{projectId,runId}=ids(req.params),token=req.headers.authorization;const principal=operator&&token?.startsWith('Bearer ')?await operator.authenticate(token.slice(7),projectId):null;if(!principal)throw new PlatformError('TASK_NOT_RUNNABLE','补审须独立operator授权','不能自报进程或身份。',403);return action==='review-abandon-unknown'?responseContract(SopReviewAbandonUnknownResult,await service.abandonUnknownReview(projectId,runId,coerce(SopReviewAbandonUnknownRequest,parseBody(req.body)),principal)):responseContract(DramaSopRun,await service.resumeAbandonedReview(projectId,runId,coerce(SopReviewResumeAbandonedRequest,parseBody(req.body)),principal));});
  app.get(path, async req => { const { projectId, runId } = ids(req.params); return responseContract(DramaSopRun, await service.get(projectId, runId)); });
  app.get(`${path}/events`, async req => { const { projectId, runId } = ids(req.params); return responseContract(DramaSopEvent.array(), await service.events(projectId, runId)); });
  app.get(`${path}/entry-check`,async req=>{const{projectId,runId}=ids(req.params);return responseContract(DramaSopEntryCheck,await service.checkEntry(projectId,runId));});
  // The read side of the unified SOP pages (wizard view, rollback preview, production index): all read-only.
  registerSopWizardRoutes(app, service);
  for (const action of ["start", "review", "advance", "cancel"] as const) app.post(`${path}/${action}`, async req => {
    const { projectId, runId } = ids(req.params); assertRunNotOwnedByAutopilot(ownership, projectId, runId); return responseContract(DramaSopRun, await service[action](projectId, runId, coerce(DramaSopActionRequest, parseBody(req.body))));
  });
  app.post(`${path}/validate`, async req => { const { projectId, runId } = ids(req.params); assertRunNotOwnedByAutopilot(ownership, projectId, runId); return responseContract(DramaSopRun, await service.validate(projectId, runId, coerce(DramaSopValidateRequest, parseBody(req.body)))); });
  app.post(`${path}/cross-review`, async req => { const { projectId, runId } = ids(req.params); assertRunNotOwnedByAutopilot(ownership, projectId, runId); return responseContract(DramaSopRun, await service.crossReview(projectId, runId, coerce(DramaSopReviewRequest, parseBody(req.body)))); });
  app.post(`${path}/revise`, async req => { const { projectId, runId } = ids(req.params); assertRunNotOwnedByAutopilot(ownership, projectId, runId); return responseContract(DramaSopRun, await service.revise(projectId, runId, coerce(DramaSopReviseRequest, parseBody(req.body)))); });
  app.post(`${path}/decide`, async req => {
    const { projectId, runId } = ids(req.params);
    const input = coerce(DramaSopDecideRequest, parseBody(req.body));
    // The route needs the web credential (api/human-only.ts): the user's decision on the page. The identity is the fixed page identity; a Bearer credential is not needed.
    const principal = service.authorizeHumanFromPage(projectId, runId);
    return responseContract(DramaSopRun, await service.decide(projectId, runId, input, principal));
  });
}

