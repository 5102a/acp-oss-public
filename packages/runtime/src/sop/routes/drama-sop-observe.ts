import type{FastifyInstance}from'fastify';
import{SopExecutionObservation}from'@acp/contract';
import type{SopExecutionObserver}from'../../sop/execution-observer.ts';
import{responseContract}from'../../api/response-validation.ts';
export function registerDramaSopObserveRoutes(app:FastifyInstance,observer:SopExecutionObserver):void{
 app.get('/projects/:projectId/sop-executions/:executionId/observe',req=>{const{projectId,executionId}=req.params as{projectId:string;executionId:string};return responseContract(SopExecutionObservation,observer.observe(projectId,executionId));});
}
