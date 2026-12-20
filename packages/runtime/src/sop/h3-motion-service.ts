import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { H3_MOTION_SOP_STAGES, H3MotionSopAction, H3MotionSopCreate, H3MotionSopReview, H3MotionSopRevise, PlatformError, type H3MotionSopRun, type H3MotionSopStage, type H3MotionSopEvidence } from "@acp/contract";
import { SqliteH3MotionSopRepository } from "./h3-motion-repo.ts";

export interface H3MotionSopContext {run:H3MotionSopRun;stage:H3MotionSopStage;signal?:AbortSignal;}
export class H3WorkRootError extends PlatformError {
  constructor(message:string) { super('TASK_NOT_RUNNABLE',message,'原运行保留只读；在当前受控动作目录建立新的执行，不改写历史job_root。',409); }
}
export interface H3MotionSopExecution {status:"passed"|"blocked"|"review_pending"|"running";outputs:Record<string,unknown>;evidence:string[];reason:string;}
export interface H3MotionSopDependencies {
  /** Reject foreign execution roots before changing a historical run or touching its files. */
  assertRunRoot?(run:H3MotionSopRun):void;
  execute(context:H3MotionSopContext):Promise<H3MotionSopExecution>;
  /** Verify current file bytes against frozen sources, never just caller-supplied hash strings. */
  checkClosure(run:H3MotionSopRun):Promise<void>;
  /** Resolve trusted CAS evidence, verify actual SHA, project/source/closure and reviewer origin. */
  review(context:H3MotionSopContext,evidence:H3MotionSopEvidence):Promise<{decision:"pass"|"rework"|"cannot_judge";evidence:string[];reason:string}>;
  /** Cancel only tasks owned by this frozen run; confirmed means backend reconciliation found none still running. */
  cancel?(context:H3MotionSopContext):Promise<{confirmed:boolean;evidence:string[];reason:string;outputs?:Record<string,unknown>}>;
  /** Check durable job receipts too: a submit-unknown attempt may have no stage.outputs task_id yet. */
  assertNoActiveJobs?(run:H3MotionSopRun):void;
}
export function h3MotionSopHash(value:unknown):string {const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==="object"?Object.fromEntries(Object.entries(v as Record<string,unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");}
export class H3MotionSopService {
  private readonly busy=new Set<string>();
  constructor(private readonly repo:SqliteH3MotionSopRepository,private readonly deps:H3MotionSopDependencies){}
  get(project:string,id:string):H3MotionSopRun {const run=this.repo.get(project,id);if(!run)throw new PlatformError("TASK_NOT_FOUND","H3动作迁移SOP不存在","核对项目与run_id。",404);return run;}
  list(project:string){return this.repo.list(project);}
  events(project:string,id:string){this.get(project,id);return this.repo.events(project,id);}
  create(raw:unknown):H3MotionSopRun {const input=H3MotionSopCreate.parse(raw);if(!isAbsolute(input.job_root))throw new PlatformError("VALIDATION_FAILED","job_root必须绝对路径","使用本项目素材根目录。",422);const hash=h3MotionSopHash({action:"create",input});const replay=this.repo.replay(input.project_id,input.idempotency_key,hash);if(replay)return replay;
    const now=new Date().toISOString(),closure=h3MotionSopHash({job_root:input.job_root,inputs:input.inputs,config:input.config});
    const run:H3MotionSopRun={schema:"h3-rgb-motion-sop-run-v1",run_id:`h3_sop_${randomUUID()}`,project_id:input.project_id,job_root:input.job_root,inputs:input.inputs,config:input.config,input_config_sha256:closure,revision:0,current_stage:"S0",status:"ready",stages:H3_MOTION_SOP_STAGES.map(stage=>({stage,status:"pending",attempt:0,input_config_sha256:closure,outputs:{},evidence:[],reason:"",review_artifacts:[]})),created_at:now,updated_at:now};
    return this.save(run,null,input.idempotency_key,hash,"created");
  }
  private save(run:H3MotionSopRun,expected:number|null,key:string,hash:string,kind:string):H3MotionSopRun {this.deps.assertRunRoot?.(run);run.updated_at=new Date().toISOString();return this.repo.save(run,expected,key,hash,{event_id:`h3_sop_event_${randomUUID()}`,project_id:run.project_id,run_id:run.run_id,revision:run.revision,stage:run.current_stage,kind,payload:{status:run.status,input_config_sha256:run.input_config_sha256},created_at:run.updated_at});}
  private begin(project:string,id:string,action:string,input:{expected_revision:number;idempotency_key:string}) {const hash=h3MotionSopHash({id,action,input});const replay=this.repo.replay(project,input.idempotency_key,hash);if(replay)return {run:replay,hash,replay:true};const run=this.get(project,id);this.deps.assertRunRoot?.(run);if(run.revision!==input.expected_revision)throw new PlatformError("GRAPH_CONFLICT","H3 SOP revision已变化","读取当前状态后重试。",409);if(run.status==="completed"||run.status==="canceled")throw new PlatformError("TASK_NOT_RUNNABLE","H3 SOP运行已结束","保留原运行，必要时创建新运行。",409);return {run,hash,replay:false};}
  private stage(run:H3MotionSopRun){return run.stages[H3_MOTION_SOP_STAGES.indexOf(run.current_stage)]!;}
  private parents(run:H3MotionSopRun){const index=H3_MOTION_SOP_STAGES.indexOf(run.current_stage);if(run.stages.slice(0,index).some(s=>s.status!=="passed"||s.input_config_sha256!==run.input_config_sha256))throw new PlatformError("TASK_NOT_RUNNABLE","前置阶段尚未通过或素材闭包失效","完成前置阶段，不跳步。",409);}
  private async checkFrozen(run:H3MotionSopRun):Promise<boolean> {
    try{await this.deps.checkClosure(run);return true;}
    catch(error){if(error instanceof H3WorkRootError)throw error;const reason=`冻结素材失效：${error instanceof Error?error.message:String(error)}`;for(const s of run.stages){s.status="invalidated";s.reason=reason;}run.current_stage="S0";run.stages[0]!.status="blocked";run.status="blocked";return false;}
  }
  async action(project:string,id:string,action:"start"|"execute"|"poll"|"advance"|"cancel",raw:unknown):Promise<H3MotionSopRun>{
    const input=H3MotionSopAction.parse(raw),command=this.begin(project,id,action,input);if(command.replay)return command.run;
    if(this.busy.has(id))throw new PlatformError("RUNTIME_BUSY","此SOP受管执行器仍在执行","读取状态，稍后poll；不得重复提交。",409);
    const run=command.run,stage=this.stage(run);this.parents(run);
    if(action==="cancel"){
      this.busy.add(id);
      try {
        const hasTask=run.stages.some(s=>Boolean(s.outputs.task_id)||Boolean(s.outputs.asset_job));
        const result=this.deps.cancel?await this.deps.cancel({run:structuredClone(run),stage:run.current_stage}):{confirmed:!hasTask,evidence:[],reason:hasTask?"未接入本任务后端取消与对账，不能声称取消完成":"尚无外部任务，取消流程已确认"};
        stage.evidence.push(...result.evidence);stage.reason=result.reason;stage.outputs={...stage.outputs,...result.outputs,cancel_confirmed:result.confirmed};
        if(result.confirmed){run.status="canceled";for(const s of run.stages)if(s.status!=="passed")s.status="canceled";}
        else {run.status="blocked";stage.status="blocked";}
      }catch(error){if(error instanceof H3WorkRootError)throw error;stage.status="blocked";run.status="blocked";stage.reason=`取消尚未确认：${error instanceof Error?error.message:String(error)}`;}
      finally{this.busy.delete(id);}
    }
    else if(action==="start"){if(!["pending","blocked","invalidated"].includes(stage.status))throw new PlatformError("TASK_NOT_RUNNABLE","当前阶段不能再次start","running使用execute/poll，passed使用advance。",409);stage.status="running";stage.attempt++;stage.reason="阶段已启动，等待受管执行器";run.status="running";}
    else if(action==="advance") {if(stage.status!=="passed")throw new PlatformError("TASK_NOT_RUNNABLE","阶段准出尚未通过","execute/review完成准出后才能推进。",409);if(await this.checkFrozen(run)){const index=H3_MOTION_SOP_STAGES.indexOf(run.current_stage);if(index===6)run.status="completed";else{run.current_stage=H3_MOTION_SOP_STAGES[index+1]!;run.status="ready";}}}
    else {if(stage.status!=="running")throw new PlatformError("TASK_NOT_RUNNABLE","只有running阶段可执行或对账","先start；review_pending使用review。",409);this.busy.add(id);try{if(await this.checkFrozen(run)){const result=await this.deps.execute({run:structuredClone(run),stage:run.current_stage});stage.status=result.status;stage.outputs=result.outputs;stage.evidence=result.evidence;stage.reason=result.reason;run.status=result.status==="passed"?"ready":result.status;}}catch(error){if(error instanceof H3WorkRootError)throw error;stage.status="blocked";stage.reason=error instanceof Error?error.message:String(error);run.status="blocked";}finally{this.busy.delete(id);}}
    run.revision++;return this.save(run,input.expected_revision,input.idempotency_key,command.hash,action);
  }
  async review(project:string,id:string,raw:unknown):Promise<H3MotionSopRun>{const input=H3MotionSopReview.parse(raw),command=this.begin(project,id,"review",input);if(command.replay)return command.run;const run=command.run,stage=this.stage(run);this.parents(run);if(stage.status!=="review_pending")throw new PlatformError("TASK_NOT_RUNNABLE","阶段未在等待审核","受管执行器产出证据后再审。",409);if(!await this.checkFrozen(run)){run.revision++;return this.save(run,input.expected_revision,input.idempotency_key,command.hash,"closure-invalidated");}const result=await this.deps.review({run:structuredClone(run),stage:run.current_stage},input.evidence_artifact);stage.review_artifacts.push(input.evidence_artifact);stage.evidence.push(...result.evidence);stage.reason=result.reason;stage.status=result.decision==="pass"?"passed":result.decision==="rework"?"blocked":"review_pending";run.status=stage.status==="passed"?"ready":stage.status;run.revision++;return this.save(run,input.expected_revision,input.idempotency_key,command.hash,"review");}
  revise(project:string,id:string,raw:unknown):H3MotionSopRun {const input=H3MotionSopRevise.parse(raw),command=this.begin(project,id,"revise",input);if(command.replay)return command.run;if(this.busy.has(id)||command.run.status==="running"||command.run.stages.some(s=>s.status==="blocked"&&(s.outputs.task_id||s.outputs.asset_job)))throw new PlatformError("RUNTIME_BUSY","外部任务尚在执行或取消未确认，不能改闭包","先完成原任务，或确认取消后创建新运行。",409);const run=command.run;this.deps.assertNoActiveJobs?.(run);run.inputs=input.inputs;run.config=input.config;run.input_config_sha256=h3MotionSopHash({job_root:run.job_root,inputs:run.inputs,config:run.config});for(const stage of run.stages){stage.status="invalidated";stage.reason=input.reason;stage.input_config_sha256=run.input_config_sha256;stage.outputs={};stage.evidence=[];stage.review_artifacts=[];}run.current_stage="S0";run.status="ready";run.revision++;return this.save(run,input.expected_revision,input.idempotency_key,command.hash,"revised");}
}
