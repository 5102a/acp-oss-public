/** Static import closure of repo TS/MJS modules, used to classify cloud source pins. Read-only.
 * Follows relative specifiers and @acp/* package entries (static, side-effect and literal dynamic
 * imports); `import type`/`export type` are not edges. A package entry's `export * from` member is
 * followed only when one of its exported value names occurs in a traversed module, so a barrel-only
 * schema that the Runtime never uses stays out of the Runtime's closure. Comments and strings are not
 * stripped: a commented-out import or name only makes a closure larger, never smaller. */
import {readFileSync,existsSync,statSync,readdirSync} from 'node:fs';
import {resolve,dirname,relative,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const ROOT=fileURLToPath(new URL('../../../../',import.meta.url));
const rel=(p:string)=>relative(ROOT,p).replaceAll('\\','/');
const isFile=(p:string)=>existsSync(p)&&statSync(p).isFile();
type Parsed={edges:Array<{target:string;star:boolean;dynamic:boolean}>;names:Set<string>;opaque:boolean;ids:string[]};
const manifest=(name:string)=>{const dir=join(ROOT,'packages',name),path=join(dir,'package.json');return isFile(path)?{dir,pkg:JSON.parse(readFileSync(path,'utf8'))}:null;};
const entryOf=(dir:string,exp:any)=>{const e=typeof exp==='string'?exp:exp?.import??exp?.default;return typeof e==='string'&&isFile(join(dir,e))?rel(join(dir,e)):null;};
function packageTarget(spec:string){
 const m=/^@acp\/([^/]+)(\/.+)?$/.exec(spec),found=m&&manifest(m[1]!);if(!found)return null;
 return entryOf(found.dir,typeof found.pkg.exports==='object'?found.pkg.exports[m![2]?'.'+m![2]:'.']:undefined)??(m![2]?null:entryOf(found.dir,found.pkg.main));
}
function target(from:string,spec:string){
 if(!spec.startsWith('.'))return packageTarget(spec);const base=resolve(ROOT,dirname(from),spec);
 for(const p of [base,base+'.ts',base.replace(/\.js$/,'.ts'),join(base,'index.ts')])if(/\.(ts|mts|mjs|js)$/.test(p)&&isFile(p))return rel(p);return null;
}
export class SourceImportGraph{
 private parsed=new Map<string,Parsed>();
 /** Package entry files (main and exports of every packages/* manifest); their `export *` members are followed lazily. */
 private entries=new Set(readdirSync(join(ROOT,'packages')).flatMap(name=>{const f=manifest(name);if(!f)return[];
  const exp=f.pkg.exports,all=[f.pkg.main,...(exp&&typeof exp==='object'?Object.values(exp):[exp])];return all.map(e=>entryOf(f.dir,e)).filter((e):e is string=>!!e);}));
 parse(file:string):Parsed{
  const hit=this.parsed.get(file);if(hit)return hit;const s=readFileSync(resolve(ROOT,file),'utf8'),edges:Parsed['edges']=[];
  const re=/\b(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  for(const m of s.matchAll(re)){if(m[2])continue;const t=target(file,(m[4]??m[5]??m[6])!);if(t)edges.push({target:t,star:m[1]==='export'&&m[3]!.trim()==='*',dynamic:m[6]!==undefined});}
  const names=new Set<string>();for(const m of s.matchAll(/\bexport\s+(?:declare\s+)?(?:const|let|var|async\s+function\*?|function\*?|class|enum)\s+([A-Za-z_$][\w$]*)/g))names.add(m[1]!);
  for(const m of s.matchAll(/\bexport\s*\{([^}]*)\}/g))for(const n of m[1]!.split(',').map(v=>v.trim()).filter(v=>v&&!v.startsWith('type ')))names.add(n.split(/\s+as\s+/).pop()!.trim());
  // A destructured or default export has names this scan cannot list: treat the module as always used.
  const r={edges,names,opaque:/\bexport\s+(?:const|let|var)\s*[[{]|\bexport\s+default\b/.test(s),ids:s.match(/[A-Za-z_$][\w$]*/g)??[]};this.parsed.set(file,r);return r;
 }
 private valueNames(file:string,seen=new Set<string>(),out=new Set<string>()){if(seen.has(file))return out;seen.add(file);const p=this.parse(file);for(const n of p.names)out.add(n);for(const e of p.edges)if(e.star)this.valueNames(e.target,seen,out);return out;}
 private opaque(file:string,seen=new Set<string>()):boolean{if(seen.has(file))return false;seen.add(file);const p=this.parse(file);return p.opaque||p.edges.some(e=>e.star&&this.opaque(e.target,seen));}
 /** Repo-relative files reachable from `roots`; `cut` removes exact [from, to] edges. With `staticOnly`, literal
  * dynamic `import()` edges are not followed: the result is what loading the roots loads eagerly. */
 closure(roots:string[],cut:ReadonlyArray<readonly [string,string]>=[],options:{staticOnly?:boolean}={}){
  const seen=new Set<string>(),queue=[...roots],pending=new Set<string>(),ids=new Set<string>();
  for(;;){
   while(queue.length){const f=queue.pop()!;if(seen.has(f))continue;seen.add(f);const p=this.parse(f),entry=this.entries.has(f);if(!entry)for(const id of p.ids)ids.add(id);
    for(const e of p.edges)if(!(options.staticOnly&&e.dynamic)&&!cut.some(([a,b])=>a===f&&b===e.target)){if(e.star&&entry)pending.add(e.target);else queue.push(e.target);}}
   const next=[...pending].filter(t=>!seen.has(t)&&(this.opaque(t)||[...this.valueNames(t)].some(n=>ids.has(n))));
   if(!next.length)return seen;for(const t of next){pending.delete(t);queue.push(t);}
  }
 }
}
