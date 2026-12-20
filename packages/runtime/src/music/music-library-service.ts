import {createHash,randomUUID} from 'node:crypto';
import {open} from 'node:fs/promises';
import {PlatformError} from '@acp/contract';
import {MusicAudienceInput,MusicLibraryGenre,MusicLibrarySnapshot,MusicLibraryTag} from '@acp/contract/music';
import type {RuntimeService} from '../store.ts';
import {SongService,canonicalSongJson,type SongSnapshot} from './song-service.ts';
import {SongMVConfirmationService} from '../features/video/services/song-mv-confirmation-service.ts';
import {MUSIC_GENRES,classifyAuthoredStyle} from './music-library-taxonomy.ts';
import {songReleaseHistory} from './song-release-history.ts';
const hash=(v:unknown)=>createHash('sha256').update(canonicalSongJson(v)).digest('hex');
function fail(message:string,status=422):never{throw new PlatformError(status===409?'GRAPH_CONFLICT':'VALIDATION_FAILED',message,'保留原歌曲和音频；刷新曲库后再保存。',status);}
export class MusicLibraryService{
 constructor(private runtime:RuntimeService){}
 private get db(){return this.runtime.getStore().db;}
 private ready(){if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='music_library_annotations'").get())throw new PlatformError('ADAPTER_UNAVAILABLE','曲库持久层尚未迁移','应用迁移0041后使用曲库。',503);}
 genres(){this.ready();return[...MUSIC_GENRES,...this.db.prepare('SELECT genre_id,label,description FROM music_library_genres ORDER BY created_at,genre_id').all() as Array<{genre_id:string;label:string;description:string}>];}
 private song(songId:string){return new SongService(this.runtime).get(songId);}
 private key(songId:string){return String(this.db.prepare('SELECT idempotency_key FROM songs WHERE song_id=?').get(songId)?.idempotency_key??'');}
 private included(key:string){return !/mulacover.*research|root-actual-.*mula/i.test(key);}
 private entry(song:any,key=this.key(song.song_id),prefetched?:{annotations:Map<string,any>;audience:Map<string,any[]>;versions:SongSnapshot['versions']}){
  const svc=new SongService(this.runtime),versions=prefetched?.versions??svc.listVersions(song.song_id),selected=song.selected_version_id?versions.find(v=>v.version_id===song.selected_version_id):undefined;
  const active=selected??[...versions].reverse().find(v=>v.assets.some(a=>['audio','original_audio','master'].includes(a.role)));
  const checkpoint=songReleaseHistory(this.db,song.song_id),history=checkpoint?.version_id===active?.version_id?checkpoint:null;
  // P5-A: the MV the user confirmed on the finalized version (newest decision there is an approve) is the song's 'mv' media; it replaces any legacy 'mv' asset. No approve: exactly the old behaviour.
  const approved=new SongMVConfirmationService(this.runtime).latestApproved(song.song_id,song),mvc=approved&&active&&approved.version_id===active.version_id?approved:null;
  const assets=(active?.assets??[]).filter(a=>['audio','original_audio','master','cover','mv','video'].includes(a.role)&&!(mvc&&a.role==='mv')).map(a=>{const m=this.runtime.getMaterialV2(a.material_id);if(m.project_id!==null&&m.project_id!==song.project_id||m.sha256!==a.sha256)fail('歌曲素材身份不一致',409);return{...a,mime_type:m.mime_type,size_bytes:m.size_bytes,url:`/music-library/songs/${encodeURIComponent(song.song_id)}/media/${a.role}?version_id=${encodeURIComponent(active!.version_id)}`};}) as any[];
  if(mvc){const m=this.runtime.getMaterialV2(mvc.mv_material_id);if(m.project_id!==null&&m.project_id!==song.project_id||m.sha256!==mvc.mv_sha256)fail('歌曲素材身份不一致',409);
   assets.push({material_id:mvc.mv_material_id,sha256:mvc.mv_sha256,role:'mv',label:'MV',source:'derived',source_refs:[],aspect:mvc.aspect,scope:mvc.scope,window:mvc.window,confirmation_id:mvc.confirmation_id,confirmed_at:mvc.created_at,version_id:mvc.version_id,mime_type:m.mime_type,size_bytes:m.size_bytes,url:`/music-library/songs/${encodeURIComponent(song.song_id)}/media/mv?version_id=${encodeURIComponent(mvc.version_id)}`});}
  const authored=classifyAuthoredStyle(song.brief.style),stored=prefetched?prefetched.annotations.get(song.song_id):this.db.prepare('SELECT * FROM music_library_annotations WHERE song_id=?').get(song.song_id) as any;
  const annotation=stored?{genre_id:stored.genre_id,subgenre:stored.subgenre,tags:JSON.parse(stored.tags_json),preference:stored.preference,rated_version_id:stored.rated_version_id,notes:stored.notes,revision:stored.revision,updated_at:stored.updated_at}:{...authored,preference:'unset',rated_version_id:null,notes:'',revision:0,updated_at:null};
  const hasAudio=assets.some(a=>['audio','original_audio','master'].includes(a.role)),hasMaster=assets.some(a=>a.role==='master');
  const audience=(prefetched?prefetched.audience.get(song.song_id)??[]:this.db.prepare('SELECT record_id,payload_json,created_at FROM music_library_audience WHERE song_id=? ORDER BY created_at,record_id').all(song.song_id)).map((r:any)=>({record_id:r.record_id,...JSON.parse(r.payload_json),recorded_at:r.created_at,source_kind:'user_entered',platform_verified:false}));
  return{song_id:song.song_id,project_id:song.project_id,title:song.brief.title,...annotation,classification_basis:stored?'用户曲库标注':'创作档案风格',audio_genre_verified:false,source_style:song.brief.style,bpm_design:song.brief.bpm,key_design:song.brief.key,
   has_audio:hasAudio,has_master:hasMaster,active_version_id:active?.version_id??null,version_count:versions.length,selected:!!selected,finalized:!!song.finalized_version_id,is_demo:/music-production-demo/.test(key),
   progress:history?`历史${history.status==='published'?'已发布':'已提交平台'} · 流程已归档`:hasAudio?(hasMaster?'音频与母带已存':'原音已生成'):'词稿／创作方案已备 · 无音频',listen_role:hasMaster?'master':assets.some(a=>a.role==='audio')?'audio':hasAudio?'original_audio':null,assets,audience,
   preference_current:annotation.preference==='unset'||annotation.rated_version_id===active?.version_id,created_at:song.created_at,updated_at:song.updated_at};
 }
 snapshot(){this.ready();
  const annotations=new Map((this.db.prepare('SELECT * FROM music_library_annotations').all() as any[]).map(row=>[row.song_id,row])),audience=new Map<string,any[]>();
  for(const row of this.db.prepare('SELECT song_id,record_id,payload_json,created_at FROM music_library_audience ORDER BY created_at,record_id').all() as any[]){const rows=audience.get(row.song_id)??[];rows.push(row);audience.set(row.song_id,rows);}
  const rows=(this.db.prepare('SELECT song_id,idempotency_key FROM songs ORDER BY created_at,song_id').all() as any[]).filter(row=>this.included(row.idempotency_key)),snapshots=new SongService(this.runtime).readSnapshots(rows.map(row=>row.song_id));
  const songs=rows.map(row=>{const snapshot=snapshots.get(row.song_id)!;if(snapshot instanceof Error)throw snapshot;return this.entry(snapshot.song,row.idempotency_key,{annotations,audience,versions:snapshot.versions});}),genres=this.genres();
  return MusicLibrarySnapshot.parse({schema:'acp-music-library-v1',generated_at:new Date().toISOString(),genres,songs,summary:{song_count:songs.length,audio_count:songs.filter(s=>s.has_audio).length,creative_count:songs.filter(s=>!s.has_audio).length,genre_count:genres.length,unclassified_count:songs.filter(s=>!s.genre_id||!genres.some(g=>g.genre_id===s.genre_id)).length}});
 }
 get(songId:string){this.ready();const song=this.song(songId),key=this.key(songId);if(!this.included(key))fail('改编研究版本不单独计为原创作品');return this.entry(song,key);}
 update(songId:string,raw:unknown){this.ready();const value=MusicLibraryTag.parse(raw),current=this.get(songId);if(current.revision!==value.expected_revision)fail('歌曲标注已被更新，禁止覆盖另一窗口的修改',409);
  if(value.genre_id&&!this.genres().some(g=>g.genre_id===value.genre_id))fail('选择已定义的流派桶');
  const next={genre_id:value.genre_id??current.genre_id,subgenre:value.subgenre??current.subgenre,tags:value.tags??current.tags,preference:value.preference??current.preference,rated_version_id:value.rated_version_id===undefined?current.rated_version_id:value.rated_version_id,notes:value.notes??current.notes};
  if(value.preference&&value.preference!=='unset'){if(!current.has_audio)fail('暂无音频，不能登记听感偏好');if(value.rated_version_id!==current.active_version_id)fail('偏好须绑定实际试听版本，不能用旧版本标注新版');}
  if(value.preference==='unset')next.rated_version_id=null;
  if(next.rated_version_id)new SongService(this.runtime).getVersion(songId,next.rated_version_id);
  const now=new Date().toISOString();this.db.exec('BEGIN IMMEDIATE');try{
   const actual=this.db.prepare('SELECT revision FROM music_library_annotations WHERE song_id=?').get(songId);if(Number(actual?.revision??0)!==value.expected_revision)fail('标注发生并发更新',409);
   this.db.prepare('INSERT INTO music_library_annotations VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(song_id) DO UPDATE SET revision=excluded.revision,genre_id=excluded.genre_id,subgenre=excluded.subgenre,tags_json=excluded.tags_json,preference=excluded.preference,rated_version_id=excluded.rated_version_id,notes=excluded.notes,updated_at=excluded.updated_at').run(songId,current.revision+1,next.genre_id,next.subgenre,JSON.stringify(next.tags),next.preference,next.rated_version_id,next.notes,now);
   this.db.prepare('INSERT INTO music_library_events VALUES(?,?,?,?,?)').run(randomUUID(),songId,'annotation',JSON.stringify({before:{revision:current.revision,genre_id:current.genre_id,preference:current.preference,rated_version_id:current.rated_version_id},after:next}),now);this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}return this.get(songId);
 }
 addGenre(raw:unknown){this.ready();const v=MusicLibraryGenre.parse(raw);if(this.genres().some(g=>g.genre_id===v.genre_id||g.label===v.label))fail('流派桶ID或名称已存在',409);this.db.prepare('INSERT INTO music_library_genres VALUES(?,?,?,?)').run(v.genre_id,v.label,v.description,new Date().toISOString());return v;}
 addAudience(songId:string,raw:unknown){this.ready();if(!this.get(songId).has_audio)fail('没有歌曲音频，不能登记上架听众数据');const v=MusicAudienceInput.parse(raw);if(Date.parse(v.observed_at)>Date.now()+300000)fail('统计时间不能在未来');if(v.period!=='lifetime'&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(v.period))fail('无效统计月份');
  const digest=hash(v),old=this.db.prepare('SELECT * FROM music_library_audience WHERE song_id=? AND idempotency_key=?').get(songId,v.idempotency_key) as any;
  if(old){if(old.request_sha256!==digest)fail('统计请求的幂等键已绑定另一组数据',409);return{record_id:old.record_id,...JSON.parse(old.payload_json),source_kind:'user_entered',platform_verified:false};}
  const record_id=randomUUID();this.db.prepare('INSERT INTO music_library_audience VALUES(?,?,?,?,?,?)').run(record_id,songId,v.idempotency_key,digest,JSON.stringify(v),new Date().toISOString());return{record_id,...v,source_kind:'user_entered',platform_verified:false};
 }
 private mediaReference(songId:string,role:string,versionId?:string){this.ready();if(!['audio','original_audio','master','cover','mv','video'].includes(role))fail('无效媒体角色');const song=this.song(songId),entry=this.get(songId),version=versionId?new SongService(this.runtime).getVersion(songId,versionId):new SongService(this.runtime).getVersion(songId,entry.active_version_id??'');
  const mvc=role==='mv'?new SongMVConfirmationService(this.runtime).latestApproved(songId,song):null;
  const ref=mvc&&version.version_id===mvc.version_id?{material_id:mvc.mv_material_id,sha256:mvc.mv_sha256}:version.assets.find(a=>a.role===role);if(!ref)throw new PlatformError('TASK_NOT_FOUND','此版本没有该音频或封面','保留原版本；不要用其他角色冒充。',404);const m=this.runtime.getMaterialV2(ref.material_id);
  if(m.project_id!==null&&m.project_id!==song.project_id||m.sha256!==ref.sha256)fail('媒体实际字节与歌曲版本SHA不一致',409);
  return{sha256:ref.sha256,title:entry.title,material_id:ref.material_id,version_id:version.version_id};
 }
 media(songId:string,role:string,versionId?:string){
  const ref=this.mediaReference(songId,role,versionId),data=this.runtime.readMaterialV2Bytes(ref.material_id);
  if(createHash('sha256').update(data.bytes).digest('hex')!==ref.sha256)fail('媒体实际字节与歌曲版本SHA不一致',409);
  return{bytes:data.bytes,mime:data.mime,sha256:ref.sha256,title:ref.title,material_id:ref.material_id,version_id:ref.version_id};
 }
 async mediaStream(songId:string,role:string,versionId?:string){
  const ref=this.mediaReference(songId,role,versionId),file=this.runtime.resolveMaterialFile(ref.material_id),handle=await open(file.path,'r');
  try{
   // Verify each request on the same descriptor used to stream; never cache actual-byte integrity.
   const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(256*1024);let total=0;
   for(;;){const {bytesRead}=await handle.read(buffer,0,buffer.length,total);if(!bytesRead)break;digest.update(buffer.subarray(0,bytesRead));total+=bytesRead;}
   if(digest.digest('hex')!==ref.sha256)fail('媒体实际字节与歌曲版本SHA不一致',409);
   return{...ref,mime:file.mime,total,handle};
  }catch(error){await handle.close();throw error;}
 }
}
