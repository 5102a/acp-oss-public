import {closeSync,existsSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {mkdirSync} from 'node:fs';

export const MUSIC_FINISH_REVIEW_ROUND_LIMIT_SUPPORTED=true;
/** Per task type (blind / brief / recheck, per model) and song: the first attempt plus at most 2 explicit retries with a recorded reason (3 in total; user rule 2026-10-23).
 * The one definition: music-finish enforces it. */
export const MAX_DUAL_REVIEW_ATTEMPTS=3;
type Stage='lyrics'|'listening';
type Reservation={stage:Stage;round:number;handle:string;at:string;outcome?:any};
type Candidate={run_dir:string;starts:Partial<Record<Stage,number>>};
type Budget={schema:'music-finish-review-budget-v1';song_id:string;scope_dir:string;limit:number;candidates:Record<string,Candidate>;reservations:Record<string,Reservation>};
/** A round is a parallel review group, not an individual model. Initial blind+Brief belong to one group;
 * technical repeats and directed rechecks consume the SAME listening round allowance. No reservation is refunded. */
export class FinishReviewBudget{
  private constructor(readonly path:string,private doc:Budget,private version:string){}
  static open(root:string,song:string,version:string,requested?:number,scope?:string):FinishReviewBudget|null{
    if(requested!==undefined&&(!Number.isInteger(requested)||requested<1||requested>3))throw Error('review_round_limit须为1–3的整数（每个审查环节最多3次：首次+2次返工，用户规则2026-10-23）');
    const scopeDir=resolve(scope??root),path=join(scopeDir,'review-budget.json');
    if(scope!==undefined&&requested===undefined&&!existsSync(path))throw Error('新review_budget_dir必须同时显式冻结review_round_limit');
    if(existsSync(path)){
      const doc=JSON.parse(readFileSync(path,'utf8')) as Budget;
      if(doc.schema!=='music-finish-review-budget-v1'||doc.song_id!==song||doc.scope_dir!==scopeDir)throw Error('听审预算song/scope身份不匹配；不得换run重置预算');
      if(requested!==undefined&&requested!==doc.limit)throw Error(`review_round_limit已冻结为${doc.limit}，不可修改`);
      const budget=new FinishReviewBudget(path,doc,version);budget.claim(root);return budget;
    }
    if(requested===undefined)return null; // Historical/default runs retain their original behavior.
    if(existsSync(join(root,'finish.json')))throw Error('review_round_limit只能在新finish run首次冻结；不能给历史run补设预算');
    mkdirSync(scopeDir,{recursive:true});
    const budget=new FinishReviewBudget(path,{schema:'music-finish-review-budget-v1',song_id:song,scope_dir:scopeDir,limit:requested,candidates:{},reservations:{}},version);
    try{writeFileSync(path,JSON.stringify(budget.doc,null,2)+'\n',{flag:'wx'});}
    catch(e:any){if(e?.code==='EEXIST')return FinishReviewBudget.open(root,song,version,requested,scope);throw e;}
    budget.claim(root);return budget;
  }
  get limit(){return this.doc.limit;}
  private key(key:string){return `${this.version}/${key}`;}
  get(key:string){this.refresh();return this.doc.reservations[this.key(key)];}
  maxRound(stage:Stage,excludeRecheck=false){this.refresh();return Math.max(0,...Object.entries(this.doc.reservations).filter(([k,r])=>r.stage===stage&&(!excludeRecheck||!k.includes('/recheck_'))).map(([,r])=>r.round));}
  /** Allocate the candidate's first stage round from the SONG-wide cumulative reservations, once, before submitting. */
  round(stage:Stage,relative=1){return this.update(()=>{const candidate=this.doc.candidates[this.version]!;if(candidate.starts[stage]===undefined){candidate.starts[stage]=Math.max(0,...Object.values(this.doc.reservations).filter(r=>r.stage===stage).map(r=>r.round),...Object.values(this.doc.candidates).map(c=>c.starts[stage]??0))+1;this.save();}return candidate.starts[stage]!+relative-1;});}
  reserve(key:string,stage:Stage,round:number,handle:string):{fresh:boolean;reservation:Reservation}|null{
    return this.update(()=>{
      const namespaced=this.key(key),old=this.doc.reservations[namespaced];if(old){if(old.stage!==stage||old.round!==round||old.handle!==handle)throw Error('审查reservation身份不匹配');return {fresh:false,reservation:old};}
      if(round>this.limit)return null;
      if(Object.entries(this.doc.reservations).some(([k,r])=>r.stage===stage&&r.round<round&&(stage==='lyrics'||!k.startsWith(`${this.version}/`))&&(!r.outcome||['submitting','submission_unknown','unreconciled','request_pending'].includes(r.outcome.status??r.outcome.state))))throw Error('原观察仍未知或进行中；只对账原handle，不能换候选或提升attempt');
      const reservation:Reservation={stage,round,handle,at:new Date().toISOString()};this.doc.reservations[namespaced]=reservation;this.save();return {fresh:true,reservation};
    });
  }
  record(key:string,outcome:any){this.update(()=>{const reservation=this.doc.reservations[this.key(key)];if(!reservation)throw Error('审查缺少预留');reservation.outcome=outcome;this.save();});}
  summary(){this.refresh();return {...this.doc,used_rounds:{lyrics:this.maxRound('lyrics'),listening:this.maxRound('listening')}};}
  private refresh(){this.doc=JSON.parse(readFileSync(this.path,'utf8'));}
  private claim(root:string){this.update(()=>{const old=this.doc.candidates[this.version];if(old&&old.run_dir!==resolve(root))throw Error('同一version已绑定另一finish run_dir；不得换目录重置预算或重复请求');if(!old){if(existsSync(join(root,'finish.json')))throw Error('不能把历史finish run加入新预算scope');this.doc.candidates[this.version]={run_dir:resolve(root),starts:{}};this.save();}});}
  /** Cross-process reserve/record mutations fail closed on a busy or abandoned lock; no stale-lock deletion or counter reset. */
  private update<T>(fn:()=>T):T{const lock=this.path+'.lock';let fd:number;try{fd=openSync(lock,'wx');}catch{throw Error('审查预算正在更新或需对账；不得并发重提或删除锁重置预算');}
    try{this.refresh();return fn();}finally{closeSync(fd);unlinkSync(lock);}}
  private save(){const tmp=this.path+'.tmp';writeFileSync(tmp,JSON.stringify(this.doc,null,2)+'\n');renameSync(tmp,this.path);}
}
