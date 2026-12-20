/** `acp mv propose`: registers exact sources and outputs; Runtime derives QC and verifies any explicitly referenced judge result before writing the proposal.
 * The user confirms or rejects ON THE PAGE; this command stops with
 * exit 21 and never calls the confirmation route (the Web page button is the only writer; the CLI only reads the decisions, see `mv confirmation`).
 * The proposal digest binds the film's SHA-256 and the summary the user saw, so a re-proposal after the page was opened cannot be confirmed by a stale click. */
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { MVProposal, MVAssemblyRequest, SongMVProposalInput, SongMVProposalResponse, type MVQCReport, type MVReviewReceipt } from '@acp/contract/video';
import { PlatformError, UpsertMusicPipelineRunInput } from '@acp/contract';
import { MvRefusal, canonicalSha, done, flagInt, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, ensureMaterial, readFrozenPlan, readProject, readSourceLock, readState, runPaths, setPhase, timeline, writeState } from './mv-ledger.ts';
import { flowActive, runStage } from './mv-flow.ts';
import { decideFinalAssembly, listAssemblies, readAssemblyQc, readAssemblyRecord, readAssemblyReview, relPath } from './mv-settle.ts';

const SCHEMA = 'mv-propose-result-v1';
export const proposalFiles = (root: string) => ({ dir: join(root, 'proposal'), proposal: join(root, 'proposal', 'proposal.json'), summary: join(root, 'proposal', 'summary.json'), body: join(root, 'proposal', 'page-body.json') });

export function qcNotes(qc: MVQCReport): string[] {
  const notes = [`${qc.probe.width}x${qc.probe.height}、${qc.probe.fps} fps、${qc.probe.duration_seconds.toFixed(1)} 秒（${qc.probe.frames} 帧）`,
    `响度 ${qc.loudness.integrated_lufs ?? '?'} LUFS、真峰 ${qc.loudness.true_peak_dbtp ?? '?'} dBTP`, '完整解码、单音轨、音频与母带逐样本相同、切点核验和烧录字幕核对均通过'];
  if (qc.syncnet_segments.length) notes.push(`口型时序（SyncNet，仅作时序探针）：${qc.syncnet_segments.map(s => `${s.shot_id} ${s.verdict}`).join('、')}`);
  notes.push(...qc.findings.map(f => f.replace(/^提示：/, '')));
  return notes.map(n => n.slice(0, 400)).slice(0, 50);
}
function reviewNotes(review: MVReviewReceipt | null, nonPass: string[], bestOf: boolean): string[] {
  if (!review) return ['未引用模型审核报告：未审核，不代表通过；确定性媒体核验后仍须人工最终接受'];
  const notes: string[] = [];
  if (review.status === 'completed') {
    notes.push(`Gemini + Qwen 原生音视频双审，共识分 ${review.consensus_score ?? '?'}`);
    if (nonPass.length) notes.push(`未通过的检查：${nonPass.join('、')}`);
  } else notes.push(`整片审查技术失败 ${review.technical_failures} 次，没有有效报告（按 cannot_judge 排名）`);
  if (bestOf) notes.push('没有一版整片通过审查：这是已有版本里的最佳');
  return notes;
}

export async function runMvPropose(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true, wanted = flagInt(flags, 'assembly');
  const state = readState(paths), lock = readSourceLock(paths), plan = readFrozenPlan(paths);
  if (state.aspect_ratio === null) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅', '先问用户画幅。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（16:9 或 9:16）。' });
  // A full-MV run proposes the FINISHED film only: every shot went through the sample, the user approved it and the final shots are in.
  if (flowActive(paths) && runStage(paths) !== 'final')
    throw new MvRefusal('MV_FINAL_STAGE_REQUIRED', '还不能提议成片：镜头还没有全部走完「样片 → 你确认样片 → 成片」', '先 acp mv sample 把样片交给用户确认；用户确认后 acp mv final 把认可的样片定为成片，再 acp mv assemble、qc，然后提议。', {}, 'refused', { actor: 'cli', action: 'mv_sample', detail: '运行 acp mv auto 按流程推进。' });
  const song = await deps.songs.get(state.song_id);
  if (!song?.finalization || song.finalization.kind !== 'human' || !song.finalized_version_id || song.finalization.version_id !== song.finalized_version_id)
    throw new MvRefusal('MV_SONG_NOT_FINALIZED', '这首歌还没有真人定稿：MV 只提议给已定稿的歌', '先让用户在歌曲流水线页面「确认定稿」。');
  if (song.finalized_version_id !== lock.version_id) throw new MvRefusal('MV_FINAL_VERSION_CHANGED', `当前定稿版本 ${song.finalized_version_id} 不是这次运行锁定的版本 ${lock.version_id}`, '定稿被改动：对当前定稿新开一次 MV 运行。');

  // ---- which film -------------------------------------------------------------------------------------------------------------------------------------
  let k: number, basis: 'passed' | 'best_of' | 'not_reviewed' | 'technical_only' | 'chosen', best: unknown = null;
  if (wanted !== undefined) {
    const record = readAssemblyRecord(paths, wanted);
    if (!record) throw new MvRefusal('MV_NO_ASSEMBLY', `没有第 ${wanted} 版成片`, '先 acp mv assemble。');
    k = wanted; basis = 'chosen';
  } else {
    const used = state.assemblies.count, decision = decideFinalAssembly(paths);
    if (!decision.settled || decision.selected === null) {
      const latest = listAssemblies(paths).at(-1);
      const missing = !latest ? { action: 'mv_assemble', detail: '还没有成片：acp mv subtitles，然后 acp mv assemble。' } : !readAssemblyQc(paths, latest.assembly) ? { action: 'mv_qc', detail: `acp mv qc --run-root <R> --assembly ${latest.assembly}` }
        : { action: 'mv_assemble', detail: '当前成片不满足交付要求，可以换一组镜头版本再组装。' };
      throw new MvRefusal('MV_FINAL_NOT_SETTLED', `还不能提议：${decision.reason}`, missing.detail, { used }, 'refused', { actor: 'cli', action: missing.action, detail: missing.detail });
    }
    k = decision.selected; basis = decision.basis!; best = decision.best;
  }
  const record = readAssemblyRecord(paths, k)!, qc = readAssemblyQc(paths, k), review = readAssemblyReview(paths, k);
  if (record.purpose !== 'release_candidate') throw new MvRefusal('MV_ASSEMBLY_NOT_RELEASE', `第 ${k} 版只是技术预演（--upscale none），不能提议`, '用 --upscale local 重新组装。');
  if (!qc || !qc.passed) throw new MvRefusal('MV_QC_REQUIRED', `第 ${k} 版没有通过 QC`, `先 acp mv qc --run-root <R> --assembly ${k}。`, {}, 'refused', { actor: 'cli', action: 'mv_qc', detail: `acp mv qc --assembly ${k}` });
  let bestOf = false;

  // ---- the proposal ---------------------------------------------------------------------------------------------------------------------------------
  const files = { mv: join(paths.root, record.outputs.mv.path), clean: record.outputs.clean ? join(paths.root, record.outputs.clean.path) : null, cover: join(paths.root, record.outputs.cover.path) };
  for (const [name, file, sha] of [['成片', files.mv, record.outputs.mv.sha256], ...(files.clean ? [['纯享版', files.clean, record.outputs.clean!.sha256]] : []), ['封面', files.cover, record.outputs.cover.sha256]] as Array<[string, string, string]>)
    if (!existsSync(file) || sha256Hex(readFileSync(file)) !== sha) throw new MvRefusal('MV_ASSEMBLY_CHANGED', `第 ${k} 版的${name}缺失或与记录的 SHA 不符`, '不要手工改成片；重新组装。', { assembly: k });
  let nonPass: string[] = [];
  if (review?.report_path && existsSync(join(paths.root, review.report_path))) { const checks = readJsonFile(join(paths.root, review.report_path)).dual_model?.final_checks ?? {}; nonPass = Object.entries(checks).filter(([, v]) => v !== 'pass').map(([name]) => name); }
  const window = state.scope === 'excerpt' ? { start_sec: plan.window.start_frame / 24, end_sec: plan.window.end_frame / 24 } : undefined;
  const qcSummary = { verdict: qc.passed ? 'pass' : 'fail', notes: qcNotes(qc) }, reviewSummary = { verdict: review ? review.status === 'completed' ? review.verdict! : 'review_unavailable' : 'not_reviewed', notes: reviewNotes(review, nonPass, bestOf) };
  let digest = canonicalSha({ song_id: state.song_id, version_id: lock.version_id, assembly: k, mv_sha256: record.outputs.mv.sha256, clean_sha256: record.outputs.clean?.sha256 ?? null, cover_sha256: record.outputs.cover.sha256, aspect: state.aspect_ratio, scope: state.scope, window: window ?? null, qc_summary: qcSummary, review_summary: reviewSummary, best_of: bestOf });
  const decisions = (await deps.api.video.listMVConfirmations(state.song_id)).filter(c => c.version_id === lock.version_id), latest = decisions.at(-1) ?? null, newest = latest?.mv_sha256 === record.outputs.mv.sha256 ? latest : null;
  const original = existsSync(proposalFiles(runRoot).proposal) ? MVProposal.parse(readJsonFile(proposalFiles(runRoot).proposal)) : null;
  let planned = { assembly: k, basis, mv_sha256: record.outputs.mv.sha256, cover_sha256: record.outputs.cover.sha256, proposal_digest: digest, best_of: bestOf, qc_summary: qcSummary, review_summary: reviewSummary, window: window ?? null, run_key: `mv:${state.song_id}`, song_project: song.project_id };
  if (newest?.decision === 'approve' && original?.proposal_digest === newest.proposal_digest && original.mv.sha256 === newest.mv_sha256) return { schema: SCHEMA, ok: true, state: 'confirmed', exit_code: 0, proposal: {...planned,proposal_digest:original.proposal_digest}, confirmation: { confirmation_id: newest.confirmation_id, decision: newest.decision, created_at: newest.created_at },
    next: done({ actor: 'cli', action: 'mv_attach', detail: '这份 MV 的字节已经被你确认过：acp mv attach --run-root <R> --slug <slug> 放进发行目录。' }) };
  if (newest?.decision === 'reject') throw new MvRefusal('MV_PROPOSAL_REJECTED', `用户已经不认可这份 MV（${newest.note ?? '无备注'}）；再提议同一个文件没有意义`, '按备注返修，组装出不同的新版本（acp mv assemble --pick …）后再提议。', { note: newest.note }, 'user_rejected', { actor: 'agent', action: 'rework_after_rejection', detail: `用户备注：${newest.note ?? ''}` });
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_propose: planned, would_upload: ['mv.mp4', ...(files.clean ? ['mv-clean.mp4'] : []), 'cover.jpg'].map(n => `${n} -> 歌曲项目 ${song.project_id}`), writes: 'none',
    authority:'local_preview_only', next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '此为本地预览；去掉 --dry-run 后登记完整来源，由Runtime实际核验并计算最终提议。' }) };

  const lockHandle = acquireRunLock(paths, deps);
  try {
    const upload = async (key: string, file: string, name: string, typeId: 'video' | 'image', mime: string) => (await ensureMaterial(deps, paths, song.project_id, `proposal_${song.project_id}_${key}_${sha256Hex(readFileSync(file)).slice(0, 8)}`, file, { type_id: typeId, mime_type: mime, name, source: 'mv-propose' })).material_id;
    const mvId = await upload('mv', files.mv, `${lock.slug ?? state.song_id}-mv-a${k}.mp4`, 'video', 'video/mp4');
    if (!files.clean || !record.outputs.clean) throw new MvRefusal('MV_CLEAN_REQUIRED','缺少原纯享版，无法核验字幕','保留旧提议；对完整输入重新装配。');
    const cleanId = await upload('clean', files.clean, `${lock.slug ?? state.song_id}-mv-clean-a${k}.mp4`, 'video', 'video/mp4');
    const coverId = await upload('cover', files.cover, `${lock.slug ?? state.song_id}-mv-cover-a${k}.jpg`, 'image', 'image/jpeg');
    const safeFile = (path:string,expected?:string) => {const file=resolve(runRoot,path);if(!file.startsWith(runRoot+sep)||!existsSync(file)||!realpathSync(file).startsWith(realpathSync(runRoot)+sep)||expected&&sha256Hex(readFileSync(file))!==expected)throw new MvRefusal('MV_ASSEMBLY_CHANGED','装配来源缺失、越界或SHA变化','恢复原输入；不要重签本地QC。');return file;};
    const request=MVAssemblyRequest.parse(readJsonFile(safeFile(record.request.path,record.request.sha256))),project=readProject(paths);
    const needed=[{...request.audio,type:'audio' as const,mime:'audio/wav'},...request.segments.map(s=>({...s.source,type:'video' as const,mime:'video/mp4'})),...request.audio_events.map(e=>({...e.source,type:'audio' as const,mime:'audio/wav'})),
      ...(request.subtitles?[{...request.subtitles.ass,type:'structured-data' as const,mime:'text/plain'},...request.subtitles.fonts.map(font=>({path:`${request.subtitles!.fonts_dir}/${font.file}`,sha256:font.sha256,type:'structured-data' as const,mime:'application/octet-stream'}))]:[])];
    const refs=[];
    for(const ref of needed){const file=safeFile(ref.path,ref.sha256);const material=ref.path===request.audio.path?{material_id:plan.source.master.material_id,sha256:ref.sha256}:await ensureMaterial(deps,paths,project.project_id,`proposal_input_${ref.sha256}`,file,{type_id:ref.type,mime_type:ref.mime,name:ref.path.split('/').at(-1)!,source:'mv-proposal-evidence'});refs.push({path:ref.path,material_id:material.material_id,sha256:material.sha256});}
    const sourceSrt=await ensureMaterial(deps,paths,project.project_id,`proposal_srt_${lock.srt.sha256}`,safeFile('source/lyrics.srt',lock.srt.sha256),{type_id:'structured-data',mime_type:'text/plain',name:'lyrics.srt',source:'mv-proposal-evidence'});
    const subtitleRecord=readJsonFile(join(runRoot,'assembly',`a${k}`,'subtitles','subs.json'));
    const subtitleSrt=subtitleRecord.timing_srt?await ensureMaterial(deps,paths,project.project_id,`proposal_timing_srt_${subtitleRecord.timing_srt.sha256}`,safeFile(`assembly/a${k}/subtitles/timing-source.srt`,subtitleRecord.timing_srt.sha256),{type_id:'structured-data',mime_type:'text/plain',name:'lyrics-retimed.srt',source:'mv-proposal-evidence'}):undefined;
    const history=review?await deps.api.listProjectNodeRuns(project.project_id):{runs:[]};
    const ids=(history.runs??[]).filter((run:any)=>run.node_id===`rv_asm_a${k}_judge`).sort((a:any,b:any)=>String(a.created_at).localeCompare(String(b.created_at))).map((run:any)=>run.node_run_id);
    if(review&&!ids.length)throw new MvRefusal('MV_REVIEW_EVIDENCE_MISSING','本地审核记录没有对应原Runtime运行，不能作审核证据','保留原记录，核对实际审核运行。');
    const input=SongMVProposalInput.parse({version_id:lock.version_id,mv_project_id:project.project_id,assembly:k,selection:basis==='chosen'?'chosen':'auto',source_run:runRoot,plan,request,files:refs,
      outputs:{mv:{material_id:mvId,sha256:record.outputs.mv.sha256},clean:{material_id:cleanId,sha256:record.outputs.clean.sha256},cover:{material_id:coverId,sha256:record.outputs.cover.sha256}},source_srt:{material_id:sourceSrt.material_id,sha256:sourceSrt.sha256},...(subtitleSrt?{subtitle_srt:{material_id:subtitleSrt.material_id,sha256:subtitleSrt.sha256}}:{}),subtitle_map:subtitleRecord.map,review_node_run_ids:ids,dry_run:false});
    let result:SongMVProposalResponse;
    try{
      result=await deps.api.video.proposeMV(state.song_id,input);
      if(result.request_sha256!==canonicalSha({song_id:state.song_id,...input,dry_run:false})||result.summary.mv_material_id!==mvId||result.summary.mv_sha256!==input.outputs.mv.sha256||result.summary.cover_material_id!==coverId||result.summary.cover_sha256!==input.outputs.cover.sha256||result.summary.run_root!==runRoot||!['awaiting_human_confirmation','confirmed','user_rejected'].includes(result.status)||result.status!=='user_rejected'&&!result.evidence)throw Error('Runtime proposal response identity is not verified');
    }
    catch(error){
      if(error instanceof PlatformError&&error.httpStatus>=400&&error.httpStatus<500)throw error;
      return {schema:SCHEMA,ok:false,state:'reconcile_required',exit_code:25,code:'MV_PROPOSAL_UNKNOWN',message:'Runtime提议结果未知；未写本地提议成功记录',fix:'保留本次素材与装配，仅重放相同提议；不要换版或把未知当拒绝。',next:{actor:'agent',action:'replay_same_proposal',detail:'使用原run-root和assembly重放，Runtime按同一输入核对原证据。'}};
    }
    if(result.status==='user_rejected')throw new MvRefusal('MV_PROPOSAL_REJECTED',`用户不认可这版MV：${result.confirmation?.note??''}`,'保留原决定，返修不同字节。',{},'user_rejected');
    const summary=result.summary;digest=summary.proposal_digest;bestOf=summary.best_of;planned={...planned,proposal_digest:digest,best_of:bestOf,qc_summary:summary.qc_summary,review_summary:summary.review_summary};
    const body = UpsertMusicPipelineRunInput.parse({ kind: 'mv_candidate', project_id: song.project_id, song_id: state.song_id, version_id: lock.version_id, state: 'awaiting_user', summary });
    const runKey = `mv:${state.song_id}`;
    const dir = proposalFiles(runRoot);
    mkdirSync(dir.dir, { recursive: true });
    writeJsonAtomic(dir.summary, summary); writeJsonAtomic(dir.body, body);
    writeJsonAtomic(join(dir.dir,'runtime-qc.json'),result.qc_report);writeJsonAtomic(join(dir.dir,'runtime-evidence.json'),result.evidence);
    const proposal = MVProposal.parse({ schema: 'mv-proposal-v1', song_id: state.song_id, version_id: lock.version_id, run_key: runKey, aspect_ratio: state.aspect_ratio, scope: state.scope, mv: { path: record.outputs.mv.path, sha256: record.outputs.mv.sha256 }, cover: { path: record.outputs.cover.path, sha256: record.outputs.cover.sha256 },
      window_samples: { start_sample: plan.window.start_frame * 2000, end_sample: Math.min(plan.window.end_frame * 2000, lock.master.samples) }, assembly: k, qc_report_sha256: sha256Hex(readFileSync(join(dir.dir,'runtime-qc.json'))), final_review_sha256: result.review_report_sha256, best_of: bestOf, proposal_digest: digest, proposed_at: result.qc_report.checked_at });
    writeJsonAtomic(dir.proposal, proposal);
    const bestFile = join(paths.root, 'assembly', 'best-of.json');
    if (best && (!existsSync(bestFile) || canonicalSha(readJsonFile(bestFile)) !== canonicalSha(best))) writeJsonAtomic(bestFile, best);
    writeState(paths, deps, readState(paths), { assemblies: { count: readState(paths).assemblies.count, selected: k } });
    setPhase(paths, deps, readState(paths), 'awaiting_human_confirmation', { blocked_reason: null }, 'proposed');
    timeline(paths, deps, 'awaiting_human_confirmation', 'proposed', { assembly: k, mv_sha256: proposal.mv.sha256, proposal_digest: digest, best_of: bestOf });
    return { schema: SCHEMA, ok: true, state: 'awaiting_human_confirmation', exit_code: 21, proposal: { ...planned, mv_material_id: mvId, cover_material_id: coverId, path: relPath(paths, dir.proposal) },
      next: { actor: 'user', action: 'confirm_mv_on_page', detail: '请在歌曲流水线页面观看这版 MV，再点「确认 MV」或「不认可」（不认可要附备注）。Agent 不会也不能替你确认；确认后再运行一次 acp mv auto（或 acp mv attach）。' } };
  } finally { lockHandle.release(); }
}
