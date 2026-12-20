/** Revalidate an existing full instrumental listening response. No model calls.
 * Vocal phrase placeholders are inapplicable on an explicitly isolated instrumental. */
import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';import {resolve,join} from 'node:path';
import {verifyNativeAudioReceiptBundle,parseLocalOmpJsonl,readMusicReviewJSON,validateCreationListeningChecks,parseMusicReviewV2} from '@acp/runtime/music-tools';
import {validateReviewTextBinding} from '@acp/runtime/song-evaluation';
import { musicRubricReviewsLyrics } from '@acp/contract/music';

export function auditInstrumentalStem(root:string,input:any){
 assert(input&&Object.keys(input).length===1&&/^[a-zA-Z0-9_-]+$/.test(input.review_id));root=resolve(root);
 const read=(p:string)=>JSON.parse(readFileSync(p,'utf8')),hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex'),manifestPath=join(root,'manifest.json'),manifest=read(manifestPath),map=read(join(root,'listening-map.private.json')),dir=join(root,'reviews',input.review_id),intent=read(join(dir,'intent.json')),session=read(join(dir,'session.json'));
 assert(manifest.tracks.length===1&&manifest.tracks[0].brief.kind==='instrumental'&&manifest.tracks[0].role==='candidate'&&manifest.tracks[0].lyrics==='');
 assert(map.manifest_sha256===hash(readFileSync(manifestPath))&&intent.manifest_sha256===map.manifest_sha256&&intent.items.length===1);
 const source=manifest.tracks[0],mapped=map.items[0];assert(hash(readFileSync(source.path))===source.sha256&&mapped.original_sha256===source.sha256&&hash(readFileSync(mapped.path))===mapped.sha256);
 const sepRef=manifest.provenance.find((p:any)=>p.path.endsWith('stem-separation-receipt.json'));assert(sepRef&&hash(readFileSync(sepRef.path))===sepRef.sha256&&read(sepRef.path).outputs.instrumental_24bit.sha256===source.sha256);
 const prompt=readFileSync(join(dir,'prompt.txt'),'utf8'),reply=readFileSync(join(dir,'reply.txt'),'utf8'),{receipt,fullPrompt}=validateReviewTextBinding(intent,session,prompt,reply),original=read(join(dir,'wire',hash(intent.session_id)+'.json'));
 assert.deepEqual(receipt,original);assert(verifyNativeAudioReceiptBundle(receipt,receipt.audio_observations));assert.equal(parseLocalOmpJsonl(receipt.stdout_jsonl,receipt.provider,receipt.model,fullPrompt,receipt.audio_observations,receipt.api).reply,reply);
 assert(receipt.audio_observations.length===1&&receipt.audio_observations[0].source_sha256===mapped.sha256);
 const raw=readMusicReviewJSON(reply).value,track=raw.tracks[0],rubricPath=join(root,'quality-plan-v2.json');assert(raw.rubric_sha256===intent.rubric_sha256&&hash(readFileSync(rubricPath))===intent.rubric_sha256);
 // v2-v6 transcribed lyrics and scored lyric continuity: an instrumental must show an empty transcript and no continuity score.
 // v7 reviews no lyrics at all (no heard_lyrics, no lyric_continuity); a transcript, if one was volunteered, must still be empty.
 const lyricReview=musicRubricReviewsLyrics(raw.rubric_version);
 assert(track.label===mapped.label&&track.state==='observed'&&(lyricReview?track.heard_lyrics==='':(track.heard_lyrics??'')===''));
 if(lyricReview)assert(['not_applicable','cannot_judge'].includes(track.dimensions.lyric_continuity.state));
 assert((track.phrase_audit??[]).every((r:any)=>r.heard_text===''&&r.continuous_groups.length===0&&r.breaks.length===0&&r.breath_evidence!=='audible_inhale'));
 // Validate the original scores and all 43 checks; omit only non-observations
 // from the generic *vocal* phrase schema. The original reply is not repaired.
 const validated=parseMusicReviewV2(JSON.stringify({...raw,tracks:[{...track,phrase_audit:[]}]}),[mapped.label],{[mapped.label]:mapped.duration_sec},intent.mode);
 let end=0;for(const w of [...track.coverage].sort((a,b)=>a[0]-b[0])){assert(w[0]<=end+0.1&&w[1]>w[0]&&w[1]<=mapped.duration_sec+0.1);end=Math.max(end,w[1]);}assert(end>=mapped.duration_sec-0.1);
 validateCreationListeningChecks(track,mapped.duration_sec,read(rubricPath).creation_dimensions??undefined,intent.mode);
 const report={schema:'isolated-instrumental-stem-listening-audit-v1',scope:'complete_isolated_instrumental_original_response_only',source_sha256:source.sha256,listening_sha256:mapped.sha256,original_reply_sha256:hash(reply),session_sha256:hash(readFileSync(join(dir,'session.json'))),full_audio_wire_verified:true,original_scores_unchanged:true,syntax_normalizations:'syntax_normalizations' in validated?validated.syntax_normalizations:[],vocal_phrase_placeholders:'not_applicable_to_instrumental_not_fabricated_as_phrases',generic_review_error_retained:true,observation:raw,calibrated:false,human_acceptance:false,new_model_calls:0};
 const out=join(root,'instrumental-stem-listening-audit.json');writeFileSync(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});return{path:out,sha256:hash(readFileSync(out)),full_audio_wire_verified:true,original_scores_unchanged:true,new_model_calls:0};
}
