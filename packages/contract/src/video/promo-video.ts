import { z } from 'zod';
const asset=z.object({path:z.string().min(1),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
// Optional libass font directory. Both fields appear together or not at all; omitted = the legacy render, byte for byte.
const fontFile=z.object({file:z.string().min(1).refine(name=>!/[\\/]/.test(name)&&name!=='.'&&name!=='..','字体文件名不可带路径'),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const PromoVideoRequest=z.object({
 schema_version:z.literal(1),image:asset,audio:asset,subtitles:asset,
 start_seconds:z.number().nonnegative().default(0),end_seconds:z.number().positive().optional(),
 width:z.number().int().min(64).max(4096).refine(n=>n%2===0),
 height:z.number().int().min(64).max(4096).refine(n=>n%2===0),
 motion:z.enum(['still','slow_pullback']).default('still'),
 fonts_dir:z.string().min(1).optional(),
 fonts:z.array(fontFile).min(1).optional(),
}).strict().superRefine((p,ctx)=>{
 if((p.fonts_dir===undefined)!==(p.fonts===undefined)) ctx.addIssue({code:'custom',path:['fonts'],message:'fonts_dir 与 fonts[] 必须同时提供或同时省略'});
 const seen=new Set<string>();
 for(const f of p.fonts??[]){ if(seen.has(f.file.toLowerCase())) ctx.addIssue({code:'custom',path:['fonts'],message:'字体文件重复（Windows 大小写不敏感）'}); seen.add(f.file.toLowerCase()); }
});
