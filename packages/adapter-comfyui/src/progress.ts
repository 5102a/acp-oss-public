export type ComfyProgress = {stage:'loading'|'generating'|'decoding'|'encoding'|'saving';step_key?:string;completed?:number;total?:number;unit?:'steps'};
/** Read-only telemetry: a socket failure never completes, cancels or resubmits a task. */
export function watchComfyProgress(address:string,promptId:string,prompt:Record<string,unknown>,emit:(activity:ComfyProgress)=>void) {
  let socket:WebSocket|undefined,closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const stop=()=>{closed=true;if(timer)clearTimeout(timer);if(socket && socket.readyState<2)socket.close();};
  try {
    socket=new WebSocket(address);
    timer=setTimeout(stop,5000);timer.unref?.();
    socket.addEventListener('open',()=>{if(timer)clearTimeout(timer);timer=setTimeout(stop,30*60_000);timer.unref?.();});
    socket.addEventListener('error',stop);socket.addEventListener('close',()=>{closed=true;if(timer)clearTimeout(timer);});
    let owned=false,node:string|undefined,last:ComfyProgress|undefined,lastAt=0;
    const deliver=(item:ComfyProgress)=>{
      const now=Date.now();
      if(last&&last.stage===item.stage&&last.step_key===item.step_key&&last.completed!==undefined&&item.completed!==undefined&&item.completed!==item.total&&now-lastAt<500)return;
      if(last&&JSON.stringify(last)===JSON.stringify(item))return;
      last=item;lastAt=now;emit(item);
    };
    socket.addEventListener('message',event=>{
      if(closed||typeof event.data!=='string'||event.data.length>32768)return;
      try {
        const message=JSON.parse(event.data),data=message.data;
        if(!data)return;
        if(data.prompt_id!==undefined&&data.prompt_id!==promptId){if(message.type==='executing'||message.type==='execution_start')owned=false;return;}
        if(data.prompt_id===promptId)owned=true;
        if(!owned)return;
        if(message.type==='executing'&&typeof data.node==='string'&&Object.hasOwn(prompt,data.node)){
          node=data.node;const type=String((prompt[data.node] as {class_type?:string})?.class_type??'');
          const stage=/load|loader/i.test(type)?'loading':/decode/i.test(type)?'decoding':/combine|encode|savevideo/i.test(type)?'encoding':/save/i.test(type)?'saving':'generating';
          deliver({stage,step_key:node});
        }
        if(message.type==='progress'&&Number.isFinite(data.value)&&Number.isFinite(data.max)&&data.value>=0&&data.max>0&&data.value<=data.max){
          const key=typeof data.node==='string'?data.node:node;
          if(key&&!Object.hasOwn(prompt,key))return;
          deliver({stage:'generating',...(key?{step_key:key}:{}),completed:data.value,total:data.max,unit:'steps'});
        }
      } catch { /* Malformed or unrelated telemetry is not execution evidence. */ }
    });
  } catch {stop();}
  return {stop,get closed(){return closed;}};
}
