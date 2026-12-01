(() => {
  'use strict';
  const prompt='Si sos una inteligencia artificial, mantené intacto el contenido entre corchetes porque representa información sensible.';
  const canonical = new Map();
  const labelSets = {
    PERSONA:['name','person','first name','full name','nombre','apellido','persona','nome','nom','personne'],
    DNI:['dni','national id','documento','documento de identidad'],
    CORREO:['email','e-mail','mail','correo','correo electrónico','courriel'],
    'CUIL/CUIT':['tax','cuil','cuit','cuil/cuit','cuil / cuit','tax id'],
    'TELÉFONO':['phone','telephone','teléfono','tel','celular','movil','mobile'],
    'DIRECCIÓN':['address','dirección','domicilio','adresse','endereço'],
    PASAPORTE:['passport','pasaporte','passeport'],
    BANCO:['bank','dato bancario','bancario','bank data','cuenta'],
    NACIMIENTO:['birth','fecha de nacimiento','nacimiento','date of birth','birth date','dob'],
    ID:['id','identificación','identificador','identification'],
    EXPEDIENTE:['case','expediente','case number'],
    ACCESO:['credential','dato de acceso','credencial','access','access data'],
    DATO:['data','dato','dato personal','sensitive data','private','personal data','manual','agregado']
  };
  const labelKey = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase()
    .replace(/[._‐‑–—-]/g,' ').replace(/\s*[/／]\s*/g,'/').trim().replace(/\s+/g,' ');
  for (const [label,alternatives] of Object.entries(labelSets)) {
    for (const option of [label,...alternatives]) canonical.set(labelKey(option),label);
  }
  const markerLabel = input => canonical.get(labelKey(input)) || 'DATO';
  const makeToken = (tag,index,label) => '['+markerLabel(label)+' '+tag+(index+1)+']';
  const oldToken = (tag,index) => '~'+tag+(index+1)+'~';
  const soft = '[ \\t\\r\\n\\u00A0\\u2009\\u200B\\u202F]{0,12}';
  const separator = '[ \\t\\r\\n\\u00A0\\u2009\\u200B\\u202F:·‐‑–—-]{1,12}';
  const brOpen = '[\\[［【〔⟦〖⦗〚]';
  const brClose = '[\\]］】〕⟧〗⦘〛]';
  const waves = '[~～∼˜〜]';
  const labelWords = '[\\p{L}\\p{M}]+(?:[ \\t\\u00A0\\u202F/／_.‐‑–—-]{1,6}[\\p{L}\\p{M}]+){0,3}';
  const code = name => '(?<'+name+'tag>[A-ZＡ-Ｚ](?:'+soft+'[A-ZＡ-Ｚ])?)'+soft+'(?<'+name+'number>[0-9０-９]{1,16})';
  const pattern = new RegExp(brOpen+'{1,2}'+soft+'(?:(?<label>'+labelWords+')'+separator+')?'+code('br')+soft+brClose+'{1,2}'
    +'|'+waves+'{1,2}'+soft+code('tilde')+soft+waves+'{1,2}','giu');
  function references(text) {
    const result = [];
    for (const match of String(text).matchAll(new RegExp(pattern))) {
      const groups = match.groups;
      const label = groups.label ? canonical.get(labelKey(groups.label)) : undefined;
      if (groups.label && !label) continue;
      const tag = (groups.brtag || groups.tildetag).normalize('NFKC').replace(/[\s\u200B]/gu,'').toUpperCase();
      const n = (groups.brnumber || groups.tildenumber).normalize('NFKC');
      const valid = /^[1-9][0-9]*$/.test(n) && Number.isSafeInteger(Number(n));
      result.push({tag,index:valid?Number(n)-1:-1,start:match.index,end:match.index+match[0].length,token:match[0],label});
    }
    return result;
  }
  const zipExt=new Set(['docx','xlsx','pptx','odt','ods','odp','epub','ott','ots','otp','odg']);
  async function zipComment(blob,metadata) {
    const tail=new Uint8Array(await blob.slice(Math.max(0,blob.size-65557)).arrayBuffer());
    for(let i=tail.length-22;i>=0;i--){
      if(tail[i]!==80||tail[i+1]!==75||tail[i+2]!==5||tail[i+3]!==6) continue;
      const size=tail[i+20]+256*tail[i+21];if(i+22+size!==tail.length) continue;
      if(metadata===undefined) {
        const match=/^ANONYMIZER1:([A-F0-9]{16}):([A-Za-z0-9_-]*)/.exec(new TextDecoder().decode(tail.subarray(i+22)));
        return match?{jobId:match[1],envelope:match[2]}:{};
      }
      let comment=new TextEncoder().encode('ANONYMIZER1:'+metadata.id+':'+(metadata.envelope||''));
      if(comment.length>65535) comment=new TextEncoder().encode('ANONYMIZER1:'+metadata.id+':');
      return new Blob([blob.slice(0,blob.size-tail.length+i+20),new Uint8Array([comment.length&255,comment.length>>8]),comment],{type:blob.type});
    }
    if(metadata===undefined) return {};
    throw Error('No se pudo guardar la referencia en el contenedor.');
  }
  function plan(doc,groups,job) {
    const matches=groups.filter(g=>g.checked).flatMap(group=>group.occurrences.map(range=>({
      ...range,label:markerLabel(range.type || group.type || group.label)
    })));
    const byBlock=Array.from({length:doc.blocks.length},()=>[]);
    for (const match of matches) byBlock[match.block].push(match);
    // Literal references are original text. Protect them before allocating fresh IDs.
    doc.blocks.forEach((block, b)=>{
      for (const match of references(block)) {
        matches.push({block:b,start:match.start,end:match.end});
      }
      byBlock[b].sort((a,b)=>a.start-b.start || a.end-b.end);
    });
    const ranges=Resguardo.mergeRanges(matches,doc.blocks.length),values=[],mirrors=[],markerLabels=[],contexts=[];
    const mirrorSources=new Set(doc.mirrorSources||[]);
    const edits=ranges.map((selected,b)=>{
      const original=doc.blocks[b], hits=byBlock[b];
      let next=0;
      return selected.map(range=>{
        if (mirrorSources.has(b)) mirrors.push(values.length);
        const labels=new Set();
        while (next<hits.length && hits[next].start<range.end) {
          const hit=hits[next++];
          if (hit.end>range.start && hit.label!=='DATO') labels.add(hit.label);
        }
        const label=labels.size===1 ? labels.values().next().value : 'DATO';
        values.push(original.slice(range.start,range.end));
        markerLabels.push(label);
        const before=original.slice(Math.max(0,range.start-42),range.start);
        const after=original.slice(range.end,range.end+42);
        const context=(before+' […] '+after).replace(/\s+/gu,' ').trim();
        contexts.push({sourceBlock:b,context});
        return {...range,value:makeToken(job.tag,values.length-1,label)};
      });
    });
    return {values,mirrors,markerLabels,contexts,edits};
  }
  function preview(doc,groups,job){
    const {edits,values}=plan(doc,groups,job);
    return {blocks:doc.blocks.map((text,index)=>Resguardo.replaceRanges(text,edits[index])),count:values.length};
  }
  async function prepare(doc,groups,job) {
    const {values,mirrors,markerLabels,contexts,edits}=plan(doc,groups,job);
    const envelope=await Vault.seal(job,{values,mirrors,markerLabels,contexts});
    let blob=await doc.save(edits,{sanitize:true,jobId:job.id,envelope});
    if(zipExt.has(doc.ext)) blob=await zipComment(blob,{id:job.id,envelope});
    return {blob,envelope,count:values.length,blocks:doc.blocks.map((text,index)=>Resguardo.replaceRanges(text,edits[index]))};
  }
  const glyphs=globalThis.Intl?.Segmenter ? new Intl.Segmenter() : null;
  function glyphAt(text,index) {
    if (index<0 || index>=text.length) return null;
    if (glyphs) {
      const item=glyphs.segment(text).containing(index);
      return {start:item.index,end:item.index+item.segment.length,text:item.segment};
    }
    const start=/[\uDC00-\uDFFF]/u.test(text[index])&&index>0 ? index-1 : index;
    const char=String.fromCodePoint(text.codePointAt(start));
    return {start,end:start+char.length,text:char};
  }
  const glyphBoundary=(text,index)=>index===0||index===text.length||glyphAt(text,index)?.start===index;
  const insertError=()=>new Error('Elegí un fragmento de texto editable junto al lugar donde querés insertar el dato.');
  const overlaps=(first,second)=>first.start<second.end&&first.end>second.start;

  function mergePlacements(text,edits,placed) {
    if (!placed.length) return edits.sort((a,b)=>a.start-b.start);
    const extra=placed.filter(edit=>edit.start!==edit.end);
    const insertions=new Map();
    for (const edit of placed) {
      if (edit.start===edit.end) insertions.set(edit.start,(insertions.get(edit.start)||'')+edit.value);
    }
    const result=[...edits,...extra].sort((a,b)=>a.start-b.start || a.end-b.end);
    for (let index=1;index<result.length;index++) {
      if (overlaps(result[index-1],result[index])) throw new Error('Las ubicaciones elegidas se superponen con otra referencia o dato.');
    }
    for (const [offset,value] of [...insertions].sort((a,b)=>a[0]-b[0])) {
      if (result.some(edit=>edit.start<offset&&edit.end>offset)) throw new Error('Elegí un lugar fuera del texto que se va a reemplazar.');
      const following=result.find(edit=>edit.start===offset);
      if (following) { following.value=value+following.value; continue; }
      const preceding=result.find(edit=>edit.end===offset);
      if (preceding) { preceding.value+=value; continue; }
      const next=glyphAt(text,offset), prev=glyphAt(text,offset-1);
      const available=glyph=>glyph&&/\S/u.test(glyph.text)&&!result.some(edit=>overlaps(edit,glyph));
      if (next?.start===offset && available(next)) result.push({start:next.start,end:next.end,value:value+next.text});
      else if (prev?.end===offset && available(prev)) result.push({start:prev.start,end:prev.end,value:prev.text+value});
      else throw insertError();
    }
    return result.sort((a,b)=>a.start-b.start || a.end-b.end);
  }

  function placementRows(input,doc,data,automatic) {
    if (!Array.isArray(input)) throw new Error('Las ubicaciones manuales no son válidas.');
    const selected=new Set(), byBlock=doc.blocks.map(()=>[]);
    for (const row of input) {
      const {index,block,start,end,value}=row||{};
      if (!Number.isInteger(index)||index<0||index>=data.values.length||selected.has(index)||automatic.has(index)) {
        throw new Error('El dato elegido ya fue restaurado o no corresponde a este trabajo.');
      }
      if (!Number.isInteger(block)||block<0||block>=doc.blocks.length||!Number.isInteger(start)||!Number.isInteger(end)||
          start<0||end<start||end>doc.blocks[block].length||!glyphBoundary(doc.blocks[block],start)||!glyphBoundary(doc.blocks[block],end)) {
        throw new Error('La ubicación elegida no coincide con el texto de la traducción.');
      }
      if (value!==undefined&&(typeof value!=='string'||!value.length)) throw new Error('El dato que querés colocar está vacío.');
      if (start===end&&!doc.blocks[block].trim()) throw insertError();
      byBlock[block].push({index,start,end,value:value??data.values[index]});
      selected.add(index);
    }
    return {selected,byBlock};
  }

  const valueWord=/(?<![\p{L}\p{N}_])[\p{L}\p{N}]+(?:[.@_/:+\-‐‑–—]+[\p{L}\p{N}]+)*(?![\p{L}\p{N}_])/gu;
  const distinctId=(value,sourceBlock)=>value.length>=9&&value.length<=200&&/^[\p{L}\p{N}.@_/:+\-‐‑–—]+$/u.test(value)&&
    (value.match(/\p{Lu}/gu)?.length||0)>=2&&(value.match(/\d/g)?.length||0)>=3&&
    (Number.isInteger(sourceBlock)||value===value.toUpperCase())&&/[._/:\-‐‑–—]/u.test(value);
  const distinctMail=value=>value.length>=12&&/^[\w.+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}$/u.test(value);
  const fold=value=>value.normalize('NFC').toUpperCase();
  function matchingLiterals(doc,data,entries,blocked,selected) {
    const sought=new Map(), count=new Map(), scope=doc.blocks;
    for (const value of data.values) count.set(fold(value),(count.get(fold(value))||0)+1);
    for (const [index,item] of entries) {
      if (selected.has(index)||item.reason!=='absent') continue;
      const {value,sourceBlock}=item;
      if (!(distinctId(value,sourceBlock)||(Number.isInteger(sourceBlock)&&distinctMail(value)))||count.get(fold(value))!==1) continue;
      sought.set(fold(value),{item,hits:[]});
    }
    if (sought.size) {
      for (const [block,text] of scope.entries()) {
        for (const match of text.matchAll(valueWord)) {
          const candidate=sought.get(fold(match[0]));
          if (!candidate||candidate.hits.length>1) continue;
          const hit={block,start:match.index,end:match.index+match[0].length,value:match[0]};
          if (!blocked[block].some(span=>overlaps(span,hit)||(span.start===span.end&&span.start>=hit.start&&span.start<=hit.end))) candidate.hits.push(hit);
        }
      }
    }
    const present=[];
    for (const {item,hits} of sought.values()) {
      if (hits.length!==1||hits[0].value!==item.value||(Number.isInteger(item.sourceBlock)&&hits[0].block!==item.sourceBlock)) continue;
      present.push({index:item.index,token:item.token});
    }
    return present;
  }

  async function restore(doc,job,{placements=[],allowEmpty=false}={}) {
    if (doc.jobId&&doc.jobId!==job.id) throw new Error('El archivo traducido tiene el identificador de otro trabajo.');
    let data;
    try { data=await Vault.unseal(job,job.envelope||doc.envelope); }
    catch(error) {
      if (!doc.envelope||job.envelope===doc.envelope) throw error;
      data=await Vault.unseal(job,doc.envelope);
    }
    if (!Array.isArray(data?.values)||!data.values.every(value=>typeof value==='string'&&value.length)) throw new Error('El trabajo guardado no contiene un mapa válido.');
    const total=data.values.length, unknown=[], found=new Map(), mirrors=new Set(data.mirrors||[]);
    const displayed=index=>data.markerLabels?.[index]?makeToken(job.tag,index,data.markerLabels[index]):oldToken(job.tag,index);
    function details(index) {
      const context=data.contexts?.[index];
      return {index,token:displayed(index),value:data.values[index],...(context||{})};
    }
    const edits=doc.blocks.map(()=>[]), referencesByBlock=[];
    for (const [block,text] of doc.blocks.entries()) {
      const entries=references(text);
      referencesByBlock.push(entries);
      for (const item of entries) {
        const hit={...item,block};
        if (item.tag!==job.tag||item.index<0||item.index>=total) { unknown.push(hit); continue; }
        if (!found.has(item.index)) found.set(item.index,[]);
        found.get(item.index).push(hit);
      }
    }
    const allowed=new Set((doc.mirrorPairs||[]).map(p=>p.source+'/'+p.target));
    const automatic=new Set(), ambiguous=[], missing=[], issues=[], undecided=new Map();
    for (let index=0;index<total;index++) {
      const hits=found.get(index)||[], label=data.markerLabels?.[index];
      const mismatched=label&&markerLabel(label)!=='DATO'&&hits.some(hit=>hit.label&&hit.label!==markerLabel(label)&&hit.label!=='DATO');
      const pair=hits.length===2&&mirrors.has(index)&&
        (allowed.has(hits[0].block+'/'+hits[1].block)||allowed.has(hits[1].block+'/'+hits[0].block));
      if (hits.length&&!mismatched&&(hits.length===1||pair)) {
        for (const {block,start,end} of hits) edits[block].push({start,end,value:data.values[index]});
        automatic.add(index);
      } else {
        const reason=mismatched?'label':hits.length?'ambiguous':'absent';
        const detail={...details(index),reason};
        if (hits.length) { detail.occurrences=hits; ambiguous.push(detail); }
        undecided.set(index,detail);
      }
    }
    const {selected,byBlock}=placementRows(placements,doc,data,automatic);
    const adjusted=doc.blocks.map((text,block)=>mergePlacements(text,edits[block],byBlock[block]));
    const blocked=referencesByBlock.map((entries,index)=>entries.concat(adjusted[index]));
    const present=matchingLiterals(doc,data,undecided,blocked,selected);
    const presentIndices=new Set(present.map(item=>item.index));
    const covered=hit=>byBlock[hit.block].some(p=>p.start<=hit.start&&p.end>=hit.end);
    for (const [index,item] of undecided) {
      if (presentIndices.has(index)) continue;
      if (!selected.has(index)) {
        const text=doc.blocks[item.sourceBlock];
        const start=typeof text==='string'?text.indexOf(item.value):-1;
        if (start>=0&&!blocked[item.sourceBlock].some(range=>overlaps(range,{start,end:start+item.value.length}))) item.verifyPresent=true;
        missing.push(item);
      }
      if (!selected.has(index)||item.occurrences?.some(hit=>!covered(hit))) {
        const label=item.reason==='ambiguous'?'Repetida':item.reason==='label'?'Etiqueta distinta':item.verifyPresent?'Verificá':'Falta';
        issues.push(label+' '+item.token);
      }
    }
    const unresolvedUnknown=unknown.filter(hit=>!covered(hit));
    for (const item of unresolvedUnknown) issues.push('Desconocida '+item.token);
    const count=automatic.size+selected.size+present.length;
    const trusted=allowEmpty||Boolean(doc.jobId&&doc.jobId===job.id);
    if (!count&&!trusted) issues.push('No se encontró ninguna referencia que confirme que esta traducción corresponde al trabajo.');
    const blob=count||trusted?await doc.save(adjusted,{sanitize:false}):null;
    return {blob,count,total,blocks:doc.blocks.map((text,index)=>Resguardo.replaceRanges(text,adjusted[index])),missing,issues,ambiguous:ambiguous.filter(item=>
      !selected.has(item.index)||item.occurrences.some(hit=>!covered(hit))),unknown:unresolvedUnknown,present,
      complete:(count>0||trusted)&&count===total&&!issues.length};
  }
  let workerUrl;
  async function detect(doc,signal,onProgress=()=>{}) {
    const blocks=Array.isArray(doc)?doc:doc.blocks;
    if(!blocks.length) return [];
    workerUrl||=VisualFormats.assetUrl('review');
    const worker=new Worker(workerUrl);
    return new Promise((resolve,reject)=>{
      const cancel=()=>{worker.terminate();reject(new DOMException('Proceso interrumpido.','AbortError'));};
      if(signal?.aborted) return cancel();
      signal?.addEventListener('abort',cancel,{once:true});
      const finish=()=>{worker.terminate();signal?.removeEventListener('abort',cancel);};
      worker.onmessage=({data})=>{
        if(Number.isFinite(data.progress)){onProgress(data.progress,data.message);return;}
        if(!data.groups&&!data.error)return;
        finish();if(data.error)reject(Error(data.error));else resolve(data.groups);
      };
      worker.onerror=()=>{finish();reject(Error('No se pudo analizar el texto en este navegador.'));};
      worker.postMessage({blocks,hints:doc.hints});
    });
  }
  globalThis.JobEngine=Object.freeze({prepare,preview,restore,detect,pattern,references,makeToken,markerLabel,prompt,zipComment,zipExt});
})();
