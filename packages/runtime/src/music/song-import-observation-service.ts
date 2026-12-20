import { PlatformError, SongVersionFreshObservationInput, SongVersionFreshObservation, R2T2TranscriptionResponse,NativeAudioReview } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { SongVersionPackageService } from "./song-version-package-service.ts";
import { rejectRetiredMusicVersion } from './generation-retirement.ts';
import { importedHistory } from "./song-import-history.ts";

const active=new Set<string>(),now=()=>new Date().toISOString();
function fail(message:string):never{throw new PlatformError("GRAPH_CONFLICT",message,"显式授权新观察；原音乐Job和所有历史回执保留，未知提交不得重发。",409);}
type ObservationRow={observation_id:string;import_id:string;request_sha256:string;request_json:string;child_request_id:string;receipt_json:string};
/** One durable intent, one explicit provider call. GET/import/mount do not submit. */
export class SongImportObservationService {
 constructor(private readonly runtime:RuntimeService){}
 private get db(){return this.runtime.getStore().db;}
 private row(importId:string,id:string):ObservationRow{
  const row=this.db.prepare("SELECT * FROM song_version_import_observations WHERE import_id=? AND observation_id=?").get(importId,id) as ObservationRow|undefined;
  if(!row)throw new PlatformError("TASK_NOT_FOUND","恢复后的新观察回执不存在","使用实际import_id与observation_id。",404);return row;
 }
 private save(row:ObservationRow,receipt:SongVersionFreshObservation){receipt.updated_at=now();this.db.prepare("UPDATE song_version_import_observations SET receipt_json=? WHERE observation_id=?").run(JSON.stringify(receipt),row.observation_id);return SongVersionFreshObservation.parse(receipt);}
 find(importId:string,key:string){const row=this.db.prepare("SELECT observation_id FROM song_version_import_observations WHERE import_id=? AND idempotency_key=?").get(importId,key);if(!row)throw new PlatformError("TASK_NOT_FOUND","观察授权键没有持久回执","保留授权键，核对原请求；不要自动换键重发。",404);return this.get(importId,String(row.observation_id));}
 list(importId:string,versionId:string){new SongVersionPackageService(this.runtime).boundVersion(importId,versionId);return{observations:this.db.prepare("SELECT observation_id FROM song_version_import_observations WHERE import_id=? AND json_extract(receipt_json,'$.version_id')=? ORDER BY rowid DESC").all(importId,versionId).map(row=>this.get(importId,String(row.observation_id)))};}
 get(importId:string,id:string):SongVersionFreshObservation{
  const row=this.row(importId,id),receipt=SongVersionFreshObservation.parse(JSON.parse(row.receipt_json));
  if(receipt.status!=="submitting"||active.has(id))return receipt;
  const request=JSON.parse(row.request_json);
  // Read the original child receipt after restart, never retry it or ask the provider.
  if(receipt.method==="r2t2"){
   const child=this.db.prepare("SELECT transcription_id,status,response_json,error_json FROM asr_transcriptions WHERE project_id=? AND request_id=?").get(request.project_id,row.child_request_id);
   if(child&&importedHistory(this.runtime,"asr_transcriptions",String(child.transcription_id)))fail("新观察不得引用导入ASR回执");
   if(child)receipt.child_observation_id=String(child.transcription_id);
   if(child?.status==="succeeded"&&child.response_json){receipt.asr_transcription=R2T2TranscriptionResponse.parse(JSON.parse(String(child.response_json)));receipt.status="completed";}
   else{receipt.status=child?.status==="failed"?"failed":"submission_unknown";receipt.error_code=child?.status==="failed"?"asr_failed":"restart_after_observation_intent";}
  }else{
   const child=this.db.prepare("SELECT review_id,receipt_json FROM native_audio_reviews WHERE version_id=? AND idempotency_key=?").get(receipt.version_id,row.child_request_id);
   if(child){if(importedHistory(this.runtime,"native_audio_reviews",String(child.review_id)))fail("新观察不得引用导入Native回执");receipt.child_observation_id=String(child.review_id);receipt.native_review=NativeAudioReview.parse(JSON.parse(String(child.receipt_json)));receipt.status=receipt.native_review.status==="submission_unknown"?"submission_unknown":receipt.native_review.status==="failed"?"failed":receipt.native_review.status==="submitting"?"submission_unknown":"completed";}
   else{receipt.status="submission_unknown";receipt.error_code="restart_after_observation_intent";}
  }
  return SongVersionFreshObservation.parse(receipt);
 }
 /** A fresh observation could only be made of a restored T8 / YuE2 music Job version; that route was deleted (2026-11-07). An existing
  *  observation is still read back by its key; nothing new is submitted. */
 async create(importId:string,raw:SongVersionFreshObservationInput):Promise<SongVersionFreshObservation>{
  const input=SongVersionFreshObservationInput.parse(raw),packages=new SongVersionPackageService(this.runtime);packages.get(importId);packages.boundVersion(importId,input.version_id);
  const prior=this.db.prepare("SELECT observation_id FROM song_version_import_observations WHERE import_id=? AND idempotency_key=?").get(importId,input.idempotency_key);
  if(prior)return this.get(importId,String(prior.observation_id));
  return rejectRetiredMusicVersion();
 }
}
