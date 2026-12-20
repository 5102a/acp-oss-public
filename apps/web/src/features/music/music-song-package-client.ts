import {createSongVersionPackageApi,createSongApi} from "@acp/sdk/music";
import {SONG_VERSION_PACKAGE_MIME,SONG_VERSION_PACKAGE_MAX_BYTES,type SongVersion,type SongVersionImportStatus,type SongVersionRevalidation,type LyricsFidelityResult,type SongVersionFreshObservation} from "@acp/contract/music";
import {HttpCreativePlatformApi} from "@acp/sdk/client";

export function saveSongVersionPackage(bytes:Uint8Array,mime:string,filename:string):void{
  const url=URL.createObjectURL(new Blob([Uint8Array.from(bytes).buffer],{type:mime}));
  const link=document.createElement("a");link.href=url;link.download=filename;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export function songPackagePermissions(status:SongVersionImportStatus|undefined){return {historical:Boolean(status?.historical_import),canSelect:status?.can_select===true&&status.requires_revalidation===false,canFinalize:status?.can_finalize===true&&status.requires_revalidation===false,canCheckLyrics:Boolean(status&&!status.historical_import),canFreshObserve:Boolean(status?.historical_import&&status.import_id&&status.can_observe)};}
export function currentImportLyricsReports(version:SongVersion,receipt:SongVersionRevalidation,reports:readonly LyricsFidelityResult[]):LyricsFidelityResult[]{
  if(receipt.version_id!==version.version_id||receipt.version_sha256!==version.content_sha256)return [];
  const current=receipt.revalidation_result;
  return reports.filter(item=>item.report_material.material_id===current.report_material_id&&item.report_material.sha256===current.report_sha256&&item.report.song_id===version.song_id&&item.report.version_id===version.version_id&&item.report.version_sha256===version.content_sha256);
}
export interface FreshObservationAttemptStore {get(scope:string):string|undefined;set(scope:string,key:string):void}
const browserAttempts:FreshObservationAttemptStore={
  get(scope){try{return globalThis.localStorage?.getItem(`acp:song-import-observation:${scope}`)??undefined;}catch{return undefined;}},
  set(scope,key){try{globalThis.localStorage.setItem(`acp:song-import-observation:${scope}`,key);}catch{throw Error("无法保存核验请求，请启用浏览器本地存储后再识别。");}},
};
export function songPackageErrorMessage(error:unknown):string{
  const value=error as {status?:number;httpStatus?:number;message?:string}|null,status=value?.status??value?.httpStatus;
  if(status===409)return "恢复失败：已有项目或版本存在冲突，未覆盖现有内容。";
  if(status===400||status===422)return "版本包格式或内容校验未通过，请选择平台导出的完整版本包。";
  if(value?.message&&["歌曲版本包内容为空","歌曲版本包超过恢复上限（256 MiB）","歌曲版本包超过下载上限","歌曲版本包响应格式不匹配"].includes(value.message))return value.message;
  return "版本包操作失败，请检查服务连接与完整版本包后重试。";
}
/** No constructor/mount effects, inferred tasks, or provider calls. */
export class MusicSongPackageClient {
  private readonly packages:ReturnType<typeof createSongVersionPackageApi>;
  private readonly materials:HttpCreativePlatformApi;
  private readonly songs:ReturnType<typeof createSongApi>;
  constructor(base="/api",transport:typeof fetch=fetch,private readonly save=saveSongVersionPackage,private readonly attempts:FreshObservationAttemptStore=browserAttempts){this.packages=createSongVersionPackageApi(base,transport);this.materials=new HttpCreativePlatformApi({baseUrl:base,fetch:transport});this.songs=createSongApi(base,transport);}
  status(songId:string,versionId:string){return this.packages.importStatus(songId,versionId);}
  async download(version:SongVersion){const bundle=await this.packages.download(version.song_id,version.version_id);this.save(bundle.bytes,bundle.mime_type,`song-v${version.version}-full-package.json`);}
  async importFile(file:File){
    if(!file.size)throw Error("歌曲版本包内容为空");
    if(file.size>SONG_VERSION_PACKAGE_MAX_BYTES)throw Error("歌曲版本包超过恢复上限（256 MiB）");
    const material=await this.materials.registerBinaryMaterial({type_id:"structured-data",mime_type:SONG_VERSION_PACKAGE_MIME,project_id:null,retention_class:"durable",name:file.name.slice(0,255)||"song-version-package.json",source:"song-version-package-import"},file);
    return this.packages.importPackage({package_material_id:material.material_id,package_sha256:material.sha256,idempotency_key:`svpkg-${material.sha256}`});
  }
  async revalidate(importId:string,versionId?:string){const result=await this.packages.revalidate(importId,{allow_provider:false,...(versionId?{version_id:versionId}:{})});if(result.import_id!==importId||(versionId&&result.version_id!==versionId))throw Error("当前复核结果与所选恢复版本不匹配");return result;}
  private attemptScope(version:SongVersion,importId:string){return `${importId}/${version.version_id}/${version.content_sha256}`;}
  private assertObservation(version:SongVersion,importId:string,observation:SongVersionFreshObservation,method?:"r2t2"|"native_audio"){
    if(observation.import_id!==importId||observation.version_id!==version.version_id||observation.version_sha256!==version.content_sha256||(method&&observation.method!==method)||!version.assets.some(asset=>["audio","original_audio","master"].includes(asset.role)&&asset.material_id===observation.audio.material_id&&asset.sha256===observation.audio.sha256))throw Error("当前识别回执与恢复版本不匹配");
    return observation;
  }
  async listFreshObservations(version:SongVersion,status:SongVersionImportStatus):Promise<SongVersionFreshObservation[]>{
    if(!status.historical_import||!status.import_id)return [];
    const result=await this.packages.observations(status.import_id,version.version_id);
    return result.observations.map(item=>this.assertObservation(version,status.import_id!,item));
  }
  async readFreshObservation(version:SongVersion,status:SongVersionImportStatus):Promise<SongVersionFreshObservation|undefined>{
    if(!status.import_id||!status.can_observe)return;
    const observations=(await this.listFreshObservations(version,status)).filter(item=>item.method==="r2t2");
    // Runtime lists newest records first; every unresolved record takes priority.
    const found=observations.find(item=>["submitting","submission_unknown"].includes(item.status))??observations[0];if(found)return found;
    const key=this.attempts.get(this.attemptScope(version,status.import_id));if(!key)return;
    try{return this.assertObservation(version,status.import_id,await this.packages.findObservation(status.import_id,key),"r2t2");}catch(error){if((error as {status?:number}).status===404)return;throw error;}
  }
  async readCurrentReview(version:SongVersion,status:SongVersionImportStatus){
    if(!status.import_id)return {reports:[] as LyricsFidelityResult[]};
    const [receipt,reports]=await Promise.all([this.packages.revalidation(status.import_id,version.version_id),this.songs.lyricsReports(version.song_id,version.version_id)]);
    if(receipt.import_id!==status.import_id||receipt.version_id!==version.version_id||receipt.version_sha256!==version.content_sha256)throw Error("当前核验记录与恢复歌曲不匹配");
    return {receipt,reports:currentImportLyricsReports(version,receipt,reports.reports)};
  }
  /** Sole provider trigger: caller must use this on an explicit fresh-check click. */
  async freshLyrics(version:SongVersion,status:SongVersionImportStatus){
    if(!songPackagePermissions(status).canFreshObserve||!status.import_id||!version.lyrics||!version.assets.some(asset=>["audio","original_audio","master"].includes(asset.role)))throw Error("当前版本不是可重新识别的恢复歌曲");
    const receipt=await this.packages.revalidation(status.import_id,version.version_id);
    if(receipt.import_id!==status.import_id||receipt.version_id!==version.version_id||receipt.version_sha256!==version.content_sha256)throw Error("当前核验记录与恢复版本不匹配，不能识别其他版本的音频");
    const scope=this.attemptScope(version,status.import_id),oldKey=this.attempts.get(scope);
    let observation=await this.readFreshObservation(version,status);
    if(!observation||!["submitting","submission_unknown"].includes(observation.status)){
      // Lost response with no intent found retains the original key. A completed
      // terminal observation can get a new key only on this explicit action.
      const key=observation||!oldKey?`svpkg-fresh-${globalThis.crypto.randomUUID()}`:oldKey;
      this.attempts.set(scope,key);
      observation=this.assertObservation(version,status.import_id,await this.packages.createObservation(status.import_id,{confirm_provider:true,method:"r2t2",version_id:version.version_id,idempotency_key:key}),"r2t2");
    }
    if(observation.status==="completed")await this.revalidate(status.import_id,version.version_id);
    const [current,review,observations]=await Promise.all([this.status(version.song_id,version.version_id),this.readCurrentReview(version,status),this.listFreshObservations(version,status)]);
    return {observation,observations,status:current,...review};
  }
}
