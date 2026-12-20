import type {FastifyInstance} from 'fastify';
import {PlatformError} from '@acp/contract';
import {existsSync,readFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';
import {MusicAudienceInput,MusicLibraryGenre,MusicLibraryTag,MusicLibraryMediaQuery} from '@acp/contract/music';
import type {MusicLibraryService} from '../../music/music-library-service.ts';
import {coerce,parseBody} from '../validation.ts';
import {assertSameOriginRead, crossOriginReadProblem} from '../same-origin.ts';
const view=fileURLToPath(new URL('../../../resources/music-library/index.html',import.meta.url));
const designSystem = new URL('../../../../../apps/web/src/design-system/', import.meta.url);
/** `webOrigins`: the browser origins allowed to read the library (default: the Runtime's configured web origins, ACP_WEB_ORIGINS or the web page on 5174). */
export function registerMusicLibraryRoutes(app:FastifyInstance,library:MusicLibraryService,options:{webOrigins?:readonly string[]}={}){
 // Product spec 2.7: the read routes are same-origin only (Origin, else Referer, against the allowlist); CLI and agents send neither and still read.
 const read=(request:any)=>assertSameOriginRead(request,options.webOrigins);
 const origin=(request:any)=>{if(!request.headers.origin)return;let url:URL;try{url=new URL(request.headers.origin);}catch{throw new PlatformError('VALIDATION_FAILED','无效来源','从本地曲库保存。',403);}if(!['localhost','127.0.0.1'].includes(url.hostname)||crossOriginReadProblem(request.headers,options.webOrigins))throw new PlatformError('VALIDATION_FAILED','曲库写入仅允许已配置的本地页面或CLI','从本地曲库保存。',403);};
 app.get('/music-library',async req=>{read(req);return library.snapshot();});
 app.get('/music-library/view',async(req,reply)=>{
  read(req);
  if(!existsSync(view)){
   return reply.type('text/html; charset=utf-8').header('Cache-Control','no-store').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ACP Music Library</title></head><body><main><h1>Music Library</h1><p>Optional static library view template is not bundled in this snapshot. Query <code>/music-library</code> for the JSON snapshot.</p></main></body></html>');
  }
  const styles = ['tokens.css', 'components.css', '../home-surface.css', 'skins.css'].map(name => readFileSync(new URL(name, designSystem), 'utf8')).join('\n');
  const controller = readFileSync(new URL('../../../../../apps/web/public/acp-skin.js', import.meta.url), 'utf8');
  const bridgeUrl = new URL('../../../resources/native-skin.js', import.meta.url);
  const bridge = existsSync(bridgeUrl) ? readFileSync(bridgeUrl, 'utf8') : '';
  return reply.type('text/html; charset=utf-8').header('Cache-Control','no-store').send(readFileSync(view, 'utf8').replace('<!-- ACP_DESIGN_SYSTEM -->', `<style data-acp-design-system>${styles}</style><script>${controller}\n${bridge}</script>`));
 });
 app.get('/music-library/export',async(req,reply)=>{read(req);return reply.header('Content-Disposition','attachment; filename="music-library.json"').send(library.snapshot());});
 app.post('/music-library/genres',async req=>{origin(req);return library.addGenre(coerce(MusicLibraryGenre,parseBody(req.body)));});
 app.post<{Params:{song_id:string}}>('/music-library/songs/:song_id/annotations',async req=>{origin(req);return library.update(req.params.song_id,coerce(MusicLibraryTag,parseBody(req.body)));});
 app.post<{Params:{song_id:string}}>('/music-library/songs/:song_id/audience',async req=>{origin(req);return library.addAudience(req.params.song_id,coerce(MusicAudienceInput,parseBody(req.body)));});
 app.get<{Params:{song_id:string;role:string}}>('/music-library/songs/:song_id/media/:role',async(req,reply)=>{
  read(req);
  const query=coerce(MusicLibraryMediaQuery,req.query as Record<string,unknown>);
  const data=await library.mediaStream(req.params.song_id,req.params.role,query.version_id),total=data.total;
  const ext:Record<string,string>={'audio/wav':'wav','audio/x-wav':'wav','audio/flac':'flac','audio/mpeg':'mp3','image/png':'png','image/jpeg':'jpg','video/mp4':'mp4'};
  reply.type(data.mime).header('Accept-Ranges','bytes').header('ETag','"'+data.sha256+'"').header('Cache-Control','private, max-age=3600');
  if(query.download)reply.header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(data.title+'_'+req.params.role+'.'+(ext[data.mime]??'bin'))}`);
  if(req.headers.range){const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);let start=0,end=total-1;
   if(!m||!m[1]&&!m[2]){await data.handle.close();return reply.code(416).header('Content-Range',`bytes */${total}`).send();}
   if(!m[1])start=Math.max(0,total-Number(m[2]));else start=Number(m[1]);if(m[1]&&m[2])end=Math.min(end,Number(m[2]));
   if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start> end||start>=total||Number(m[2])===0&&!m[1]){await data.handle.close();return reply.code(416).header('Content-Range',`bytes */${total}`).send();}
   reply.code(206).header('Content-Range',`bytes ${start}-${end}/${total}`).header('Content-Length',String(end-start+1));return reply.send(data.handle.createReadStream({start,end}));
  }
  reply.header('Content-Length',String(total));return reply.send(data.handle.createReadStream({start:0}));
 });
}
