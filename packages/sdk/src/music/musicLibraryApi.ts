import {MusicLibrarySnapshot,MusicLibraryTag,MusicAudienceInput,MusicLibraryGenre} from '@acp/contract/music';
import { createRuntimeFetch, readRuntimeResponse, type HttpRequestOptions } from '../http-transport.ts';
export function createMusicLibraryApi(baseUrl:string,fetchFn:typeof fetch=globalThis.fetch.bind(globalThis),options:HttpRequestOptions={}){
 const transport=createRuntimeFetch(fetchFn,options);
 async function request(path:string,body?:unknown){const method=body===undefined?'GET':'POST',r=await transport(baseUrl.replace(/\/$/,'')+path,{method,...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});return readRuntimeResponse(method,path,r);}
 return{list:async()=>MusicLibrarySnapshot.parse(await request('/music-library')),tag:(id:string,input:unknown)=>request(`/music-library/songs/${encodeURIComponent(id)}/annotations`,MusicLibraryTag.parse(input)),audience:(id:string,input:unknown)=>request(`/music-library/songs/${encodeURIComponent(id)}/audience`,MusicAudienceInput.parse(input)),genre:(input:unknown)=>request('/music-library/genres',MusicLibraryGenre.parse(input)),
  /** GET one media entry of the library with a Range header and report what came back (status, validators, the first bytes) without interpreting it: whether the listening/download entry is right is the caller's check. `path` is the entry's own url. */
  probeMedia:async(path:string,options:{range?:string}&HttpRequestOptions={})=>{
   const{range='bytes=0-63',...request}=options,r=await transport(baseUrl.replace(/\/$/,'')+path,{method:'GET',headers:{Range:range},...request});
   const bytes=new Uint8Array(await r.arrayBuffer());
   return{status:r.status,etag:r.headers.get('etag'),content_type:r.headers.get('content-type'),content_disposition:r.headers.get('content-disposition'),bytes};}};
}
