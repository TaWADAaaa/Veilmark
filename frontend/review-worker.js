self.onmessage = ({data:{blocks,hints}}) => {
  try {
    self.postMessage({progress:0,message:'Buscando datos personales…'});
    const joined = blocks.join('\n');
    const spans = PiiDetection.detect(joined);
    self.postMessage({progress:0.6,message:'Ubicando datos en el documento…'});
    const ranges = blocks.map(()=>[]);
    let block = 0, base = 0;
    for(const span of spans) {
      while(block < blocks.length-1 && base + blocks[block].length <= span.start) {
        base += blocks[block].length+1;
        block++;
      }
      let b=block, offset=base;
      while(b<blocks.length && offset<span.end) {
        const start=Math.max(0,span.start-offset), end=Math.min(blocks[b].length,span.end-offset);
        if(end>start) ranges[b].push({start,end,type:span.type});
        offset+=blocks[b].length+1; b++;
      }
    }
    // A label in a table or a separate paragraph can supply the context for the adjacent value.
    const label = /^(?:(?:apellido(?:s)?(?: y nombres?)?|nombres?(?: y apellidos?)?|nombre completo|first name|last name|full name|name|domicilio|direcci[oó]n|address|tel[ée]fono|celular|phone|passport|pasaporte|dni|cuil|cuit|cbu|alias bancario))\s*[:=]?\s*$/iu;
    for(let b=1;b<blocks.length;b++) {
      const previous=blocks[b-1].trim(), value=blocks[b];
      if(!hints&&previous.length<100&&value.length<=8192&&PiiDetection.credentialField(value,previous.replace(/[:=]\s*$/u,''))){
        if(!ranges[b].some(range=>range.start===0&&range.end===value.length))ranges[b].push({start:0,end:value.length,type:'credential'});
        continue;
      }
      if(!label.test(previous)||!value.trim()||value.length>240||label.test(value.trim()))continue;
      const prefix=previous.replace(/[:=]\s*$/,'')+': ';
      for(const item of PiiDetection.detect(prefix+value)) {
        const start=item.start-prefix.length, end=item.end-prefix.length;
        if(start>=0 && !ranges[b].some(r=>r.start<=start && r.end>=end))
          ranges[b].push({start,end,type:item.type});
      }
    }
    self.postMessage({progress:0.85,message:'Comprobando campos y repeticiones…'});
    const groups = new Map();
    for(const hint of hints || []) {
      const {block,start,end,type}=hint;
      if(!Number.isInteger(block) || !blocks[block] || start<0 || end>blocks[block].length || end<=start) continue;
      if(!ranges[block].some(r=>r.start<=start && r.end>=end)) ranges[block].push({start,end,type});
    }
    blocks.forEach((text,b)=>{
      for(const match of ranges[b]) {
        const value=text.slice(match.start,match.end), key=JSON.stringify([match.type,value]);
        if(!groups.has(key)) groups.set(key,{value,label:PiiDetection.labels[match.type] || 'Dato personal',checked:true,occurrences:[]});
        groups.get(key).occurrences.push({block:b,start:match.start,end:match.end});
      }
    });
    self.postMessage({groups:[...groups.values()]});
  } catch(error) { self.postMessage({error:error.message}); }
};
