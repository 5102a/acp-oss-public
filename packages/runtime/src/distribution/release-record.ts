import {createHash,createHmac,randomBytes,timingSafeEqual,randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync} from 'node:fs';
import {dirname,join,relative,isAbsolute,sep} from 'node:path';
import {PlatformError} from '@acp/contract';
import type {Store} from '../db.ts';
import {parsedSnapshotHash,snapshotHash} from '../execution/json-snapshot.ts';

function dataRoot(store:Store){
 const db=store.db.prepare('PRAGMA database_list').all().find(r=>r.name==='main')?.file;
 if(typeof db!=='string'||!db)throw Error('persistent Runtime required');
 return dirname(db);
}
function key(root:string,create=false){
 const file=join(root,'secrets','release-evaluation-integrity.key');
 if(create&&!existsSync(file)){mkdirSync(dirname(file),{recursive:true});writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600});}
 const value=readFileSync(file);if(value.length!==32)throw Error('release integrity key is invalid');return value;
}
function signature(secret:Buffer,path:string,hash:string){return createHmac('sha256',secret).update('acp-release-record-v1\n'+path.replaceAll('\\','/').toLowerCase()+'\n'+hash).digest();}
export function saveReleaseRecord(store:Store,path:string,payload:unknown){
 mkdirSync(dirname(path),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify({payload,signature:signature(key(dataRoot(store),true),path,snapshotHash(payload)).toString('hex')},null,2),{flag:'wx'});renameSync(temp,path);
}
function invalid():never{throw new PlatformError('VALIDATION_FAILED','准出记录签名无效，不能放行','恢复Runtime原始记录或重新交付评测；不得手工改写或预写报告。',422);}
// shortcut: retain the first 256 envelope digests; revisit admission if the archive outgrows the cache.
const historyHashes=new Map<string,string>();
function envelope(path:string,history=false){
 const raw=readFileSync(path,'utf8'),row=JSON.parse(raw);
 if(Object.keys(row).length!==2||typeof row.signature!=='string'||!/^[a-f0-9]{64}$/.test(row.signature))invalid();
 // The cache only saves canonicalization. Callers still authenticate the reread envelope.
 const digest=history?createHash('sha256').update(raw).digest('hex'):null;
 let hash=digest?historyHashes.get(digest):undefined;
 if(hash===undefined){
  hash=parsedSnapshotHash(row.payload);
  if(digest&&historyHashes.size<256)historyHashes.set(digest,hash);
 }
 return {payload:row.payload,actual:Buffer.from(row.signature,'hex'),hash};
}
export function loadReleaseRecord(store:Store,path:string):any{
 const row=envelope(path);
 if(!timingSafeEqual(row.actual,signature(key(dataRoot(store)),path,row.hash)))invalid();
 return row.payload;
}

function archivedKey(root:string){
 try{
  const {origin,integrity_key}=JSON.parse(readFileSync(join(root,'secrets','release-evaluation-history.json'),'utf8'));
  if(typeof origin==='string'&&isAbsolute(origin)&&typeof integrity_key==='string'&&/^[a-f0-9]{64}$/.test(integrity_key))return {origin,key:Buffer.from(integrity_key,'hex')};
 }catch{ /* An unavailable archive never authenticates a record. */ }
 return null;
}

/** Scope the previous installation's credential to display requests for signed release records. */
export function createReleaseHistoryReader(store:Store){
 const root=dataRoot(store);
 let active:Buffer|null|undefined,archive:ReturnType<typeof archivedKey>|undefined;
 return (path:string)=>{
  const row=envelope(path,true);
  if(active===undefined){try{active=key(root);}catch{active=null;}}
  if(active&&timingSafeEqual(row.actual,signature(active,path,row.hash)))return {payload:row.payload,archived:false};
  const recordPath=relative(root,path);
  if(!recordPath.startsWith('release-evaluations'+sep))invalid();
  if(archive===undefined)archive=archivedKey(root);
  if(!archive||!timingSafeEqual(row.actual,signature(archive.key,join(archive.origin,recordPath),row.hash)))invalid();
  return {payload:row.payload,archived:true};
 };
}
