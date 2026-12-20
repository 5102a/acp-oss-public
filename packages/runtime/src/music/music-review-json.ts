/** A bounded syntax repair. Provider text stays immutable and content stays unchanged. */
export function readMusicReviewJSON(text: string): { value: any; normalizations: Array<{path:string;before:string;after:string}> } {
  let source=text.trim();
  if(source.startsWith('```')){source=source.slice(3);if(source.startsWith('json'))source=source.slice(4);source=source.trimStart();}
  if(source.endsWith('```'))source=source.slice(0,-3).trimEnd();
  const finish=(value:any,normalizations:Array<{path:string;before:string;after:string}>)=>{
    // One literal key typo, scoped to review dimensions. Keep its value,
    // every score/window and the provider text unchanged. Never merge collisions.
    const cells:Array<{cell:any;path:string}>=[];
    for(const [i,track] of (Array.isArray(value?.tracks)?value.tracks:[]).entries())
      for(const [dimension,cell] of Object.entries(track?.dimensions??{}))
        if(cell&&typeof cell==='object'&&Object.hasOwn(cell,'residual: '))cells.push({cell,path:`tracks/${i}/dimensions/${dimension}/residual_key`});
    if(cells.length===1&&typeof cells[0]!.cell['residual: ']==='string'&&!Object.hasOwn(cells[0]!.cell,'residual')){
      const {cell,path}=cells[0]!;cell.residual=cell['residual: '];delete cell['residual: '];
      normalizations.push({path,before:'residual: ',after:'residual'});
    }else if(cells.length===1&&typeof cells[0]!.cell['residual: ']==='string'&&cells[0]!.cell.residual===cells[0]!.cell['residual: ']){
      const {cell,path}=cells[0]!;delete cell['residual: '];
      normalizations.push({path,before:'residual: identical_duplicate',after:'residual unchanged'});
    }
    return {value,normalizations};
  };
  try { return finish(JSON.parse(source),[]); } catch (originalError) {
    // A single omitted track-closing brace immediately before the final tracks
    // array bracket is unambiguous. Do not change any scalar or repair nested
    // objects, truncation, multiple tracks, or an incomplete response.
    let inString=false,escape=false;const stack:string[]=[];let offset=-1,ambiguous=false;
    for(let i=0;i<source.length;i++){
      const c=source[i]!;
      if(inString){if(escape)escape=false;else if(c==='\\')escape=true;else if(c==='"')inString=false;continue;}
      if(c==='"'){inString=true;continue;}
      if(c==='{'||c==='['){stack.push(c);continue;}
      if(c!=='}'&&c!==']')continue;
      if(stack.at(-1)===(c==='}'?'{':'[')){stack.pop();continue;}
      if(c===']'&&stack.join('')==='{[{'&&offset===-1&&/^\]\s*,\s*"preference"\s*:\s*null\s*\}$/.test(source.slice(i))){offset=i;stack.pop();stack.pop();}
      else {ambiguous=true;break;}
    }
    if(offset>=0&&!ambiguous&&!inString&&stack.length===0){
      try{
        const candidate=JSON.parse(source.slice(0,offset)+'}'+source.slice(offset));
        if(candidate.schema==='song-listening-review-v2'&&candidate.tracks?.length===1&&candidate.tracks[0]?.dimension_checks&&candidate.preference===null)
          return finish(candidate,[{path:`json_syntax/${offset}`,before:']',after:'}]'}]);
      }catch{}
    }
    let quoted=false,escaped=false,previous='',fixed='',repairs:Array<{path:string;before:string;after:string}>=[];
    for(let i=0;i<source.length;i++){
      const c=source[i]!;
      if(quoted){fixed+=c;if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"'){quoted=false;previous='"';}continue;}
      if(c==='"'){quoted=true;fixed+=c;continue;}
      if((previous==='{'||previous===',')&&source.slice(i,i+3)==='end'&&/^end\s*:/.test(source.slice(i))){
        repairs.push({path:`json_syntax/${i}`,before:'end',after:'"end"'});fixed+='"end"';i+=2;previous='"';continue;
      }
      fixed+=c;if(!/\s/.test(c))previous=c;
    }
    // Do not accept general JavaScript/JSON5 or multiple malformed fields.
    if(repairs.length!==1)throw originalError;
    return finish(JSON.parse(fixed),repairs);
  }
}
