import { machineConfig } from '../machine-config.ts';
import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import { HUMAN_ONLY_FIX } from '../command-spec.ts';
import type { Emit } from '../result-protocol.ts';

/** The fail-fast reads of the music-eval views: one request each, no waiting for a restarting Runtime. */
const VIEW_TIMEOUT_MS = 30_000;

export async function runMusicCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string, string | boolean>, baseUrl: string,
  readBody: (flags: Record<string, string | boolean>) => Record<string, unknown>, print: Emit) {
    if(command==='music-workspace'){
      // The song-production flow: auto = the state machine over the production view (renders, local pronunciation check, post-production); production = that view, read-only.
      if(sub==='auto'){
        const {runMusicAuto,realAutoDeps}=await import('./song-auto.ts'),result=await runMusicAuto(api,positional[0]??'',flags,await realAutoDeps(baseUrl,flags));
        print(result);return;
      }
      if(sub==='production'){const {readProduction}=await import('./song-auto.ts');print(await readProduction(api,positional[0]??''));return;}
      if(sub==='stems-prepare'){const {PrepareMusicStemsInput}=await import('@acp/contract/music');print(await api.music.prepareStems(PrepareMusicStemsInput.parse(readBody(flags))));return;}
      if(sub==='lyrics-resolve'){
        const {ResolveMusicLyricsRequest}=await import('@acp/contract/music'),input=ResolveMusicLyricsRequest.parse(readBody(flags)),credential=process.env.ACP_SOP_HUMAN_TOKEN??'';
        if(!credential.trim())throw new PlatformError('VALIDATION_FAILED','缺少可信人工鉴权','使用目标Runtime的HumanIdentityProvider；source字符串不能代替身份。',403);
        const result=await api.music.resolveLyrics(input,credential);print(result,{exitCode:result.state==='recorded_copy_pending'?25:result.state==='recorded'&&result.result.state==='verified'?0:2});return;
      }
      if(sub==='mv-propose'){
        const {SongMVProposalInput}=await import('@acp/contract/video'),result=await api.video.proposeMV(positional[0]!,SongMVProposalInput.parse(readBody(flags)));
        print(result,{exitCode:result.status==='awaiting_human_confirmation'?21:result.status==='user_rejected'?2:0});return;
      }
      if(sub==='cloud-history'){const {MusicCloudRenderHistoryQuery}=await import('@acp/contract/music');print(await api.music.cloudRenderHistory(MusicCloudRenderHistoryQuery.parse(readBody(flags)).site));return;}
      if(sub==='human-record'){
        const {RecordMusicHumanReviewInput}=await import('@acp/contract/music'),input=RecordMusicHumanReviewInput.parse(readBody(flags)),credential=process.env.ACP_SOP_HUMAN_TOKEN??'';
        if(!credential.trim())throw new PlatformError('VALIDATION_FAILED','缺少可信人工鉴权','使用目标Runtime既有HumanIdentityProvider身份；凭据不进入请求JSON。',403);
        print(await api.music.recordHumanReview(input,credential));return;
      }
      if(sub==='mv-attach'){
        const {SongMVAttachmentInput}=await import('@acp/contract/video'),result=await api.video.attachMV(positional[0]!,SongMVAttachmentInput.parse(readBody(flags)));
        print(result,{exitCode:result.status==='awaiting_human_confirmation'?21:result.status==='user_rejected'?2:0});return;
      }
      if(sub==='bindings'){print(await api.music.bindings());return;}
      if(sub==='list'){print(await api.music.candidates(positional[0]!));return;}
      if(sub==='compare'){const {SongVersionComparisonQuery}=await import('@acp/contract/music');print(await api.music.compareVersions(positional[0]!,SongVersionComparisonQuery.parse(readBody(flags))));return;}
      if(sub==='listen'){const {MusicListeningReviewRequest}=await import('@acp/contract/music');print(await api.music.listen(MusicListeningReviewRequest.parse(readBody(flags))));return;}
      if(sub==='lyrics-align'){
        const {MusicLyricsAlignmentRequest}=await import('@acp/contract/music'),result=await api.music.alignLyrics(MusicLyricsAlignmentRequest.parse(readBody(flags)));
        print(result,result.result.state!=='verified'?{exitCode:2}:{});return;
      }
      if(sub==='creative-omp'){
        const {MusicCreativeOmpRequest}=await import('@acp/contract/music'),result=await api.music.creativeOmp(MusicCreativeOmpRequest.parse(readBody(flags)));
        print(result,{exitCode:result.state==='in_progress'?24:result.state==='unknown'?25:
          result.run?.exit_code===0&&result.run.validation?.ok!==false&&(!result.run.outcome||result.run.outcome==='ok')?0:2});return;
      }
      if(sub==='prepare'){const {PrepareMusicCandidateInput}=await import('@acp/contract/music');print(await api.music.prepare(positional[0]!,PrepareMusicCandidateInput.parse(readBody(flags))));return;}
      if(sub==='qualify'){const {PrepareSimpleMusicCandidateInput}=await import('@acp/contract/music');print(await api.music.prepareQualification(positional[0]!,PrepareSimpleMusicCandidateInput.parse(readBody(flags))));return;}
      if(sub==='complete'){const {CompleteSimpleMusicCandidateInput}=await import('@acp/contract/music');print(await api.music.completeSimple(positional[0]!,positional[1]!,CompleteSimpleMusicCandidateInput.parse(readBody(flags))));return;}
      if(sub==='source-proof'){const {AdmitNativeComfySource}=await import('@acp/contract/music');print(await api.music.admitNativeComfySource(positional[0]!,AdmitNativeComfySource.parse(readBody(flags))));return;}
      if(sub==='working-get'){print(await api.music.getWorkingVersion(positional[0]!));return;}
      if(sub==='creative-freeze'){print(await api.music.creativeFreeze(positional[0]!));return;}
      if(sub==='pronunciation'){print(await api.music.pronunciationCheck(positional[0]!,positional[1]!));return;}
      if(sub==='working-set'){const {SetSongWorkingVersionInput}=await import('@acp/contract/music');print(await api.music.setWorkingVersion(positional[0]!,SetSongWorkingVersionInput.parse(readBody(flags))));return;}
    }
    switch(command){
      case "songs": {
        if(sub==='regenerate'){const {RequestSongRegenerationInput}=await import('@acp/contract/music');print(await api.music.requestSongRegeneration(positional[0]!,RequestSongRegenerationInput.parse(readBody(flags))));return;}
        // Version packages, imports, fresh observations and the YuE2 license: one module, flags and positionals checked by the command spec.
        if(!['get','versions','version-get','version-create','select','list','events'].includes(sub??'')){
          const {runSongPackage}=await import('./song-package.ts'),outcome=await runSongPackage(sub!,positional,flags,{baseUrl,readBody});
          print(outcome.result);process.exitCode=outcome.exit_code;return;
        }
        const {createSongApi}=await import('@acp/sdk/music');
        const songs=createSongApi(typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl);
        const target=positional[0],child=positional[1];
        if(!target||positional.length!==(sub==='version-get'?2:1))throw new PlatformError('VALIDATION_FAILED','歌曲参数不完整','传song_id（list传project_id）；version-get另传version_id。',422);
        if(sub==='get')print(await songs.get(target));
        else if(sub==='list')print(await songs.list(target));
        else if(sub==='events')print(await songs.events(target));
        else if(sub==='versions')print(await songs.versions(target));
        else if(sub==='version-get')print(await songs.version(target,child!));
        else if(sub==='version-create')print(await songs.createVersion(target,readBody(flags) as never));
        else throw new PlatformError('AGENT_POLICY_VIOLATION','acp songs select 是 human_only 命令，CLI 一律拒绝执行',HUMAN_ONLY_FIX['songs select']!,403);
        return;
      }
      case "music-create": {
        // The creative stage of one song: flags only (no request body, no positional words, no Runtime request). The exit code comes from the result.
        const { runMusicCreate, musicCreateExitCode } = await import('./create.ts');
        if (positional.length) throw new PlatformError('VALIDATION_FAILED', 'music-create 不接受位置参数', '全部用 --参数；acp help music-create', 422);
        const result = await runMusicCreate(sub, flags, { api });
        print(result, { exitCode: musicCreateExitCode(result) });
        return;
      }
      case "music-library": {
        const {runMusicLibraryCLI}=await import('./library.ts');
        if(positional.length)throw new PlatformError('VALIDATION_FAILED','music-library不接受位置参数','使用--input-file提供歌曲标注或统计请求。',422);
        print(await runMusicLibraryCLI(sub,['tag','audience','genre-add'].includes(sub??'')?readBody(flags):{},flags));return;
      }
      case "music-eval": {
        if (positional.length) throw new PlatformError('VALIDATION_FAILED', 'music-eval不接受位置参数', '使用 --input-file 和 --run-dir。', 422);
        // P6, before music-eval.ts (and the whole Runtime module graph behind it) is loaded: these two paths need nothing but the contract, the P4 view client and Python.
        if (sub === 'cover-provenance') {
          const { runMusicCoverProvenance } = await import('./cover-provenance.ts'), { failFastRuntimeApi } = await import('../runtime-client.ts');
          const outcome = await runMusicCoverProvenance(flags, failFastRuntimeApi(baseUrl, VIEW_TIMEOUT_MS));
          print(outcome.report, { exitCode: outcome.exit_code });
          return;
        }
        // release-run / release-guard: the agent's platform handoff, gated by the user's 「授权发行」 on record and a fresh preflight (release-run.ts); the user presses the final button.
        if (sub === 'release-run' || sub === 'release-guard') {
          const { runReleaseHandoff } = await import('./release-run.ts'), { failFastRuntimeApi } = await import('../runtime-client.ts');
          const outcome = await runReleaseHandoff(sub, flags, { api: failFastRuntimeApi(baseUrl, VIEW_TIMEOUT_MS) });
          print(outcome.json, { exitCode: outcome.exit_code });
          return;
        }
        // release-<sub>: the other publish_cli wrappers.
        if (typeof sub === 'string' && sub.startsWith('release-')) {
          const wrap = await import('./release-wrap.ts');
          if (wrap.RELEASE_WRAP_SUBS.includes(sub)) {
            const outcome = await wrap.runReleaseWrap(sub, flags, () => readBody(flags));
            print(outcome.json, { exitCode: outcome.exit_code });
            return;
          }
        }
        const { runMusicEvaluationCLI } = await import('../music-eval.ts');
        // P4 read-only views: flags only, every result carries its own exit code (0 / 2 / 21 / 24 / 25).
        const { MUSIC_VIEW_SUBS } = await import('./views.ts');
        if ((MUSIC_VIEW_SUBS as readonly string[]).includes(sub ?? '')) {
          const { runMusicView } = await import('./views.ts'), { failFastRuntimeApi } = await import('../runtime-client.ts');
          print(await runMusicView(sub!, flags, failFastRuntimeApi(baseUrl, VIEW_TIMEOUT_MS)));
          return;
        }
        // Cover candidates of one listening session (no model call): exit 0 only once registered and shown on the song pipeline page.
        if (sub === 'cover-candidates') {
          const { runMusicCoverCandidates } = await import('./cover-candidates.ts');
          const covers = await runMusicCoverCandidates(flags, { baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : machineConfig().runtimeUrl });
          print(covers, covers.state !== 'registered' || covers.page_push?.state !== 'pushed' ? { exitCode: 2 } : {});
          return;
        }
        const result: any = await runMusicEvaluationCLI(sub, sub==='doctor'&&flags['input-file']!==undefined||['finish','target-audit','stem-audit','r2t2-cpu','separate-stems','dimensions','dimensions-audit','creative-preflight','revision-preflight','song-map','prescreen','production-archive','mix-master','prepare','listen','reconcile','audit','benchmark','rubric-init','human-plan','human-record','development','quality-profile','release-preflight','release-import','release-finalize','finalize','distribution-check'].includes(sub??'') ? readBody(flags) : {}, flags);
        print(result, { exitCode: musicEvalExitCode(sub, result) });
        return;
      }
    }
}

/** The exit code of a music-eval result that does not carry `exit_code` itself: a check that did not pass exits 2 (the report is printed in full either way). Undefined: the result's own `exit_code`, or 0. */
function musicEvalExitCode(sub: string | undefined, result: any): number | undefined {
  switch (sub) {
    // doctor and the first title-check (no --platforms) fail when a check fails; title-check --platforms carries its own exit_code (0 clear, 2 collision / avoid, 21 caution or unknown).
    case 'doctor': return !result.ok ? 2 : undefined;
    case 'title-check': return result?.schema === 'music-title-check-result-v1' && !result.ok ? 2 : undefined;
    case 'target-audit': return result.passed !== true ? 2 : undefined;
    case 'qc': return result.tracks.some((t: any) => t.status === 'failed') ? 2 : undefined;
    case 'quality-profile': return result.state === 'needs_review' ? 2 : undefined;
    case 'release-preflight': return result.release_ready !== true ? 2 : undefined;
    // release-finalize only verifies imports now; exit 0 means every track is verified and its review accepted.
    case 'release-finalize': return result.results.some((r: any) => r.state !== 'imported_not_finalized' || r.quality_accepted !== true) ? 2 : undefined;
    case 'finalize': return !['finalized', 'already_finalized'].includes(result.state) ? 2 : undefined;
    // Plan W5 hand-offs: a refusal or failed preflight exits 2; release-prepare exits 0 once prepared even if release_ready is still false (findings are the to-do list).
    case 'release-prepare': return !['prepared', 'dry_run'].includes(result.state) ? 2 : undefined;
    // lyrics-align exits 0 only when every sung line is verified by both models; needs_review (disputed lines for the user) and refusals exit 2.
    case 'lyrics-align': return result.state !== 'verified' ? 2 : undefined;
    case 'revision-init': return result.state !== 'initialized' ? 2 : undefined;
    case 'revision-seal': return result.state !== 'sealed' ? 2 : undefined;
    case 'distribution-check': return result.can_create_new_submission !== true ? 2 : undefined;
    default: return undefined;
  }
}
