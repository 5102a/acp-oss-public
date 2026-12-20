import type { FastifyInstance } from "fastify";
import { H3MotionSopRun, H3MotionSopEvent, H3MotionSopCreate, H3MotionSopAction, H3MotionSopReview, H3MotionSopRevise } from "@acp/contract";
import type { H3MotionSopService } from "../../sop/h3-motion-service.ts";
import { responseContract } from "../response-validation.ts";
import { coerce, parseBody } from "../validation.ts";
export function registerH3MotionSopRoutes(app:FastifyInstance,service:H3MotionSopService):void {
  app.post("/production/h3-motion-sop-runs",async req=>responseContract(H3MotionSopRun,service.create(coerce(H3MotionSopCreate,parseBody(req.body)))));
  app.get("/projects/:projectId/h3-motion-sop-runs",async req=>responseContract(H3MotionSopRun.array(),service.list((req.params as {projectId:string}).projectId)));
  const path="/projects/:projectId/h3-motion-sop-runs/:runId";
  const ids=(params:unknown)=>params as {projectId:string;runId:string};
  app.get(path,async req=>{const {projectId,runId}=ids(req.params);return responseContract(H3MotionSopRun,service.get(projectId,runId));});
  app.get(`${path}/events`,async req=>{const {projectId,runId}=ids(req.params);return responseContract(H3MotionSopEvent.array(),service.events(projectId,runId));});
  for(const action of ["start","execute","poll","advance","cancel"] as const)app.post(`${path}/${action}`,async req=>{const {projectId,runId}=ids(req.params);return responseContract(H3MotionSopRun,await service.action(projectId,runId,action,coerce(H3MotionSopAction,parseBody(req.body))));});
  app.post(`${path}/review`,async req=>{const {projectId,runId}=ids(req.params);return responseContract(H3MotionSopRun,await service.review(projectId,runId,coerce(H3MotionSopReview,parseBody(req.body))));});
  app.post(`${path}/revise`,async req=>{const {projectId,runId}=ids(req.params);return responseContract(H3MotionSopRun,service.revise(projectId,runId,coerce(H3MotionSopRevise,parseBody(req.body))));});
}
