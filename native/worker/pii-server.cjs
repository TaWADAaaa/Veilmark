'use strict';

const {createInterface}=require('node:readline');
require('./pii-detect.js');

const detector=globalThis.PiiDetection;
const lines=createInterface({input:process.stdin,crlfDelay:Infinity,terminal:false});
const fence='\n\f\n';

function analyze(items) {
  if(!Array.isArray(items)||items.length>512||
      items.some(item=>!item||typeof item.text!=='string'||(item.cue!==undefined&&typeof item.cue!=='string'))) throw Error();
  if(items.reduce((sum,item)=>sum+item.text.length,0)>1_200_000) throw Error();
  const offsets=[];
  let cursor=0;
  for(const {text} of items){
    offsets.push(cursor);
    cursor+=text.length+fence.length;
  }
  const combined=items.map(item=>item.text).join(fence);
  const results=items.map(()=>[]);
  let block=0;
  for(const hit of detector.detect(combined)){
    while(block+1<offsets.length&&offsets[block+1]<=hit.start)block++;
    const start=hit.start-offsets[block],end=hit.end-offsets[block];
    if(start>=0&&end<=items[block].text.length)results[block].push({start,end,type:hit.type});
  }
  items.forEach(({text,cue},index)=>{
    if(!cue||cue.length>64||!text.trim())return;
    if(detector.credentialField(text,cue)){
      const value=text.trim(),start=text.indexOf(value);
      results[index].push({start,end:start+value.length,type:'credential',hint:true});
      return;
    }
    const prefix=cue+': ';
    for(const hit of detector.detect(prefix+text)){
      if(hit.start>=prefix.length){
        results[index].push({start:hit.start-prefix.length,end:hit.end-prefix.length,type:hit.type,hint:true});
      }
    }
  });
  return results;
}

for(const stream of [process.stdout,process.stdin])stream.on('error',()=>process.exit(1));
lines.on('line',line=>{
  try {
    const input=JSON.parse(line);
    const blocks=analyze(input.items);
    process.stdout.write(JSON.stringify({ok:true,blocks})+'\n');
  } catch {
    process.stdout.write('{"ok":false}\n');
  }
});
