import { ExecutionActivity, ExecutionProgress, ExecutionStage } from '@acp/contract/tasks';
import type { Store } from '../db.ts';
const terminal = new Set(['completed','failed','canceled']);
export function readExecutionProgress(store: Store, key: string): ExecutionProgress | null {
  if (!store.hasTable('execution_progress')) return null;
  const row=store.db.prepare('SELECT snapshot_json FROM execution_progress WHERE execution_key=?').get(key);
  return row ? ExecutionProgress.parse(JSON.parse(String(row.snapshot_json))) : null;
}
/** Only normalized, bounded milestones enter this read model; never prompts, socket URLs or backend logs. */
export function recordExecutionProgress(store: Store, key: string, input: Omit<ExecutionActivity,'at'> | null, now = new Date().toISOString()): void {
  if (!store.hasTable('execution_progress')) return;
  const previous=readExecutionProgress(store,key);
  if (previous && terminal.has(previous.current.stage) && input?.stage!=='preparing' && input?.stage!=='reconciling' && input?.stage!=='completed') return;
  const activity=input ? ExecutionActivity.parse({...input,at:now}) : previous?.current;
  if (!activity) return;
  const old=previous?.current;
  const same=old && old.stage===activity.stage && old.step_key===activity.step_key && old.completed===activity.completed && old.total===activity.total && old.unit===activity.unit;
  if (old && same && Date.parse(now)-Date.parse(previous!.observed_at)<2000) return;
  if (old && old.stage===activity.stage && old.step_key===activity.step_key && old.completed!==undefined && activity.completed!==undefined && activity.completed<old.completed) return;
  if(old && old.stage===activity.stage && old.step_key===activity.step_key && activity.completed!==undefined && activity.completed!==activity.total && Date.parse(now)-Date.parse(old.at)<500)return;
  const changed=!same && input!==null;
  const value:ExecutionProgress={current:changed?activity:old!,observed_at:now,history:changed?[...(previous?.history??[]),activity].slice(-100):previous!.history};
  store.db.prepare('INSERT INTO execution_progress VALUES (?,?) ON CONFLICT(execution_key) DO UPDATE SET snapshot_json=excluded.snapshot_json').run(key,JSON.stringify(value));
}
export function adapterExecutionStage(stage: unknown): ExecutionStage | null {
  if (typeof stage!=='string') return null;
  const known=ExecutionStage.safeParse(stage);if(known.success)return known.data;
  if (/upload/.test(stage)) return 'uploading';
  if (/download/.test(stage)) return 'downloading';
  if (/queued|waiting_for/.test(stage)) return 'queued';
  if (/validat|inspect/.test(stage)) return 'validating';
  if (/prepar|submitt/.test(stage)) return 'preparing';
  if (/load/.test(stage)) return 'loading';
  if (/render|generat|running/.test(stage)) return 'generating';
  if (/finaliz/.test(stage)) return 'saving';
  return null;
}
