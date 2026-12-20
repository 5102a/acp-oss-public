import * as Contract from '@acp/contract';
import { z } from 'zod';
import { SopOperatorOperation, SopStageOperation, SopVideoPlanOperation } from './operations.ts';
import { BatchSubmitInput } from './tasks/batch-command.ts';
import { skeletonOf } from './schema-example.ts';
// The contract namespace has thousands of exports: spreading it on every call (the help checks call this ~800 times) intermittently crashed Node itself
// ("v8::FromJust Maybe value is Nothing" / segmentation fault inside the spread). The set of exports does not change while the process runs, so it is built once.
let allSchemas:Record<string,unknown>|undefined;
function schemaTable():Record<string,unknown>{
  return allSchemas??={...Contract,SopOperatorOperation,SopStageOperation,SopVideoPlanOperation,BatchSubmitInput} as Record<string,unknown>;
}
export function commandSchema(name:string|undefined):z.ZodTypeAny|undefined {
  if(!name)return undefined;
  const value=schemaTable()[name];return value instanceof z.ZodType?value:undefined;
}
export function runSchemaCommand(sub:string|undefined,name:string|undefined,flags:Record<string,string|boolean>={}):unknown{
  const schemas=Object.fromEntries(Object.entries(schemaTable()).filter(([,v])=>v instanceof z.ZodType));
  if(sub==='list')return {schemas:Object.keys(schemas).sort()};
  if((sub!=='get'&&sub!=='example')||!name||!schemas[name])throw new Contract.PlatformError('VALIDATION_FAILED','需要已导出的契约名称','acp schema list；acp schema get R2T2TranscriptionRequest；acp schema example R2T2TranscriptionRequest',400);
  const document=Contract.exportJsonSchema(schemas[name] as z.ZodTypeAny,{name}) as Record<string,unknown>;
  if(sub==='get')return document;
  // example: a JSON skeleton (required fields with type placeholders); a union contract takes the branch named by --branch (default 0).
  const branch=flags.branch===undefined?undefined:Number(flags.branch);
  const skeleton=skeletonOf(document,{optional:flags.optional===true,branch});
  if(skeleton.branches>1)process.stderr.write(JSON.stringify({contract:name,branches:skeleton.branches,branch:skeleton.branch,hint:'联合契约：--branch <n> 取其它分支'})+String.fromCharCode(10));
  return skeleton.value;
}
