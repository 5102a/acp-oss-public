import React from "react";
import type { WorkBoard, WorkbenchTaskMetrics } from "@acp/contract/tasks";
import type { ReleaseList } from "@acp/contract/distribution";
import type { AdvancedCreationOverview } from "@acp/contract/video";
import { WorkBoardView } from "../../board/WorkBoard.tsx";
import { TaskMetrics } from "../../tasks/TaskMetrics.tsx";
import { AdvancedPlanningRecords } from "../../planning/AdvancedPlanning.tsx";
import { ReleaseEvaluationCard } from "../../distribution/ReleaseEvaluationReports.tsx";
import type { PreviewProps } from "../business-model.ts";
import { EXAMPLE_AT, LONG_TEXT, PreviewCase, exampleTitle, usePreviewAction } from "./PreviewCase.tsx";
import "../../board/work-board.css";
import "../../tasks/workbench-tasks.css";
import "../../planning/planning-workspace.css";

export default function OperationsPreview({module,state}:PreviewProps):JSX.Element {
 const {action,feedback}=usePreviewAction();
 if(module==="board") {
 const board:WorkBoard={schema:"acp-work-board-v1",generated_at:EXAMPLE_AT,sources:[{source:"songs",ok:state!=="error"}],counts:{decide:2,running:0,stalled:0,works:0},decisions:[0,1].map(index=>({key:"gallery-"+index,kind:"authorize_release",title:exampleTitle(state,index?"海边的信":"夜航"),ask:state==="long"&&!index?LONG_TEXT:"试听后决定是否授权发行",project_id:"gallery-project",subject:{type:"song",id:"gallery-song"},cover_material_id:null,since:EXAMPLE_AT,facts:[{label:"版本",value:"v2"},{label:"说明",value:index?"候选已就绪":LONG_TEXT}],usage:null,href:"/music"})),running:[],works:[]};
 return <PreviewCase title="待办卡片与底部基线" components="WorkBoardView, DescriptionList"><WorkBoardView board={board}/></PreviewCase>;
 }
 if(module==="tasks") {
 const unknown:WorkbenchTaskMetrics["queue"]={milliseconds:null,from:null,to:null,state:"unknown",source:"unavailable",note:"原记录未提供起止时刻"};
 const metrics:WorkbenchTaskMetrics={observed_at:EXAMPLE_AT,queue:{...unknown,milliseconds:1234,state:"elapsed"},execution:unknown,cost:{state:"partial",unknown_records:1,note:state==="long"?LONG_TEXT:"部分费用缺少原始回执",charges:[{amount:35,currency:"RH_COIN",region:"cn",external_task_id:"gallery-task",receipts:[{node_run_id:"gallery-run",provider:"runninghub",sha256:"a".repeat(64),field:"output_files[].consumeCoins"}]}]}};
 return <PreviewCase title="任务耗时、费用与原始依据" components="TaskMetrics, DescriptionList"><TaskMetrics metrics={state==="error"?undefined:metrics}/></PreviewCase>;
 }
 if(module==="planning") {
 const view:AdvancedCreationOverview={project_id:"gallery-project",project_status:"active",read_only:true,no_execution_permit:true,scenes:[{kind:"mv",title:"MV 策划",prepare_path:null,execution_qualification:"not_evaluated",reason:"尚未评估执行资格"}],sources:[{source_kind:"production_plan",available:state!=="error",returned:1,truncated:false,limit:100,reason:state==="error"?"读取失败，已有记录仍保留":null}],records:[{kind:"mv",source_kind:"production_plan",source_id:"gallery-plan",status:"awaiting_review",stage:"storyboard",updated_at:EXAMPLE_AT,song_version:null,source_refs:[],job_ids:["gallery-job"],blockers:[state==="long"?LONG_TEXT:"等待审阅计划"],qualification:"not_evaluated",human_decision:"required",next_actions:[{operation_id:"read",method:"GET",path:"/plans/gallery-plan",label:"查看原计划",reason:"保留来源"}]}]};
 return <PreviewCase title="计划记录与按需展开的来源" components="AdvancedPlanningRecords"><AdvancedPlanningRecords view={view}/></PreviewCase>;
 }
 if(module==="distribution") {
 const row:ReleaseList["items"][number]={candidate_id:"gallery-report",created_at:EXAMPLE_AT,work_id:"gallery-work",work_title:exampleTitle(state,"夜航"),work_type:"music",platforms:["qishui"],cover_material_id:null,passed:state!=="error",state:state==="error"?"failed":"scored",content_state:"scored",content_passed:true,entry_states:[state==="error"?"failed":"scored"],entry_passed:[state!=="error"],reused_content_from:null};
 return <><PreviewCase title="准出卡片与评分状态" components="ReleaseEvaluationCard"><div className="attention-grid">{[row,{...row,candidate_id:"gallery-report-2",work_title:state==="long"?LONG_TEXT:"海边的信"}].map(item=><ReleaseEvaluationCard key={item.candidate_id} row={item} onOpen={action}/>)}</div></PreviewCase>{feedback}</>;
 }
 return <>{feedback}</>;
}
