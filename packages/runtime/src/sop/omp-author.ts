import {createHash} from "node:crypto";
import type {AgentSession} from "@acp/contract";
import {parseLocalOmpJsonl,verifyNativeAudioReceiptBundle,verifyNativeMediaReceiptBundle,verifyNativeMediaReceiptBundleV2,verifyNativeMediaReceiptBundleV3} from "@acp/adapter-agent-omp";
export function verifyNativeOmpAuthorReceipt(session:AgentSession,providerId:string):boolean {
  try {
    const assistant=session.messages.find(m=>m.role==='assistant'&&m.metadata.provider_request_id===providerId);if(!assistant||assistant.metadata.adapter!=='omp_native_cli'||session.execution_mode!=='real_model')return false;
    const receipt=assistant.metadata.local_omp_process_receipt as Record<string,any>|undefined;
    if(!receipt||receipt.schema!=='local-omp-process-receipt-v1'||receipt.status!=='verified'||receipt.exit_code!==0||receipt.session_id!==session.session_id||receipt.project_id!==session.project_id||typeof receipt.stdout_jsonl!=='string'||createHash('sha256').update(receipt.stdout_jsonl).digest('hex')!==receipt.stdout_sha256)return false;
    const events=receipt.stdout_jsonl.trim().split(/\r?\n/).filter(Boolean).map((l:string)=>JSON.parse(l));const actualUser=events.find(e=>e.type==='message_end'&&e.message?.role==='user')?.message;const prompt=actualUser?.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('\n');
    const user=session.messages.find(m=>m.role==='user');if(!user||typeof prompt!=='string')return false;
    const observations=user.metadata.attached_materials;if(observations!==undefined&&!Array.isArray(observations))return false;
    const list=(observations??[]) as Record<string,unknown>[];let original=prompt;
    const wire=receipt.native_media_wire_receipt?.request, wireSchema=wire?.schema;
    if(receipt.native_av_protocol!==undefined&&!['native-av-v2','native-av-v3'].includes(receipt.native_av_protocol))return false;
    if(list.some(o=>o.native_image_wire_observation)||wire?.images!==undefined||['acp-omp-native-media-wire-v2','acp-omp-native-media-wire-v3'].includes(wireSchema)){
      if(!((wireSchema==='acp-omp-native-media-wire-v2'&&receipt.native_av_protocol==='native-av-v2')||(wireSchema==='acp-omp-native-media-wire-v3'&&receipt.native_av_protocol==='native-av-v3')))return false;
    }
    const imageList=list.filter(o=>String(o.mime).startsWith('image/'));
    const appendix='\n'+imageList.map(o=>`<file name="${o.native_file_path}"></file>\n`).join('');if(imageList.length&&original.endsWith(appendix))original=original.slice(0,-appendix.length);
    if(!original.endsWith(user.content)||createHash('sha256').update(original).digest('hex')!==receipt.stdin_sha256)return false;
    if(list.some(o=>o.native_observation)&&JSON.stringify(receipt.image_observations)!==JSON.stringify(imageList))return false;
    if(receipt.native_av_protocol==='native-av-v3'){if(!verifyNativeMediaReceiptBundleV3(receipt,list))return false;}
    else if(receipt.native_av_protocol==='native-av-v2'){if(!verifyNativeMediaReceiptBundleV2(receipt,list))return false;}
    else if(list.some(o=>o.representation==='whole_video')){if(!verifyNativeMediaReceiptBundle(receipt,list))return false;}
    else if(list.some(o=>o.representation==='native_full_audio')&&!verifyNativeAudioReceiptBundle(receipt,list))return false;
    const parsed=parseLocalOmpJsonl(receipt.stdout_jsonl,receipt.provider,receipt.model,original,list,receipt.api);
    const actualId=parsed.message.responseId||`local-omp-turn:${receipt.process_id}:${receipt.stdout_sha256}`;
    return actualId===providerId && parsed.reply===assistant.content && parsed.message.provider===assistant.metadata.provider && parsed.message.model===assistant.metadata.model;
  } catch {return false;}
}
