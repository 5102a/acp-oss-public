import {SopSegmentsDocument,SopStageProducerConfig} from '@acp/contract';
import {snapshotHash} from '../execution/json-snapshot.ts';
export const P1_CANONICALIZER='acp:p1-binding-markers:v1';
/** Only two syntax repairs; all narrative, ordering, role IDs and timing are immutable. */
export function canonicalizeP1Reply(reply:string,config:ReturnType<typeof SopStageProducerConfig.parse>){
 const trimmedReply=reply.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();
 const jsonText=trimmedReply.startsWith('{')?trimmedReply:(trimmedReply.includes('{')&&trimmedReply.lastIndexOf('}')>trimmedReply.indexOf('{')?trimmedReply.slice(trimmedReply.indexOf('{'),trimmedReply.lastIndexOf('}')+1):trimmedReply);
 const raw=JSON.parse(jsonText);if(!raw||!Array.isArray(raw.segments)||config.stage!=='P1'||!config.render_config)throw new Error('P1_RECOVERY_DOCUMENT_INVALID');
 const changes:Array<{segment_id:string;kind:string;before:string;after:string}>=[];
 for(const [index,segment]of raw.segments.entries()){
  if(!segment||typeof segment!=='object'||!Array.isArray(segment.speakers)||new Set(segment.speakers).size!==segment.speakers.length||!Array.isArray(segment.dialogue)||typeof segment.prompt!=='string')throw new Error('P1_RECOVERY_BINDING_AMBIGUOUS');
  if(config.segment_ids&&segment.id!==config.segment_ids[index]||config.segment_ids&&raw.segments.length!==config.segment_ids.length)throw new Error('SOP_MODEL_CHANGED_FROZEN_SEGMENT_SCOPE');
  if(config.segment_frames&&(typeof segment.duration_sec!=='number'||Math.abs(segment.duration_sec-config.segment_frames[index]!/config.render_config.delivery.fps)>1e-6))throw new Error('SOP_MODEL_CHANGED_FROZEN_FRAME_TIMING');
  if(Object.hasOwn(segment,'delivery')&&snapshotHash(segment.delivery)!==snapshotHash(config.render_config.delivery)||Object.hasOwn(segment,'audio_mode')&&segment.audio_mode!==config.render_config.audio_mode)throw new Error('SOP_MODEL_CHANGED_FROZEN_RENDER_CONFIG');
  const start=segment.prompt.indexOf('subject_definitions:\n'),end=segment.prompt.indexOf('\nsummary:');if(start!==0||end<0)throw new Error('P1_RECOVERY_SUBJECT_PREFIX_INVALID');
  let definitions=segment.prompt.slice(0,end);const lines=definitions.split('\n');
  const audioLines=lines.filter((l:string)=>l.startsWith('<Audio '));if(audioLines.length!==segment.speakers.length)throw new Error('P1_RECOVERY_AUDIO_BINDING_AMBIGUOUS');
  for(const [i,speaker]of segment.speakers.entries()){
   const prefix=`<Audio ${i+1}> is the voice-timbre reference for ${speaker}`;
   const matching=audioLines.filter((l:string)=>l.startsWith(prefix)&&/^\s+(?:<Subject \d+>\s+)?\(S\d+\)\.$/.test(l.slice(prefix.length)));
   if(matching.length!==1)throw new Error('P1_RECOVERY_AUDIO_BINDING_AMBIGUOUS');
   const subject=matching[0].match(/<Subject (\d+)>/);if(subject&&!matching[0].endsWith(`(S${i+1}).`)){const subjectPrefix=`<Subject ${subject[1]}> is ${speaker}`;if(lines.filter((l:string)=>l.startsWith(subjectPrefix)&&/^[\s.,;:]|^$/.test(l.slice(subjectPrefix.length))).length!==1)throw new Error('P1_RECOVERY_SUBJECT_BINDING_AMBIGUOUS');}
   const before=matching[0],after=before.replace(/\(S\d+\)\.$/,`(S${i+1}).`);
   if(before!==after){changes.push({segment_id:segment.id,kind:'audio_speaker_ordinal',before,after});definitions=definitions.replace(before,after);}
  }
  segment.prompt=definitions+segment.prompt.slice(end);
  const tags=[...segment.prompt.matchAll(/<d>([^]*?)<\/d>/g)];
  if(tags.length!==segment.dialogue.length||(segment.prompt.match(/<d>/g)?.length??0)!==tags.length)throw new Error('P1_RECOVERY_DIALOGUE_BINDING_AMBIGUOUS');
  let ordinal=0;segment.prompt=segment.prompt.replace(/<d>([^]*?)<\/d>/g,(whole:string,content:string)=>{
   const trimmed=content.trim();
   const stripped=trimmed.replace(/^\[Chinese[^\]]*\]\s*/i,'').trim();
   const unquote=(s:string)=>(s.startsWith('"')&&s.endsWith('"')||s.startsWith('“')&&s.endsWith('”'))?s.slice(1,-1).trim():s;
   const unquoted=unquote(stripped);
   const expected=(segment.dialogue[ordinal++]?.text??'').trim();
   if(stripped!==expected&&unquoted!==expected&&unquoted!==unquote(expected))throw new Error(`P1_RECOVERY_DIALOGUE_TEXT_CHANGED(${segment.id}#${ordinal}: expected=${JSON.stringify(expected.slice(0,40))} actual=${JSON.stringify(unquoted.slice(0,40))})`);
   const canonical=`<d>[Chinese] ${expected}</d>`;
   if(whole===canonical)return whole;
   changes.push({segment_id:segment.id,kind:'dialogue_language_marker',before:whole,after:canonical});return canonical;
  });
  Object.assign(segment,config.render_config);
 }
 return{document:SopSegmentsDocument.parse(raw),changes,canonicalizer:P1_CANONICALIZER};
}
