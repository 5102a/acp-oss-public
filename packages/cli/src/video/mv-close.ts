/** `acp mv close`: the user said one aspect's MV will not be finished (it was made another way, or it is not wanted), so the agent ends its run.
 *   close --song <song_id> --aspect 9:16|16:9 --reason superseded|abandoned --note <一句话> --user-words <用户原话> [--superseded-by <取代它的成片>]
 *                                                                  POST /songs/:song_id/mv/:aspect/closures (docs/product-spec.md 3.11)
 * Ending writes one append-only record (the reason and the user's words) and deletes nothing. The pipeline, the page and the work board then read every open stage as
 * ended, with no resume command. Any later work on the aspect reopens it, and `acp mv auto` resumes an ended run only with --reopen. No paid call, no model. */
import { CloseMvRunInput, MV_RUN_CLOSURE_LABELS } from '@acp/contract/video';
import { MvRefusal, done, flagString, requireFlag, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { aspectTagOf, summary } from './mv-pipeline.ts';

export async function runMvClose(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const song = requireFlag(flags, 'song'), tag = aspectTagOf(requireFlag(flags, 'aspect')), supersededBy = flagString(flags, 'superseded-by');
  const parsed = CloseMvRunInput.safeParse({ reason: requireFlag(flags, 'reason'), note: requireFlag(flags, 'note'), user_words: requireFlag(flags, 'user-words'), ...(supersededBy ? { superseded_by: supersededBy } : {}) });
  if (!parsed.success) throw new MvRefusal('MV_CLOSE_INVALID', `结束 MV 运行的参数不合规：${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('；')}`,
    '--reason 只能是 superseded（已被取代）或 abandoned（已放弃）；--note 一句话说明（最多 400 字）；--user-words 原样写用户让你结束它的话；--superseded-by 只配 superseded。');
  const before = (await deps.api.video.mvPipeline(song)).aspects.find(item => item.tag === tag);
  const view = await deps.api.video.closeMvRun(song, tag, parsed.data);
  if (!view.closure) throw new MvRefusal('MV_CLOSE_NOT_RECORDED', 'Runtime 没有返回结束记录', '用 acp mv pipeline --song <id> --aspect <画幅> 核对；Runtime 需要迁移 0074。');
  return { schema: 'mv-close-result-v1', ok: true, state: before?.closure ? 'already_closed' : 'closed', exit_code: 0, song_id: song, aspect: summary(view as unknown as Record<string, any>),
    next: done({ actor: 'agent', action: 'report_to_user', detail: `${view.aspect} 的 MV 运行已结束（${MV_RUN_CLOSURE_LABELS[view.closure.reason]}），没有删除任何记录；用户以后要重新做，再带 --reopen 运行 acp mv auto。` }) };
}
