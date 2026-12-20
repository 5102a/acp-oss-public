import type {ExecutionActivity, WorkbenchTaskDetail} from '@acp/contract/tasks';
export const progressLabels = {preparing:'准备执行',uploading:'上传参考素材',queued:'等待执行空位',loading:'加载模型',generating:'生成中',decoding:'解码生成结果',encoding:'编码与合成',downloading:'接收生成结果',validating:'检查产物',saving:'保存产物',completed:'执行完成',failed:'执行失败',canceled:'已取消',reconciling:'核对原任务'};
const units={steps:'步',frames:'帧',bytes:'字节',items:'项'};
export function activityText(item:ExecutionActivity):string {
  return progressLabels[item.stage]+(item.completed!==undefined&&item.total!==undefined?` · ${item.completed} / ${item.total} ${units[item.unit??'items']}`:'');
}
export function currentActivity(detail:WorkbenchTaskDetail){return detail.steps.map(step=>step.activity?.current).filter((item):item is ExecutionActivity=>Boolean(item)).sort((a,b)=>b.at.localeCompare(a.at))[0];}
export function recentActivities(detail:WorkbenchTaskDetail){
  const seen=new Set<string>();
  return detail.steps.flatMap(step=>step.activity?.history??[]).sort((a,b)=>b.at.localeCompare(a.at)).filter(item=>{
    const key=JSON.stringify(item);if(seen.has(key))return false;seen.add(key);return true;
  });
}
export function activityPercent(item:ExecutionActivity|undefined){return item?.total&&item.completed!==undefined?item.completed/item.total*100:null;}
let progressDateFormatter: Intl.DateTimeFormat | undefined;
export function progressTime(value:string){return (progressDateFormatter ??= new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})).format(new Date(value));}
