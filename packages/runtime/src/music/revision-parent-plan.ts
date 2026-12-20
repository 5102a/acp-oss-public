import {createHash} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {inspectMusicBundle} from '@acp/adapter-comfyui';

const crcTable=Array.from({length:256},(_,i)=>{let v=i;for(let n=0;n<8;n++)v=(v&1)?0xedb88320^(v>>>1):v>>>1;return v>>>0;});
const crc32=(b:Buffer)=>{let v=0xffffffff;for(const x of b)v=crcTable[(v^x)&255]!^(v>>>8);return(v^0xffffffff)>>>0;};
function bad(message:string):never{throw new Error(`计划包不是受限的平铺ZIP：${message}`);}

/** The members of a historical plan bundle made by a deleted music route (T8 plan, normal YuE2; the routes were deleted 2026-11-07, their
 * strict per-route parsers with them). Read only, to archive an ancestor version's original score (`score.abc`): a bounded ZIP of at most 32
 * regular, unencrypted, stored or deflated files, optionally under one shared folder, with matching local/central records and CRC. The caller
 * has already matched the bundle bytes to the registered material SHA; nothing here extracts to disk. */
function readHistoricalPlanZip(raw:Buffer){
 if(raw.length<22||raw.length>64*1024*1024)bad('大小越界');
 const end=raw.length-22;
 if(raw.readUInt32LE(end)!==0x06054b50||raw.readUInt16LE(end+20)!==0||raw.readUInt16LE(end+4)!==0||raw.readUInt16LE(end+6)!==0)bad('文件尾');
 const count=raw.readUInt16LE(end+10),centralSize=raw.readUInt32LE(end+12),central=raw.readUInt32LE(end+16);
 if(!count||count>32||count!==raw.readUInt16LE(end+8)||central+centralSize!==end)bad('中央目录');
 const named:Array<[string,Buffer]>=[];let cursor=central,total=0;
 for(let n=0;n<count;n++){
  if(cursor+46>end||raw.readUInt32LE(cursor)!==0x02014b50)bad('中央目录截断');
  const flags=raw.readUInt16LE(cursor+8),method=raw.readUInt16LE(cursor+10),crc=raw.readUInt32LE(cursor+16),compressed=raw.readUInt32LE(cursor+20),size=raw.readUInt32LE(cursor+24);
  const nameLen=raw.readUInt16LE(cursor+28),extraLen=raw.readUInt16LE(cursor+30),commentLen=raw.readUInt16LE(cursor+32),attributes=raw.readUInt32LE(cursor+38),local=raw.readUInt32LE(cursor+42);
  if(![0,0x800].includes(flags)||![0,8].includes(method)||raw.readUInt16LE(cursor+34)!==0||(attributes>>>16&0o170000)===0o120000||size>16*1024*1024||cursor+46+nameLen+extraLen+commentLen>end)bad('不支持的记录');
  const nameBytes=raw.subarray(cursor+46,cursor+46+nameLen),name=new TextDecoder('utf8',{fatal:true}).decode(nameBytes);
  if(!/^(?:[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)||name.split('/').some(part=>part==='.'||part==='..'))bad(`成员名 ${name}`);
  if(local+30>central||raw.readUInt32LE(local)!==0x04034b50||raw.readUInt16LE(local+6)!==flags||raw.readUInt16LE(local+8)!==method||raw.readUInt32LE(local+14)!==crc||raw.readUInt32LE(local+18)!==compressed||raw.readUInt32LE(local+22)!==size)bad('本地记录与中央目录不符');
  const localNameLen=raw.readUInt16LE(local+26),localExtraLen=raw.readUInt16LE(local+28);
  if(localNameLen!==nameLen||!raw.subarray(local+30,local+30+nameLen).equals(nameBytes))bad('本地成员名不符');
  const start=local+30+localNameLen+localExtraLen,stop=start+compressed;if(stop>central)bad('成员越界');
  const payload=raw.subarray(start,stop),bytes=method===8?inflateRawSync(payload,{maxOutputLength:16*1024*1024}):Buffer.from(payload);
  if(bytes.length!==size||crc32(bytes)!==crc)bad('成员长度或CRC不符');
  total+=bytes.length;if(total>64*1024*1024)bad('解压总量越界');
  named.push([name,bytes]);cursor+=46+nameLen+extraLen+commentLen;
 }
 if(cursor!==end)bad('中央目录有多余字节');
 const folders=new Set(named.map(([name])=>name.includes('/')?name.slice(0,name.indexOf('/')+1):''));
 if(folders.size!==1)bad('成员不在同一层');
 const prefix=[...folders][0]!,members=new Map<string,Buffer>();
 for(const [name,bytes] of named){const member=name.slice(prefix.length);if(members.has(member))bad(`成员重复 ${member}`);members.set(member,bytes);}
 return{members,zip_sha256:createHash('sha256').update(raw).digest('hex'),zip_bytes:raw.length};
}

/** A parent version's plan bundle: the YuE2 plan bundle layout first, then a historical plan ZIP of a deleted route (read only). */
export function inspectRevisionParentPlan(bytes:Buffer):{members:Map<string,Buffer>}{
 try{return inspectMusicBundle(bytes,'yue2-plan');}catch{/* not the YuE2 plan bundle layout */}
 return readHistoricalPlanZip(bytes);
}
