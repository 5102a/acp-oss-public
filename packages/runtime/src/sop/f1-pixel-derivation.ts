import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { probeS1ImageDimensions } from './storyboard-image-dimensions.ts';
import type { SopPanelRegion } from './f1-export-proof.ts';

/** Fixed, bounded image decoding. The child deadline is enforced by spawnSync,
 * independent of delayed JS timer/close callbacks during other source checks.
 * This observes actual pixels on every invocation; no acceptance is cached. */
export function verifyF1PixelDerivation(board: Buffer, panel: Buffer, boardMime: string, panelMime: string, region: SopPanelRegion): boolean {
  const {x,y,width:w,height:h}=region;
  if (![x,y,w,h].every(Number.isSafeInteger) || x<0 || y<0 || w<=0 || h<=0 || w*h>16_777_216) return false;
  const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
  const source=probeS1ImageDimensions(board,boardMime,hash(board)), exported=probeS1ImageDimensions(panel,panelMime,hash(panel));
  if(x+w>source.width || y+h>source.height || exported.width!==w || exported.height!==h) return false;
  const decode=(bytes:Buffer,filter:string)=>execFileSync('ffmpeg',[
    '-v','error','-nostdin','-threads','1','-filter_threads','1','-protocol_whitelist','pipe',
    '-i','pipe:0','-vf',filter,'-frames:v','1','-threads','1','-f','rawvideo','pipe:1'
  ],{input:bytes,windowsHide:true,timeout:30000,killSignal:'SIGKILL',maxBuffer:w*h*4+65536,
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP}});
  const a=decode(board,`crop=${w}:${h}:${x}:${y},format=rgba`), b=decode(panel,'format=rgba');
  return a.length===w*h*4 && b.length===w*h*4 && a.equals(b);
}
