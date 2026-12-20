import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareNativeVideo} from '@acp/adapter-agent-omp';

/**
 * Source facts the Runtime measures from the exact candidate bytes BEFORE any model call (ffprobe with a full frame count and a full decode, the same routine
 * that produces the OMP native-video proof). Both reviewers get these facts in their prompt, the gateway proof copies them, and the OMP proof must equal them.
 */
export type NativeAVMeasuredFacts={material_id:string;source_sha256:string;width:number;height:number;frames:number;duration_sec:number;source_fps:number;has_audio:true;audio_sample_rate:number;audio_channels:number};
export type NativeAVMeasure=(bytes:Buffer,materialId:string)=>NativeAVMeasuredFacts;
export const NATIVE_AV_FACT_KEYS=['width','height','frames','duration_sec','source_fps','has_audio','audio_sample_rate','audio_channels'] as const;

/** Real measurement: write the candidate into a private temp dir, run the shared probe + full decode, always remove the dir. Throws on a non-MP4, an undecodable file or a file without an audio track. */
export const measureNativeAVVideo:NativeAVMeasure=(bytes,materialId)=>{
  const dir=mkdtempSync(join(tmpdir(),'acp-native-av-facts-'));
  try{
    const item=prepareNativeVideo(bytes,materialId,dir,0);
    if(!item.has_audio||item.audio_sample_rate===null||item.audio_channels===null)throw Error('NATIVE_AV_CANDIDATE_HAS_NO_AUDIO_TRACK');
    return{material_id:materialId,source_sha256:createHash('sha256').update(bytes).digest('hex'),width:item.width,height:item.height,frames:item.frames,duration_sec:item.duration_sec,source_fps:item.source_fps,has_audio:true,audio_sample_rate:item.audio_sample_rate,audio_channels:item.audio_channels};
  }finally{rmSync(dir,{recursive:true,force:true});}
};
