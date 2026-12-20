import{createHash}from'node:crypto';import{readFileSync}from'node:fs';import{execFileSync}from'node:child_process';import{join}from'node:path';
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
export const OMP_IMAGE_CLI_SHA='c21a8921ca26c6c6341a067f0f384184d92ac3cf221a26a90cfdd60ceb71f03c';
export const OMP_IMAGE_TRANSFORM_CODE_SHA='38549c41d5e80772f1b9916562b59a61fc157f207926d7d7aa965768d2d511cd';
export function observedWebpDimensions(bytes:Buffer):number[]{
 if(bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WEBP')throw Error('OMP_NATIVE_IMAGE_WEBP_INVALID');
 for(let i=12;i+8<=bytes.length;){const tag=bytes.toString('ascii',i,i+4),n=bytes.readUInt32LE(i+4),p=i+8;if(p+n>bytes.length)throw Error('OMP_NATIVE_IMAGE_WEBP_INVALID');if(tag==='VP8X'&&n>=10)return[bytes.readUIntLE(p+4,3)+1,bytes.readUIntLE(p+7,3)+1];if(tag==='VP8 '&&n>=10&&bytes.subarray(p+3,p+6).equals(Buffer.from([0x9d,1,0x2a])))return[bytes.readUInt16LE(p+6)&16383,bytes.readUInt16LE(p+8)&16383];if(tag==='VP8L'&&n>=5&&bytes[p]===0x2f){const x=bytes.readUInt32LE(p+1);return[(x&16383)+1,((x>>>14)&16383)+1];}i=p+n+(n%2);}throw Error('OMP_NATIVE_IMAGE_WEBP_INVALID');
}
const CPU=`import sys,json,base64,io,hashlib,math
from PIL import Image,features
x=json.load(sys.stdin);s=base64.b64decode(x['source']);o=base64.b64decode(x['observed']);a=Image.open(io.BytesIO(s));b=Image.open(io.BytesIO(o));out={'source_dimensions':list(a.size),'observed_dimensions':list(b.size),'encoder':'Pillow/libwebp','webp_version':features.version('webp'),'exact_same_size_webp80':False}
if a.size==b.size:
 z=io.BytesIO();a.save(z,format='WEBP',quality=80,method=4);out['exact_same_size_webp80']=z.getvalue()==o
print(json.dumps(out))`;
export function nativeImageTransformCodeHash(cliPath:string):string{
 const bytes=readFileSync(cliPath);if(sha(bytes)!==OMP_IMAGE_CLI_SHA)throw Error('OMP_NATIVE_IMAGE_FIXED_BINARY_REQUIRED');
 const start=bytes.indexOf(Buffer.from('async function rp6(A, j) {')),end=bytes.indexOf(Buffer.from('async function Ab(A)'),start);if(start<0||end<=start||sha(bytes.subarray(start,end))!==OMP_IMAGE_TRANSFORM_CODE_SHA)throw Error('OMP_NATIVE_IMAGE_TRANSFORM_SOURCE_MISSING');return OMP_IMAGE_TRANSFORM_CODE_SHA;
}
export function assertNativeImageObservationProof(p:any):void{
 if(!p||p.schema!=='acp-omp-native-image-observation-v1'||p.cli_sha256!==OMP_IMAGE_CLI_SHA||p.transform_code_sha256!==OMP_IMAGE_TRANSFORM_CODE_SHA||p.observed_mime!=='image/webp'||!p.lossy||p.source_pixels_equal!==false||![p.source_sha256,p.observed_sha256].every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s))||![p.source_dimensions,p.observed_dimensions].every(v=>Array.isArray(v)&&v.length===2&&v.every(n=>Number.isSafeInteger(n)&&n>0)))throw Error('OMP_NATIVE_IMAGE_PROOF_INVALID');
 const [w,h]=p.source_dimensions,same=w===p.observed_dimensions[0]&&h===p.observed_dimensions[1];let width=w,height=h;if(width>1568){height=Math.round(height*1568/width);width=1568;}if(height>1568){width=Math.round(width*1568/height);height=1568;}
 if(same?(p.representation!=='native_webp_same_size'||p.derivation_basis!=='exact_encoded_webp80_method4'||p.exact_encoded_bytes_verified!==true):(p.representation!=='normalized_full_frame'||p.derivation_basis!=='fixed_native_full_frame_resize'||p.exact_encoded_bytes_verified!==false||width!==p.observed_dimensions[0]||height!==p.observed_dimensions[1]))throw Error('OMP_NATIVE_IMAGE_PROOF_GEOMETRY_INVALID');
}
/** No provider invocation. Exact same-size encoded byte proof; resized frames
 * are an explicitly weaker fixed-native full-frame observation, never source pixels. */
export function proveNativeImageObservation(source:Buffer,observed:Buffer,observedMime:string,transformCodeSha:string){
 if(observedMime!=='image/webp'||transformCodeSha!==OMP_IMAGE_TRANSFORM_CODE_SHA)throw Error('OMP_NATIVE_IMAGE_UNSUPPORTED_TRANSFORM');
 const python=join(process.env.LOCALAPPDATA??'','Programs/Python/Python312/python.exe');
 const env:NodeJS.ProcessEnv={SYSTEMROOT:process.env.SYSTEMROOT,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP};
 const facts=JSON.parse(execFileSync(python,['-X','utf8','-I','-c',CPU],{input:JSON.stringify({source:source.toString('base64'),observed:observed.toString('base64')}),encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:65536,env}));
 const [width,height]=facts.source_dimensions;let w=width,h=height;if(w>1568){h=Math.round(h*1568/w);w=1568;}if(h>1568){w=Math.round(w*1568/h);h=1568;}
 const same=width===facts.observed_dimensions[0]&&height===facts.observed_dimensions[1];
 if(same&&!facts.exact_same_size_webp80)throw Error('OMP_NATIVE_IMAGE_ENCODED_BYTES_NOT_EXACT');
 if(!same&&(w!==facts.observed_dimensions[0]||h!==facts.observed_dimensions[1]))throw Error('OMP_NATIVE_IMAGE_RESIZE_GEOMETRY_UNEXPECTED');
 return{schema:'acp-omp-native-image-observation-v1',representation:same?'native_webp_same_size':'normalized_full_frame',source_sha256:sha(source),observed_sha256:sha(observed),observed_mime:observedMime,source_dimensions:facts.source_dimensions,observed_dimensions:facts.observed_dimensions,cli_sha256:OMP_IMAGE_CLI_SHA,transform_code_sha256:transformCodeSha,derivation_basis:same?'exact_encoded_webp80_method4':'fixed_native_full_frame_resize',exact_encoded_bytes_verified:same,source_pixels_equal:false,lossy:true,quality_limitations:same?'WebP quality80 lossy encoding; source dimensions preserved':'Native full-frame resize max1568 plus lossy encoding; fine-detail judgments limited',encoder:same?facts.encoder:'fixed_omp_native_Bun.Image',webp_version:same?facts.webp_version:null};
}
