/** Local operator file only; no HTTP installation or caller-controlled tools. */
import {existsSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isAbsolute,join,relative,sep} from 'node:path';
import {validateLyricsDisputePolicyV2} from '../music/lyrics-dispute-review-v2-policy.ts';
import type {LyricsDisputePolicyV2} from '@acp/contract/music';
export interface LyricsDisputeOperatorV2{policies:LyricsDisputePolicyV2[];ffmpeg:{path:string;sha256:string};}
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function loadLyricsDisputeReviewV2Operator(dataDir:string):LyricsDisputeOperatorV2|null{
 const path=join(dataDir,'lyrics-dispute-review-v2-operator.json');if(!existsSync(path))return null;
 const root=realpathSync(dataDir),file=realpathSync(path),rel=relative(root,file);if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(file).isFile()||statSync(file).size>65536)throw Error('Invalid dispute v2 operator path');
 const raw=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(readFileSync(file)));
 if(!raw||Object.keys(raw).sort().join(',')!=='ffmpeg,policies,schema'||raw.schema!=='acp-lyrics-dispute-operator-v2'||!Array.isArray(raw.policies)||raw.policies.length>8)throw Error('Invalid dispute v2 operator');
 const tool=raw.ffmpeg;if(!tool||Object.keys(tool).sort().join(',')!=='path,sha256'||!isAbsolute(tool.path)||!(/^[a-f0-9]{64}$/).test(tool.sha256))throw Error('Invalid dispute v2 ffmpeg pin');
 const actual=realpathSync(tool.path);if(!statSync(actual).isFile()||sha(readFileSync(actual))!==tool.sha256)throw Error('Dispute v2 ffmpeg pin drift');
 const policies=raw.policies.map(validateLyricsDisputePolicyV2);if(new Set(policies.map((p:LyricsDisputePolicyV2)=>p.policy_id)).size!==policies.length)throw Error('Duplicate dispute v2 policy');
 return{policies,ffmpeg:{path:actual,sha256:tool.sha256}};
}
