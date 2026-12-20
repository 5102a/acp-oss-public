import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { DERIVED_MASTER_PROOF_CONFIG, derivedMasterProofConfigSha256 } from './music-derived-master-proof.ts';
import { musicPostproductionConfig } from '../execution/music-postproduction-tools.ts';
import { canonicalSongJson } from './song-service.ts';
import { songAudioSnapshotMatches } from './song-audio-snapshot.ts';
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const parse=(text:unknown):any=>{try{return JSON.parse(String(text));}catch{return null;}};

/** On-chain derivation of a derived master (track audio = the version's `master` asset), read-only. The basis is the Runtime's OWN derived-master
 * proof: a native-audio review receipt of this version whose source is `derived_master_listening_copy` (the Runtime writes it only after
 * resolveDerivedMasterProof passed: frozen post-production profile, unique lineage, re-measured master, full listening copy). Every id in that
 * proof is re-checked here against the persisted rows (versions, lineage, node runs, graph revisions, jobs). Never a caller-supplied flag.
 * null = the track is not a version master (not applicable). */
function derivationChain(db:DatabaseSync,payload:any,v:any,track:any,project:string){
  const master=(payload.assets??[]).find((a:any)=>a.role==='master'&&a.sha256===track.sha256);
  if(!master)return null;
  // basis: the review receipt, or (no receipt) the stored lineage with the frozen profile; a failed re-check names the path it took.
  let basis='runtime_derived_master_proof';
  const fail=(reason:string)=>({state:'failed',basis,reason});
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_audio_reviews'").get())return {state:'unproven',basis:'runtime_derived_master_proof',reason:'此数据库没有native_audio_reviews表，无法读取Runtime派生母带证明'};
  let rows:any[];
  try{rows=db.prepare("SELECT review_id,status,receipt_json FROM native_audio_reviews WHERE song_id=? AND version_id=? ORDER BY created_at,review_id").all(v.song_id,v.version_id) as any[];}
  catch{return {state:'unproven',basis:'runtime_derived_master_proof',reason:'此数据库的native_audio_reviews表不含派生母带证明所需的列'};}
  const proofs=rows
    .map(row=>({review_id:String(row.review_id),status:String(row.status),source:parse(row.receipt_json)?.source}))
    .filter(r=>['observed','needs_review'].includes(r.status)&&r.source?.kind==='derived_master_listening_copy'&&r.source.master?.material_id===master.material_id&&r.source.master?.sha256===master.sha256);
  const producedBy=(materialId:unknown)=>{const rows=db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=?').all(String(materialId)) as any[];return rows.length===1?rows[0].produced_by:null;};
  let s:any;
  if(proofs.length){
    const keys=['parent_version_id','source_audio','master','separate_stems_node_run_id','mix_master_node_run_id','listening_copy_node_run_id','proof_config_sha256'];
    s=proofs[0]!.source;const same=(x:any)=>keys.every(k=>JSON.stringify(x[k])===JSON.stringify(s[k]));
    if(!proofs.every(p=>same(p.source)))return fail('同一母带的多份派生证明互不一致');
  }else{
    // Model listening is optional, so most masters have no review receipt: the chain is then read from the stored lineage itself (the same rows
    // re-checked below) and both post-production runs must carry the frozen profile. Never a caller-supplied flag.
    basis='runtime_lineage_frozen_profile';
    const lineage=lineageSource(db,payload,master,project,producedBy);
    if(typeof lineage==='string')return {state:'unproven',basis,reason:`该母带没有派生证明回执，按库内lineage也无法确认后期链：${lineage}；派生只按恒定增益残差判定`};
    s=lineage;
  }
  if(s.proof_config_sha256!==derivedMasterProofConfigSha256())return fail('派生证明的后期配置摘要不是当前冻结后期配置');
  if(payload.parent_version_id!==s.parent_version_id)return fail('派生证明的父版本不是该版本的parent_version_id');
  const run=(id:unknown,type:string,what:string)=>{
    const row=db.prepare('SELECT node_run_id,project_id,node_id,graph_revision,status,inputs_json,outputs_json FROM graph_node_runs WHERE node_run_id=?').get(String(id)) as any;
    if(!row||row.status!=='succeeded'||row.project_id!==project)throw Error(`${what}不是同项目已成功的节点运行`);
    const graph=parse((db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(project,row.graph_revision) as any)?.graph_json);
    const node=(graph?.nodes??[]).find((n:any)=>n.id===row.node_id);
    if(String(node?.params?.type_id??'')!==type)throw Error(`${what}不是${type}节点运行`);
    return {inputs:parse(row.inputs_json)??{},outputs:parse(row.outputs_json)??{}};
  };
  try{
    const parentRow=db.prepare('SELECT song_id,project_id,payload_json FROM song_versions WHERE version_id=?').get(s.parent_version_id) as any;
    const parent=parentRow?parse(parentRow.payload_json):null;
    if(!parent||parentRow.song_id!==v.song_id||parentRow.project_id!==project)throw Error('派生证明的父版本不属于同一首歌和同一项目');
    if((parent.assets??[]).some((a:any)=>a.role==='master'))throw Error('父版本带master：不接受母带的母带');
    if(!(parent.assets??[]).some((a:any)=>a.role==='audio'&&a.material_id===s.source_audio?.material_id&&a.sha256===s.source_audio?.sha256))throw Error('派生证明的源音频不是父版本audio资产');
    if(producedBy(master.material_id)!==s.mix_master_node_run_id)throw Error('母带没有唯一且属于混音母带运行的lineage');
    const mix=run(s.mix_master_node_run_id,'tool.audio.mix_master','混音母带运行');
    if(JSON.stringify(Object.keys(mix.inputs).sort())!=='["instrumental","original_audio","vocal"]'||mix.inputs.original_audio!==s.source_audio.material_id||mix.outputs.master!==master.material_id)throw Error('混音母带运行的输入输出不是父原音→该母带');
    const jobs=(db.prepare("SELECT run_ids_json FROM graph_jobs WHERE project_id=? AND status='succeeded'").all(project) as any[]).filter(j=>{const ids=parse(j.run_ids_json);return Array.isArray(ids)&&ids.length===1&&ids[0]===s.mix_master_node_run_id;});
    if(jobs.length!==1)throw Error('混音母带运行没有唯一的成功GraphJob');
    for(const port of ['vocal','instrumental'])if(producedBy(mix.inputs[port])!==s.separate_stems_node_run_id)throw Error(`混音母带的${port}输入不是分轨运行的唯一产物`);
    const stems=run(s.separate_stems_node_run_id,'tool.audio.separate_stems','分轨运行');
    if(JSON.stringify(stems.inputs)!==JSON.stringify({audio:s.source_audio.material_id})||stems.outputs.vocal!==mix.inputs.vocal||stems.outputs.instrumental!==mix.inputs.instrumental)throw Error('分轨运行的输入不是父原音或输出不是混音母带的分轨输入');
    for(const label of ['vocal','instrumental']){const stem=(payload.assets??[]).filter((a:any)=>a.role==='stem'&&a.label===label);if(stem.length&&(stem.length!==1||stem[0].material_id!==stems.outputs[label]))throw Error(`版本的${label}分轨资产不是分轨运行的输出`);}
    const copy=run(s.listening_copy_node_run_id,'tool.audio.listening_copy','试听副本运行');
    if(JSON.stringify(copy.inputs)!==JSON.stringify({audio:master.material_id})||copy.outputs.audio!==s.observation_audio?.material_id)throw Error('试听副本运行的输入不是该母带或输出不是证明的观察音频');
  }catch(error){return fail(error instanceof Error?error.message:String(error));}
  return {state:'verified',basis,proof_review_ids:proofs.map(p=>p.review_id),parent_version_id:s.parent_version_id,source_audio:s.source_audio,
    master:{material_id:master.material_id,sha256:master.sha256},separate_stems_node_run_id:s.separate_stems_node_run_id,mix_master_node_run_id:s.mix_master_node_run_id,
    listening_copy_node_run_id:s.listening_copy_node_run_id,proof_config_sha256:s.proof_config_sha256,
    scope:'on_chain_lineage_and_frozen_profile_only; stem separation + remix + master is not a constant-gain change, so the PCM residual is recorded, not scored'};
}

/** The derivation of a master read from the store alone: its unique mix_master run, that run's stems run, the parent version's audio, the unique
 * listening copy of the master, and both runs' node params equal to the frozen post-production profile. A string is the reason it cannot be read. */
function lineageSource(db:DatabaseSync,payload:any,master:any,project:string,producedBy:(id:unknown)=>string|null):any{
  if(typeof payload.parent_version_id!=='string')return '版本没有父原生版本';
  const node=(runId:string)=>{
    const row=db.prepare('SELECT node_id,graph_revision,status,project_id,inputs_json,outputs_json FROM graph_node_runs WHERE node_run_id=?').get(runId) as any;
    if(!row||row.status!=='succeeded'||row.project_id!==project)return null;
    const graph=parse((db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(project,row.graph_revision) as any)?.graph_json);
    return {node:(graph?.nodes??[]).find((n:any)=>n.id===row.node_id),inputs:parse(row.inputs_json)??{},outputs:parse(row.outputs_json)??{}};
  };
  const frozen=(type:'tool.audio.separate_stems'|'tool.audio.mix_master',n:any,want:unknown)=>{try{return canonicalSongJson(musicPostproductionConfig(type,n))===canonicalSongJson(want);}catch{return false;}};
  const mixId=producedBy(master.material_id),mix=mixId?node(mixId):null;
  if(!mixId||!mix||String(mix.node?.params?.type_id??'')!=='tool.audio.mix_master')return '母带没有唯一且成功的混音母带运行';
  const stemsId=producedBy(mix.inputs.vocal),stems=stemsId?node(stemsId):null;
  if(!stemsId||!stems||String(stems.node?.params?.type_id??'')!=='tool.audio.separate_stems')return '混音母带的人声输入没有唯一且成功的分轨运行';
  if(!frozen('tool.audio.separate_stems',stems.node,DERIVED_MASTER_PROOF_CONFIG.stem)||!frozen('tool.audio.mix_master',mix.node,{mix:DERIVED_MASTER_PROOF_CONFIG.mix,master:DERIVED_MASTER_PROOF_CONFIG.master}))
    return '分轨或混音母带运行的参数不是冻结后期配置';
  const parent=parse((db.prepare('SELECT payload_json FROM song_versions WHERE version_id=?').get(payload.parent_version_id) as any)?.payload_json);
  const source=(parent?.assets??[]).find((a:any)=>a.role==='audio'&&a.material_id===mix.inputs.original_audio);
  if(!source)return '混音母带的原音输入不是父版本的audio资产';
  const copies=(db.prepare("SELECT node_run_id FROM graph_node_runs WHERE project_id=? AND status='succeeded' AND inputs_json LIKE ?").all(project,`%${master.material_id}%`) as any[])
    .map(row=>({id:String(row.node_run_id),run:node(String(row.node_run_id))}))
    .filter(c=>c.run&&String(c.run.node?.params?.type_id??'')==='tool.audio.listening_copy'&&JSON.stringify(c.run.inputs)===JSON.stringify({audio:master.material_id}));
  if(copies.length!==1)return copies.length?'母带有多个试听副本':'母带没有Runtime试听副本';
  return {parent_version_id:payload.parent_version_id,source_audio:{material_id:source.material_id,sha256:source.sha256},master:{material_id:master.material_id,sha256:master.sha256},
    separate_stems_node_run_id:stemsId,mix_master_node_run_id:mixId,listening_copy_node_run_id:copies[0]!.id,observation_audio:{material_id:copies[0]!.run!.outputs.audio},
    proof_config_sha256:derivedMasterProofConfigSha256()};
}

/** Read-only current inventory. Historical successful records remain historical evidence. */
export function auditSongStore(root:string,input:{db_path:string;materials_root:string}) {
  const manifestBytes=readFileSync(join(root,'manifest.json')),manifest=JSON.parse(manifestBytes.toString());
  const storage=realpathSync(resolve(input.materials_root)),db=new DatabaseSync(resolve(input.db_path),{readOnly:true});
  const findings:any[]=[],songs:any[]=[];
  function material(ref:any,project:string){
    const m=db.prepare('SELECT * FROM materials_v2 WHERE material_id=?').get(ref.material_id) as any;
    if(!m||m.project_id!==project||m.sha256!==ref.sha256)throw Error('Material identity mismatch');
    const path=realpathSync(resolve(storage,m.storage_object_id));if(!path.startsWith(storage+sep))throw Error('Material storage escape');
    const bytes=readFileSync(path);if(sha(bytes)!==ref.sha256||bytes.length!==m.size_bytes)throw Error('Material bytes mismatch');return bytes;
  }
  function matches(payload:any,expected:string,project:string){
    return songAudioSnapshotMatches(payload,expected,cover=>{
      material(cover,project);
      const row=db.prepare('SELECT mime_type FROM materials_v2 WHERE material_id=?').get(cover.material_id);
      if(!String(row?.mime_type).startsWith('image/'))throw Error('Legacy cover is not an image');
    });
  }
  try {
    db.exec('BEGIN');
    for(const songId of new Set<string>(manifest.tracks.map((t:any)=>t.song_id))){
      const song=db.prepare('SELECT * FROM songs WHERE song_id=?').get(songId) as any;
      if(!song||song.project_id!==manifest.project_id)throw Error('Song project mismatch');
      const versions=db.prepare('SELECT * FROM song_versions WHERE song_id=? ORDER BY version').all(songId) as any[];
      const tracks=[];
      for(const track of manifest.tracks.filter((t:any)=>t.song_id===songId)){
        if(sha(readFileSync(track.path))!==track.sha256)throw Error('Source audio changed');
        const v=versions.find(v=>v.version_id===track.version_id);if(!v)throw Error('Missing SongVersion');
        const payload=JSON.parse(v.payload_json);if(snapshotHash(payload)!==v.content_sha256)throw Error('SongVersion content hash mismatch');
        const verified:any[]=[];
        for(const a of payload.assets){try{material(a,manifest.project_id);verified.push({label:a.label,role:a.role,material_id:a.material_id,sha256:a.sha256,state:'verified'});}catch(e){verified.push({label:a.label,role:a.role,material_id:a.material_id,state:'failed',error:String(e)});findings.push({code:'artifact_integrity_failed',track_id:track.id,detail:`${a.label??a.role}/${a.material_id}: ${String(e)}`});}}
        const registered=db.prepare('SELECT material_id FROM materials_v2 WHERE project_id=? AND sha256=?').all(manifest.project_id,track.sha256);
        const audioMatches=payload.assets.filter((a:any)=>['audio','original_audio','master'].includes(a.role)&&a.sha256===track.sha256);
        if(!registered.length)findings.push({code:'audio_not_registered',track_id:track.id,detail:'当前音频字节尚未登记为平台素材；不能把本地交付等同于正式入库。'});
        if(!audioMatches.length)findings.push({code:'audio_not_in_song_version',track_id:track.id,detail:'当前音频是版本外派生工件；原版定稿和歌词门禁不自动覆盖它。'});
        // Candidate reports exist before finalization. Do not hide a current
        // failed lyric check behind the song's older finalized-version report.
        const lyricReports:any[]=[];
        const hasSongEvents=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_events'").get());
        if(!hasSongEvents)findings.push({code:'candidate_lyrics_events_unavailable',track_id:track.id,detail:'此数据库没有歌曲事件表；无法核验候选歌词报告，保留未审状态。'});
        const lyricEvents=hasSongEvents?db.prepare("SELECT detail_json FROM song_events WHERE song_id=? AND version_id=? AND kind='lyrics_fidelity_checked' ORDER BY rowid").all(songId,v.version_id):[];
        for(const event of lyricEvents){
          const detail=JSON.parse(String(event.detail_json)),bytes=material(detail.report_material,manifest.project_id),r=JSON.parse(bytes.toString());
          if(snapshotHash(r)!==detail.content_hash||r.song_id!==songId||r.version_id!==v.version_id||!matches(payload,r.version_sha256,manifest.project_id)||r.lyrics_sha256!==snapshotHash(payload.lyrics))throw Error('Current candidate lyrics binding mismatch');
          material(r.audio,manifest.project_id);
          if(r.audio.sha256!==track.sha256)continue;
          const observations=r.observations.map((o:any)=>{material(o.evidence,manifest.project_id);return {method:o.method,observation_id:o.observation_id,exact:o.exact,edit_distance:o.edit_distance,uncertain:o.uncertain,evidence_sha256:o.evidence.sha256};});
          lyricReports.push({state:'candidate_report_and_observation_bytes_verified',verdict:r.verdict,rule_version:r.rule_version,...(r.intelligibility?{intelligibility:{acceptance:r.intelligibility.acceptance,decisive_cer:r.intelligibility.decisive_cer,decisive_line_cer:r.intelligibility.decisive_line_cer}}:{}),audio_sha256:r.audio.sha256,version_id:r.version_id,report_sha256:sha(bytes),observations,reexecuted:false});
        }
        const chain=derivationChain(db,payload,v,track,manifest.project_id);
        if(chain?.state==='failed')findings.push({code:'derivation_chain_failed',track_id:track.id,detail:chain.reason});
        tracks.push({track_id:track.id,version_id:v.version_id,version_content_sha256:v.content_sha256,registered_material_ids:registered.map((m:any)=>m.material_id),audio_in_song_version:audioMatches.length>0,artifacts:verified,lyrics:lyricReports.at(-1)??null,lyrics_reports:lyricReports,...(chain?{derivation_chain:chain}:{})});
      }
      const finalization=song.finalization_json?JSON.parse(song.finalization_json):null;let lyrics:any=null;
      if(finalization?.lyrics_fidelity_report){const reportBytes=material(finalization.lyrics_fidelity_report,manifest.project_id),r=JSON.parse(reportBytes.toString());
        if(r.song_id!==songId||r.version_id!==song.finalized_version_id||!versions.some(v=>v.version_id===r.version_id&&matches(JSON.parse(v.payload_json),r.version_sha256,manifest.project_id))||r.audio?.sha256!==finalization.candidate?.sha256)throw Error('Historical lyrics binding mismatch');
        const evidence=r.observations.map((o:any)=>{material(o.evidence,manifest.project_id);return {method:o.method,observation_id:o.observation_id,exact:o.exact,edit_distance:o.edit_distance,uncertain:o.uncertain,evidence_sha256:o.evidence.sha256};});
        lyrics={state:'historical_report_and_observation_bytes_verified',verdict:r.verdict,rule_version:r.rule_version,...(r.intelligibility?{intelligibility:{acceptance:r.intelligibility.acceptance,decisive_cer:r.intelligibility.decisive_cer,decisive_line_cer:r.intelligibility.decisive_line_cer}}:{}),audio_sha256:r.audio.sha256,version_id:r.version_id,report_sha256:sha(reportBytes),observations:evidence,reexecuted:false};
      }
      const native=db.prepare('SELECT status, count(*) count FROM native_audio_reviews WHERE song_id=? GROUP BY status').all(songId);
      const briefHashes=new Set(versions.map(v=>snapshotHash(JSON.parse(v.payload_json).brief)));
      songs.push({song_id:songId,selected_version_id:song.selected_version_id,finalized_version_id:song.finalized_version_id,version_count:versions.length,distinct_brief_count:briefHashes.size,version_count_is_generation_count:false,native_review_status_counts:native,tracks,lyrics});
    }
    db.exec('COMMIT');
  }finally{db.close();}
  const result={schema:'song-store-audit-v1',created_at:new Date().toISOString(),manifest_sha256:sha(manifestBytes),db_path:resolve(input.db_path),mode:'read_only_snapshot',songs,findings,attempt_denominator:'not_reconstructed',cost_accounting:'not_reconstructed'};
  writeFileSync(join(root,'store-audit.json'),JSON.stringify(result,null,2),{flag:'wx'});return result;
}
