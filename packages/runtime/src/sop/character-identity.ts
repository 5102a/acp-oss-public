import type{SopCloudPlan}from'@acp/contract';
import{ProductionVisualStyle,StructuredProductionBible}from'@acp/contract';
import{createHash}from'node:crypto';
import{snapshotHash}from'../execution/json-snapshot.ts';
type Task=SopCloudPlan['tasks'][number];
type Parent={bytes:Buffer;ref:{sha256:string}};
/** The generic two-hander storyboard projection (sop-s1-three-ref has one text port) writes the style and the action into the same port: its storyboard contract owns the style port.
 * The producer then projects the style inside the storyboard projection instead of on its own, and the style binding of that port is the P1 source of the storyboard contract. */
export function storyboardOwnsStylePort(task:Task):boolean{return task.storyboard_contract?.projection==='generic-two-hander-v1'&&task.style_contract?.port===task.storyboard_contract.port;}
/** Whole-profile deterministic admission. Every task is checked before the
 * worker enters the first provider, not lazily after an earlier paid task. */
export function preflightVisualCloudPlan(stage:string,plan:SopCloudPlan,parents:{baseline:Parent;script?:Parent}):void{
 if(!['A1','S1'].includes(stage))return;
 const baseline=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(parents.baseline.bytes));
 if(createHash('sha256').update(parents.baseline.bytes).digest('hex')!==parents.baseline.ref.sha256)throw Error('SOP_VISUAL_PREFLIGHT_BASELINE_SHA');
 for(const task of plan.tasks){
  const roles=stage==='A1'?['character','scene','prop','voice']:['storyboard'];if(task.expected_outputs.some(o=>!roles.includes(o.role)||(o.role==='voice'?!o.mime.startsWith('audio/'):!['image/png','image/jpeg','image/webp'].includes(o.mime))))throw Error('SOP_VISUAL_PREFLIGHT_OUTPUT_ROLE_OR_MIME_INVALID');
  const image=task.expected_outputs.some(o=>o.mime.startsWith('image/'));if(!image)continue;
  const c=task.style_contract;if(!c)throw Error('SOP_ALL_IMAGE_STYLE_CONTRACT_REQUIRED');
  // A composite storyboard projection owns the style port: the port is bound to its P1 source and the style is projected inside it (from the same baseline bytes).
  const binding=task.input_bindings.find(b=>b.port===c.port);if(!binding||(!storyboardOwnsStylePort(task)&&snapshotHash(binding.source)!==snapshotHash(c.source)))throw Error('SOP_VISUAL_PREFLIGHT_STYLE_BINDING');
  if(c.projection!=='structured-style-v2'&&c.source_sha256!==parents.baseline.ref.sha256)throw Error('SOP_LEGACY_STYLE_EXPLICIT_PARENT_SHA_REQUIRED');
  if(c.projection==='structured-style-v2'&&c.role_policy!=='asset-role-v1')throw Error('SOP_STRUCTURED_STYLE_ASSET_ROLE_POLICY_REQUIRED');
  const raw=c.projection==='structured-style-v2'?JSON.stringify(baseline.production_bible.visual_style):baseline.production_bible.style;projectA1VisualStyle(task,parents.baseline.bytes,raw);
  if(stage==='A1'&&task.expected_outputs.some(o=>o.role==='character')){
   const i=task.identity_contract;if(!i)throw Error('SOP_A1_CHARACTER_IDENTITY_CONTRACT_REQUIRED');
   const legacy=i.source.stage==='T1'||i.source.pointer.endsWith('/voice_instruct');const parent=i.source.stage==='T1'?parents.script:parents.baseline;
   if(!parent||createHash('sha256').update(parent.bytes).digest('hex')!==parent.ref.sha256||legacy&&i.source_sha256!==parent.ref.sha256)throw Error('SOP_LEGACY_IDENTITY_EXPLICIT_PARENT_SHA_REQUIRED');
   buildA1CharacterIdentityPrompt(task,parents.baseline.bytes,raw,parents.script?.bytes);
  }
 }
}
/** Identity is read from an exact accepted Bible field, never inferred from a
 * character name, voice ID, model description or generated image. */
export function parseExplicitCharacterGender(value:unknown):'female'|'male'|'nonbinary'{
 if(typeof value!=='string'||!value.trim())throw Error('SOP_CHARACTER_GENDER_SOURCE_MISSING');
 if(value==='female'||value==='male'||value==='nonbinary')return value;
 const female=/(?:成年女子|成年女性|年轻女性|女性|女声|少女|女人|\bfemale\b|\bwoman\b|\bgirl\b)/iu.test(value);
 const male=/(?:成年男子|成年男性|年轻男性|男性|男声|少年|男人|\bmale\b|\bman\b|\bboy\b)/iu.test(value);
 if(female===male)throw Error('SOP_CHARACTER_GENDER_SOURCE_AMBIGUOUS');return female?'female':'male';
}
export function extractCanonicalVisualStyle(style:unknown):string{
 if(typeof style!=='string'||!style.includes('3D半写实游戏CG')||!style.includes('半厚涂')||!style.includes('古装'))throw Error('SOP_CHARACTER_STYLE_PROJECTION_UNSUPPORTED');
 return 'Ancient Chinese costume; 3D semi-realistic game CGI with painterly brushwork; realistic cloth and skin, volumetric lighting; cold blue and warm amber palette.';
}
function assetRolePurpose(task:Task):{role:string;purpose:string}{
 const roles=[...new Set(task.expected_outputs.map(o=>o.role))];if(roles.length!==1)throw Error('SOP_VISUAL_STYLE_ASSET_ROLE_AMBIGUOUS');const role=roles[0]!;
 const purpose:Record<string,string>={character:'Single-character identity asset with isolated full-body presentation.',scene:'Unoccupied architecture. Present one coherent static location.',prop:'Still-life single complete isolated object, presented as a standalone asset on the specified plain background.',storyboard:'One continuous-shot storyboard panel using the separately bound identity and environment references.'};
 if(!purpose[role])throw Error('SOP_VISUAL_STYLE_ASSET_ROLE_UNSUPPORTED');return{role,purpose:purpose[role]!};
}
export function projectA1VisualStyle(task:Task,baselineBytes:Buffer,rawStyle:string):{prompt:string;style_sha256:string}{
 const c=task.style_contract;if(!c)throw Error('SOP_A1_VISUAL_STYLE_CONTRACT_REQUIRED');const baseline=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(baselineBytes));
 if(c.source_sha256&&c.source_sha256!==createHash('sha256').update(baselineBytes).digest('hex'))throw Error('SOP_VISUAL_STYLE_PARENT_SHA_MISMATCH');
 if(c.projection==='structured-style-v2'){
  if(c.source.pointer!=='/production_bible/visual_style')throw Error('SOP_STRUCTURED_STYLE_POINTER_REQUIRED');const style=ProductionVisualStyle.parse(baseline?.production_bible?.visual_style);if(snapshotHash(JSON.parse(rawStyle))!==snapshotHash(style))throw Error('SOP_CHARACTER_STYLE_SOURCE_MISMATCH');
  const role=c.role_policy?assetRolePurpose(task):null;
  return{prompt:`Visual style only: ${JSON.stringify(style)}. Preserve this medium, rendering, era, surface and palette; do not add story panels or narrative from the Bible.${role?` Asset purpose: ${role.purpose}`:''}`,style_sha256:snapshotHash({contract:c,source_style:style,...(role?{asset_role:role.role}:{})})};
 }
 if(c.projection==='visual-style-only-v2'){
  if(c.source.pointer!=='/production_bible/style'||rawStyle!==baseline?.production_bible?.style||!c.source_sha256)throw Error('SOP_LEGACY_STYLE_EXPLICIT_PARENT_SHA_REQUIRED');
  // The v1 function is called only to verify the explicitly supported legacy
  // source vocabulary; its costume/skin prompt is never sent for scene/prop.
  extractCanonicalVisualStyle(rawStyle);const role=assetRolePurpose(task);
  const materials=role.role==='scene'?'realistic stone, wood and snow surfaces':role.role==='prop'?'realistic paper and wax surfaces':'realistic surface materials';
  const medium=role.role==='character'?extractCanonicalVisualStyle(rawStyle):`Historical Chinese era; 3D semi-realistic game CGI with painterly brushwork; ${materials}, volumetric lighting; cold blue and warm amber palette.`;
  return{prompt:`${medium} Asset purpose: ${role.purpose}`,style_sha256:snapshotHash({contract:c,source_style:rawStyle,asset_role:role.role})};
 }
 if(c.source.pointer!=='/production_bible/style'||rawStyle!==baseline?.production_bible?.style)throw Error('SOP_CHARACTER_STYLE_SOURCE_MISMATCH');return{prompt:extractCanonicalVisualStyle(rawStyle),style_sha256:snapshotHash({contract:c,source_style:rawStyle})};
}
export function buildA1CharacterIdentityPrompt(task:Task,baselineBytes:Buffer,rawPrompt:string,scriptBytes?:Buffer):{prompt:string;identity_sha256:string}{
 const c=task.identity_contract;if(!c||!task.expected_outputs.length||task.expected_outputs.some(o=>o.role!=='character'||o.logical_id!==c.logical_id))throw Error('SOP_A1_CHARACTER_IDENTITY_CONTRACT_REQUIRED');
 const baseline=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(baselineBytes));
 const characters=baseline?.production_bible?.characters;if(!Array.isArray(characters)||characters.filter(x=>x?.name===c.logical_id).length!==1)throw Error('SOP_CHARACTER_IDENTITY_NAME_NOT_UNIQUE');
 let sourceValue:string;let structuredIdentity:unknown;
 if(c.source.stage==='T1'){
  if(c.source_sha256&&createHash('sha256').update(scriptBytes??Buffer.alloc(0)).digest('hex')!==c.source_sha256)throw Error('SOP_CHARACTER_IDENTITY_PARENT_SHA_MISMATCH');
  if(!scriptBytes)throw Error('SOP_CHARACTER_SCRIPT_SOURCE_MISSING');const lines=new TextDecoder('utf8',{fatal:true}).decode(scriptBytes).split(/\r?\n/),tag=`  - **Logical ID:** \`${c.logical_id}\``;const matches=lines.map((line,i)=>line===tag?i:-1).filter(i=>i>=0);if(matches.length!==1)throw Error('SOP_CHARACTER_SCRIPT_REGISTRY_AMBIGUOUS');const state=lines[matches[0]!+1];const parsed=/^  - \*\*State ID:\*\* `([^`]+)` \((.+)\)$/.exec(state??'');if(!parsed||task.expected_outputs.some(o=>o.state_id!==parsed[1]))throw Error('SOP_CHARACTER_SCRIPT_STATE_MISMATCH');sourceValue=parsed[2]!;
 }else{if(c.source_sha256&&createHash('sha256').update(baselineBytes).digest('hex')!==c.source_sha256)throw Error('SOP_CHARACTER_IDENTITY_PARENT_SHA_MISMATCH');const match=/^\/production_bible\/characters\/(\d+)\/(voice_instruct|gender)$/.exec(c.source.pointer);if(!match)throw Error('SOP_CHARACTER_IDENTITY_POINTER_INVALID');const character=characters[Number(match[1])];if(character?.name!==c.logical_id)throw Error('SOP_CHARACTER_IDENTITY_NAME_MISMATCH');sourceValue=character[match[2]!];if(match[2]==='gender'){const bible=StructuredProductionBible.parse(baseline.production_bible),actor=bible.characters[Number(match[1])]!;if(new Set(task.expected_outputs.map(o=>o.state_id)).size!==1||task.expected_outputs.some(o=>!actor.visual_states!.some(s=>s.state_id===o.state_id)))throw Error('SOP_CHARACTER_VISUAL_STATE_MISSING');structuredIdentity={name:actor.name,gender:actor.gender,age_years:actor.age_years,visual_state:actor.visual_states!.find(s=>s.state_id===task.expected_outputs[0]!.state_id)};}}
 const gender=parseExplicitCharacterGender(sourceValue);if(gender!==c.expected_gender)throw Error('SOP_CHARACTER_GENDER_CONTRACT_CONFLICT');
 let effectivePrompt=rawPrompt;
 if(task.style_contract){if(task.style_contract.port!==c.prompt_port)throw Error('SOP_CHARACTER_STYLE_SOURCE_MISMATCH');effectivePrompt=projectA1VisualStyle(task,baselineBytes,rawPrompt).prompt;}
 const scope=c.scope_parameter?(task.workflow_node.params.instance_overrides as Record<string,unknown>|undefined)?.[c.scope_parameter]:undefined;
 if(c.scope_parameter&&(typeof scope!=='string'||!scope.trim()))throw Error('SOP_CHARACTER_ASSET_SCOPE_MISSING');
 const description=effectivePrompt+'\n'+(scope??'');
 if(!rawPrompt.trim()||rawPrompt.includes('ACP_CHARACTER_IDENTITY'))throw Error('SOP_CHARACTER_PROMPT_EMPTY_OR_RESERVED_MARKER');
 if(characters.some(x=>x?.name!==c.logical_id&&typeof x?.name==='string'&&x.name&&description.includes(x.name)))throw Error('SOP_CHARACTER_PROMPT_FOREIGN_CHARACTER');
 // This detects explicit contradictions, not appearance, and never declares
 // a generated image's gender accepted. Media review remains mandatory.
 const opposite=gender==='female'?/(?:男性|男声|男人|男孩|少年|\bmale\b|\bman\b|\bboy\b)/iu:/(?:女性|女声|女人|女孩|少女|\bfemale\b|\bwoman\b|\bgirl\b)/iu;
 if(gender!=='nonbinary'&&opposite.test(description))throw Error('SOP_CHARACTER_PROMPT_GENDER_CONFLICT');
 const identity_sha256=snapshotHash({contract:c,style_contract:task.style_contract??null,character_name:c.logical_id,gender,source_value:sourceValue,raw_prompt:rawPrompt,scope:scope??null,...(structuredIdentity?{structured_identity:structuredIdentity}:{})});
 const prompt=`ACP_CHARACTER_IDENTITY: ${JSON.stringify(structuredIdentity??{name:c.logical_id,gender})}\nGenerate exactly one ${gender} character; preserve the locked character identity.\n${effectivePrompt}`;
 return{prompt,identity_sha256};
}
