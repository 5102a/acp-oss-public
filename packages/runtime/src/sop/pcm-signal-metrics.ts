/** Pure full s16le signal statistics, shared with the unchanged A1 algorithm.
 * Signal statistics prove neither speech content nor actual model listening. */
export function measureS16lePcm(bytes:Buffer,rate:number,channels:number){
  if(!Number.isSafeInteger(rate)||rate<=0||!Number.isSafeInteger(channels)||channels<=0||!bytes.length||bytes.length%(2*channels))throw Error('SOP_PCM_S16LE_INVALID');
  const frames=bytes.length/(2*channels),windowFrames=Math.max(1,Math.round(rate*0.02));
  let squared=0,peak=0,clipped=0,silent=0,windows=0;
  for(let start=0;start<frames;start+=windowFrames){
    let energy=0,count=0;
    for(let frame=start;frame<Math.min(frames,start+windowFrames);frame++)for(let channel=0;channel<channels;channel++){
      const value=bytes.readInt16LE((frame*channels+channel)*2)/32768;
      squared+=value*value;energy+=value*value;peak=Math.max(peak,Math.abs(value));if(Math.abs(value)>=0.999)clipped++;count++;
    }
    windows++;if(Math.sqrt(energy/count)<0.001)silent++;
  }
  const rms=Math.sqrt(squared/(frames*channels));
  return{sample_frames:frames,peak_dbfs:peak?20*Math.log10(peak):null,rms_dbfs:rms?20*Math.log10(rms):null,clipped_sample_fraction:clipped/(frames*channels),silent_window_fraction:silent/windows,all_silent:peak===0};
}
