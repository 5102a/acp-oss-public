import {readFileSync,realpathSync,existsSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,relative,sep,isAbsolute} from 'node:path';
import {SopLocalAgentOperator,PlatformError,authorizationExpired} from '@acp/contract';
const reject=():never=>{throw new PlatformError('ADAPTER_UNAVAILABLE','本机Codex SOP配置未获有效授权或执行器版本已变化','使用已授权现有账号；不回退RunningHub LLM或额外付费API。',503);};
export function loadSopLocalAgent(dataRoot:string):SopLocalAgentOperator|null{
 const file=join(dataRoot,'sop/local-agent.json');if(!existsSync(file))return null;
 const actual=realpathSync(file),root=realpathSync(dataRoot),rel=relative(root,actual);
 if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(actual).isFile()||statSync(actual).size>65536)reject();
 let config:SopLocalAgentOperator;try{config=SopLocalAgentOperator.parse(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(readFileSync(actual))));}catch{reject();}
 if(authorizationExpired(config!.expires_at,Date.now())||!isAbsolute(config!.cli_path)||!isAbsolute(config!.node_path)||!isAbsolute(config!.codex_home))reject();
 try{if(createHash('sha256').update(readFileSync(config!.cli_path)).digest('hex')!==config!.cli_sha256||!statSync(config!.node_path).isFile())reject();}catch{reject();}
 return config!;
}
export function assertSopLocalAgent(dataRoot:string,projectId:string,boot:SopLocalAgentOperator|null):void{
 const current=loadSopLocalAgent(dataRoot);
 if(!boot||!current||!current.allowed_projects.includes(projectId)||JSON.stringify(current)!==JSON.stringify(boot))reject();
}
