import { machineConfig } from '../machine-config.ts';
import {createMusicLibraryApi} from '@acp/sdk/music';
import {writeFileSync} from 'node:fs';import {resolve} from 'node:path';
export async function runMusicLibraryCLI(sub:string|undefined,input:any,flags:Record<string,string|boolean>){
 const base=typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl,api=createMusicLibraryApi(base);
 if(sub==='view')return{url:base.replace(/\/$/,'')+'/music-library/view'};
 if(sub==='tag'||sub==='audience'){if(typeof input.song_id!=='string')throw Error('需要song_id');const{song_id,...body}=input;return sub==='tag'?api.tag(song_id,body):api.audience(song_id,body);}
 if(sub==='genre-add')return api.genre(input);
 const library=await api.list();if(sub==='list')return library;
 if(sub==='validate'){const incomplete=library.songs.filter(s=>!s.genre_id||!library.genres.some(g=>g.genre_id===s.genre_id));if(incomplete.length)throw Error('存在未分桶歌曲：'+incomplete.map(s=>s.title).join('、'));
  const media_validation=[];for(const s of library.songs.filter(s=>s.has_audio))for(const a of (s.assets as any[]).filter(a=>['audio','original_audio','master'].includes(a.role))){
   if(typeof a.url!=='string'||!a.url.startsWith(`/music-library/songs/${encodeURIComponent(s.song_id)}/media/`))throw Error('歌曲音频路径不属于该作品');
   const r=await api.probeMedia(a.url+'&download=1',{timeoutMs:30000});
   if(r.status!==206||r.etag!=='"'+a.sha256+'"'||r.content_type!==a.mime_type||!r.content_disposition?.startsWith('attachment')||r.bytes.byteLength!==Math.min(64,a.size_bytes))throw Error('试听／下载入口未通过：'+s.title+'/'+a.role);
   media_validation.push({song_id:s.song_id,title:s.title,role:a.role,material_id:a.material_id,sha256:a.sha256,seekable:true,downloadable:true});
  }
  return{passed:true,...library.summary,all_songs_have_explicit_primary_genre:true,media_validation,new_model_calls:0};}
 if(sub==='export'){if(typeof flags.out!=='string')throw Error('需要--out输出路径');writeFileSync(resolve(flags.out),JSON.stringify(library,null,2)+'\n',{flag:'wx'});return{path:resolve(flags.out),song_count:library.summary.song_count};}
 throw Error('使用list|view|validate|tag|audience|genre-add|export');
}
