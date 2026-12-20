import type { DatabaseSync } from "node:sqlite";
import { PlatformError, H3MotionSopRun, H3MotionSopEvent } from "@acp/contract";

export function createH3MotionSopTables(db:DatabaseSync):void {
  db.exec(`CREATE TABLE IF NOT EXISTS h3_motion_sop_runs(project_id TEXT NOT NULL,run_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS h3_motion_sop_commands(project_id TEXT NOT NULL,command_key TEXT NOT NULL,request_hash TEXT NOT NULL,result_json TEXT NOT NULL,PRIMARY KEY(project_id,command_key));
    CREATE TABLE IF NOT EXISTS h3_motion_sop_events(event_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,run_id TEXT NOT NULL,revision INTEGER NOT NULL,event_json TEXT NOT NULL,UNIQUE(project_id,run_id,revision));`);
}
export class SqliteH3MotionSopRepository {
  constructor(private readonly db:DatabaseSync){}
  get(projectId:string,runId:string):H3MotionSopRun|undefined {const row=this.db.prepare("SELECT * FROM h3_motion_sop_runs WHERE project_id=? AND run_id=?").get(projectId,runId);if(!row)return;const run=H3MotionSopRun.parse(JSON.parse(String(row.state_json)));if(run.revision!==row.revision||run.run_id!==row.run_id||run.project_id!==row.project_id)throw new Error("H3 SOP持久身份失配");return run;}
  list(projectId:string):H3MotionSopRun[]{return this.db.prepare("SELECT state_json FROM h3_motion_sop_runs WHERE project_id=? ORDER BY run_id").all(projectId).map(row=>H3MotionSopRun.parse(JSON.parse(String(row.state_json))));}
  events(projectId:string,runId:string):H3MotionSopEvent[]{return this.db.prepare("SELECT event_json FROM h3_motion_sop_events WHERE project_id=? AND run_id=? ORDER BY revision").all(projectId,runId).map(row=>H3MotionSopEvent.parse(JSON.parse(String(row.event_json))));}
  replay(projectId:string,key:string,hash:string):H3MotionSopRun|undefined {const row=this.db.prepare("SELECT request_hash,result_json FROM h3_motion_sop_commands WHERE project_id=? AND command_key=?").get(projectId,key);if(!row)return;if(row.request_hash!==hash)throw new PlatformError("IDEMPOTENCY_CONFLICT","H3 SOP幂等键已有不同请求","使用原请求或新的幂等键。",409);return H3MotionSopRun.parse(JSON.parse(String(row.result_json)));}
  save(run:H3MotionSopRun,expected:number|null,key:string,hash:string,event:H3MotionSopEvent):H3MotionSopRun {
    H3MotionSopRun.parse(run);H3MotionSopEvent.parse(event);
    this.db.exec("BEGIN IMMEDIATE");try{const replay=this.replay(run.project_id,key,hash);if(replay){this.db.exec("COMMIT");return replay;}
      if(expected===null)this.db.prepare("INSERT INTO h3_motion_sop_runs VALUES(?,?,?,?)").run(run.project_id,run.run_id,run.revision,JSON.stringify(run));
      else {if(run.revision!==expected+1)throw new Error("H3 SOP revision必须单步递增");const result=this.db.prepare("UPDATE h3_motion_sop_runs SET revision=?,state_json=? WHERE project_id=? AND run_id=? AND revision=?").run(run.revision,JSON.stringify(run),run.project_id,run.run_id,expected);if(result.changes!==1)throw new PlatformError("GRAPH_CONFLICT","H3 SOP状态已改变","重新get并核对revision。",409);}
      if(event.revision!==run.revision||event.run_id!==run.run_id||event.project_id!==run.project_id)throw new Error("H3 SOP事件身份失配");
      this.db.prepare("INSERT INTO h3_motion_sop_commands VALUES(?,?,?,?)").run(run.project_id,key,hash,JSON.stringify(run));
      this.db.prepare("INSERT INTO h3_motion_sop_events VALUES(?,?,?,?,?)").run(event.event_id,run.project_id,run.run_id,run.revision,JSON.stringify(event));this.db.exec("COMMIT");return run;
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
}
