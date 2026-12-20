/** The user's per-shot edits of the pushed storyboard (docs/product-spec.md 3.3), as the agent reads them: `acp mv storyboard-edits`, and the stop `mv plan` / `mv status` / `mv auto` make
 * while the current storyboard still has pending edits. The page's PUT is human-only; nothing here writes. The agent replans the named shots with the director skill and pushes the new
 * plan (`acp mv plan --plan-file ...`): the Runtime then reads the edits as applied and the user confirms the new storyboard. */
import { MV_EDITS_NOT_APPLIED_FIX, mvEditsNotAppliedMessage, mvUnappliedLipSyncEdits, mvUnappliedVisualEdits, type MvAspectTag, type MvStoryboardEdits, type MvStoryboardShot } from '@acp/contract/video';

import { MvRefusal, done, orNotFound, requireFlag, type Flags, type Json, type MvDeps, type MvNext, type MvResult } from './mv-core.ts';
import { aspectTagOf } from './mv-pipeline.ts';

export const EDITS_PENDING_STATE = 'storyboard_edits_pending';

/** One line per edited shot: `S2：开对口型；说明「…」`. */
export function describeEdits(edits: Pick<MvStoryboardEdits, 'shots' | 'note'>): string[] {
  const lines = edits.shots.map(edit => {
    const parts: string[] = [];
    if (edit.lip_sync !== undefined) parts.push(edit.lip_sync ? '开对口型' : '关对口型');
    if (edit.note !== undefined) parts.push(`说明「${edit.note}」`);
    if (edit.person_asset_id !== undefined) parts.push(edit.person_asset_id ? `人物改为 ${edit.person_asset_id}` : '无人物');
    if (edit.supporting_person_asset_ids !== undefined) parts.push(`配角：${edit.supporting_person_asset_ids.join('、') || '无'}（不演唱）`);
    if (edit.scene_asset_id) parts.push(`场景改为 ${edit.scene_asset_id}`);
    if (edit.regenerate_frame) parts.push('重新生成首帧');
    if (edit.regenerate_video) parts.push('重新生成视频');
    return `${edit.shot_id}：${parts.join('；')}`;
  });
  if (edits.note) lines.push(`整体说明：「${edits.note}」`);
  return lines;
}

/** The agent-facing digest of an edits record (the page's own view is the Runtime's MvStoryboardEdits). */
export function editsSummary(edits: MvStoryboardEdits): Json {
  return { edits_id: edits.edits_id, status: edits.status, storyboard_id: edits.storyboard_id, plan_digest: edits.plan_digest, shots: edits.shots, note: edits.note, lines: describeEdits(edits),
    shot_warnings: edits.shot_warnings, updated_at: edits.updated_at };
}

/** `acp mv storyboard-edits --song <id> --aspect 9:16|16:9`: read what the user changed on the page's storyboard (GET .../storyboard-edits, 404 = never edited). */
export async function runMvStoryboardEdits(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const song = requireFlag(flags, 'song'), tag = aspectTagOf(requireFlag(flags, 'aspect'));
  const edits = await orNotFound(deps.api.video.getMvStoryboardEdits(song, tag));
  const base = { schema: 'mv-storyboard-edits-result-v1', ok: true, exit_code: 0 as const, song_id: song, aspect: tag === '9x16' ? '9:16' : '16:9' };
  if (!edits) return { ...base, state: 'none', edits: null, next: done({ detail: '用户还没有在页面上改过这个画幅的分镜。' }) };
  const detail = edits.status === 'applied' ? '这些修改已经按新提交的分镜处理过，不用再做。' : edits.status === 'stale' ? '用户已把这些修改清空，不用再做。' : null;
  return { ...base, state: edits.status, edits: editsSummary(edits), next: detail ? done({ detail }) : editsNext(edits) };
}

/** What the agent does about pending edits. Waiting for agent work is exit 0 with `next.actor: agent` (like plan_needed and rework_needed). */
export function editsNext(edits: Pick<MvStoryboardEdits, 'shots' | 'note' | 'shot_warnings'>): MvNext {
  const warned = edits.shot_warnings.length ? `（按这些修改，分镜检查还会提示：${edits.shot_warnings.slice(0, 4).map(warning => warning.message).join('；')}——这些镜头开对口型必须落在有人声的时段并且画面里有人物，做不到就按用户的意图换个办法，并把原因告诉用户）` : '';
  return { actor: 'agent', action: 'replan_storyboard', detail: `你在页面上改了分镜，等 Agent 重排：${describeEdits(edits).join('；')}${warned}。用导演 Skill（mv-storyboard-director）只重排点名的镜头（镜头划分和其余镜头尽量不动），出新的 v2 方案后运行 acp mv plan --plan-file <新方案.json>（或 acp mv auto --plan-file <新方案.json>）重新交给页面；用户在页面确认新分镜后才能继续，之前不会花钱。` };
}

/**
 * `mv plan` before it freezes a NEW plan: the page edits that are still pending on the pushed storyboard must be honoured by the new plan's shots (the same rule the Runtime refuses a push by,
 * MV_STORYBOARD_EDITS_NOT_APPLIED). Refused here (exit 2, the shots listed) so nothing is written to the run and nothing is pushed. Without edits, or with only note edits, nothing is asked.
 */
export async function assertEditsApplied(deps: MvDeps, songId: string, tag: MvAspectTag, shots: ReadonlyArray<Pick<MvStoryboardShot, "id" | "lip_sync" | "assets" | "video_revision">>): Promise<void> {
  const edits = await orNotFound(deps.api.video.getMvStoryboardEdits(songId, tag));
  if (!edits || edits.status !== 'pending') return;
  const missed = mvUnappliedLipSyncEdits(edits.shots, shots);
  if (missed.length) throw new MvRefusal('MV_STORYBOARD_EDITS_NOT_APPLIED', mvEditsNotAppliedMessage(missed), MV_EDITS_NOT_APPLIED_FIX, { shots: missed, edits: editsSummary(edits) }, 'refused', editsNext(edits));
  const previous = edits.shots.some(edit => edit.regenerate_video) ? await deps.api.video.mvStoryboard(songId, tag) : null;
  const visual = mvUnappliedVisualEdits(edits.shots, shots, previous?.shots);
  if (visual.length) throw new MvRefusal('MV_STORYBOARD_EDITS_NOT_APPLIED', visual.join('；'), MV_EDITS_NOT_APPLIED_FIX);
}
