/** A failed report may be re-localized from full audio, never upgraded for a pass. */
export function assertNoMusicReviewUpgrade(prior:any,next:any){
 const fail=(message:string):never=>{throw Error(`Review repair: ${message}`);};
 if(!Array.isArray(prior?.tracks)||prior.tracks.length!==next?.tracks?.length)fail('track count changed');
 for(const old of prior.tracks){
  const track=next.tracks.find((x:any)=>x.label===old.label);if(!track)fail('track identity changed');
  for(const [name,cell] of Object.entries(old.dimensions??{}) as Array<[string,any]>){
   const fresh=track.dimensions?.[name];if(!fresh)fail(`missing ${name}`);
   if(cell.state==='judged'&&[1,2,3].includes(cell.score)){
    if(fresh.state==='judged'&&fresh.score>cell.score)fail(`score increased: ${name}`);
    if(!['judged','cannot_judge'].includes(fresh.state))fail(`scored dimension removed: ${name}`);
   }else if(fresh.state!==cell.state||fresh.score!==cell.score)fail(`unknown/inapplicable upgraded: ${name}`);
  }
  for(const [name,cell] of Object.entries(old.dimension_checks??{}) as Array<[string,any]>){
   const fresh=track.dimension_checks?.[name];if(!fresh)fail(`missing creation check ${name}`);
   if(['issue','local_issue'].includes(cell.state)&&!['issue','local_issue','major_issue'].includes(fresh.state))fail(`issue removed: ${name}`);
   if(cell.state==='major_issue'&&fresh.state!=='major_issue')fail(`major issue reduced: ${name}`);
   if(['cannot_judge','not_applicable'].includes(cell.state)&&fresh.state!==cell.state)fail(`unknown creation check upgraded: ${name}`);
  }
 }
}
