import {SONG_VERSION_PACKAGE_MIME,SONG_VERSION_PACKAGE_MAX_BYTES,SongVersionImportInput,SongVersionImportReceipt,SongVersionImportStatus,SongVersionRevalidateInput,SongVersionRevalidation,SongVersionFreshObservationInput,SongVersionFreshObservation,SongVersionFreshObservations,SongVersionFreshObservationQuery} from "@acp/contract/music";
import { createRuntimeFetch, readRuntimeResponse, type HttpRequestOptions } from '../http-transport.ts';

export interface SongVersionPackageDownload {bytes:Uint8Array;mime_type:typeof SONG_VERSION_PACKAGE_MIME}

/** Archive transfer is explicit. These methods never select, finalize or dispatch. */
export function createSongVersionPackageApi(baseUrl:string,fetchImpl:typeof fetch=globalThis.fetch.bind(globalThis),options:HttpRequestOptions={}){
  const base=baseUrl.replace(/\/+$/, ""),part=encodeURIComponent;
  const transport=createRuntimeFetch(fetchImpl,options);
  const versionPath=(songId:string,versionId:string)=>`/songs/${part(songId)}/versions/${part(versionId)}`;
  async function request<T>(path:string,schema:{parse(value:unknown):T},body?:unknown):Promise<T>{
    const method=body===undefined?'GET':'POST',response=await transport(base+path,{method,...(body===undefined?{}:{headers:{"content-type":"application/json"},body:JSON.stringify(body)})});
    return schema.parse(await readRuntimeResponse(method,path,response));
  }
  return {
    async download(songId:string,versionId:string,requestOptions?:HttpRequestOptions):Promise<SongVersionPackageDownload>{
      const path=versionPath(songId,versionId)+"/package",response=await transport(base+path,{...requestOptions,method:"GET"});
      if(!response.ok)await readRuntimeResponse('GET',path,response);
      if(response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!==SONG_VERSION_PACKAGE_MIME)throw Error("歌曲版本包响应格式不匹配");
      const announced=Number(response.headers.get("content-length"));
      if(Number.isFinite(announced)&&announced>SONG_VERSION_PACKAGE_MAX_BYTES){await response.body?.cancel();throw Error("歌曲版本包超过下载上限");}
      if(!response.body)throw Error("歌曲版本包内容为空");
      const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
      try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>SONG_VERSION_PACKAGE_MAX_BYTES){await reader.cancel();throw Error("歌曲版本包超过下载上限");}chunks.push(value);}}finally{reader.releaseLock();}
      if(!size)throw Error("歌曲版本包内容为空");
      const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
      return {bytes,mime_type:SONG_VERSION_PACKAGE_MIME};
    },
    importPackage:(input:SongVersionImportInput)=>request("/song-version-imports",SongVersionImportReceipt,SongVersionImportInput.parse(input)),
    receipt:(importId:string)=>request(`/song-version-imports/${part(importId)}`,SongVersionImportReceipt),
    importStatus:(songId:string,versionId:string)=>request(versionPath(songId,versionId)+"/import-status",SongVersionImportStatus),
    revalidate:(importId:string,input:SongVersionRevalidateInput={allow_provider:false})=>request(`/song-version-imports/${part(importId)}/revalidate`,SongVersionRevalidation,SongVersionRevalidateInput.parse(input)),
    revalidation:(importId:string,versionId:string)=>request(`/song-version-imports/${part(importId)}/versions/${part(versionId)}/revalidation`,SongVersionRevalidation),
    createObservation:(importId:string,input:SongVersionFreshObservationInput)=>request(`/song-version-imports/${part(importId)}/observations`,SongVersionFreshObservation,SongVersionFreshObservationInput.parse(input)),
    observation:(importId:string,observationId:string)=>request(`/song-version-imports/${part(importId)}/observations/${part(observationId)}`,SongVersionFreshObservation),
    observations:(importId:string,versionId:string)=>request(`/song-version-imports/${part(importId)}/versions/${part(versionId)}/observations`,SongVersionFreshObservations),
    findObservation:(importId:string,idempotencyKey:string)=>{const query=SongVersionFreshObservationQuery.parse({idempotency_key:idempotencyKey});return request(`/song-version-imports/${part(importId)}/observations?${new URLSearchParams(query)}`,SongVersionFreshObservation);},
  };
}
export type SongVersionPackageApi=ReturnType<typeof createSongVersionPackageApi>;
