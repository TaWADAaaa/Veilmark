(() => {
  'use strict';
  const el=id=>document.getElementById('repair-'+id);
  let active=null,entries=[],nextCursor=null,paragraphs=[],busy=false,revision=0,placeSelected=false;
  const feedback=text=>{el('status').textContent=text;};
  const currentEntry=()=>entries[Number(el('which').value)];
  function clear(){
    revision++;active=null;entries=[];paragraphs=[];nextCursor=null;busy=false;
    el('panel').open=false;el('panel').hidden=true;el('editor').hidden=true;
    el('value').value=el('text').value='';el('which').replaceChildren();el('block').replaceChildren();
    el('context').textContent='';feedback('');
  }
  function blockChanged(){
    const text=el('text'),block=Number(el('block').value);
    text.value=el('block').value===''?'':active.doc.blocks[block]||'';
    text.setSelectionRange(0,0);placeSelected=false;el('apply').disabled=true;
  }
  function listBlocks(preferred){
    const q=el('search').value.trim().toLocaleLowerCase();
    const select=el('block');
    const candidates=[];
    for(const b of paragraphs){
      if(!q || String(b+1)===q || active.doc.blocks[b].toLocaleLowerCase().includes(q)){
        candidates.push(b);if(candidates.length===150)break;
      }
    }
    if(!q && Number.isInteger(preferred) && paragraphs.includes(preferred) && !candidates.includes(preferred))candidates.push(preferred);
    select.replaceChildren(new Option('Elegí un fragmento',''));
    for(const b of candidates){
      const preview=active.doc.blocks[b].trim().replace(/\s+/gu,' ').slice(0,90);
      select.append(new Option((b+1)+' · '+(preview||'Fragmento vacío'),b));
    }
    if(candidates.includes(preferred))select.value=String(preferred);
    else if(candidates.length===1)select.value=String(candidates[0]);
    blockChanged();
  }
  function showEntry(){
    const item=currentEntry();
    el('editor').hidden=!item;
    if(!item)return;
    el('value').value=item.value;
    const context=typeof item.context==='string'?item.context:'';
    el('context').textContent=context?'En el original: '+context:'';
    if(item.reason==='ambiguous'&&!context)el('context').textContent=active.stream?'La referencia se repite. Revisá en tu editor dónde corresponde este valor.':'La referencia se repite. Elegí su ubicación correcta en la traducción.';
    el('location').hidden=el('apply').hidden=!!active.stream;
    if(!active.stream){
      el('search').value='';el('search-wrap').hidden=paragraphs.length<12;
      const duplicate=active.report.ambiguous?.find(a=>a.index===item.index);
      listBlocks(duplicate?.occurrences?.[0]?.block??item.sourceBlock);
    }
  }
  function populate(){
    const select=el('which'),selected=select.value;
    select.replaceChildren(...entries.map((entry,i)=>new Option(entry.token,i)));
    if(selected!=='' && Number(selected)<entries.length)select.value=selected;
    el('which-wrap').hidden=!entries.length;el('more').hidden=nextCursor==null;showEntry();
  }
  async function load(append=false){
    const panel=el('panel');
    if(!active || !panel.open)return;
    const version=++revision;
    try{
      if(active.stream){
        const page=await LargeText.missingEntries(active.job,{cursor:append?nextCursor:0,limit:40});
        if(version!==revision)return;
        entries=append?[...entries,...page.entries]:page.entries;nextCursor=page.nextCursor;
      }else{
        entries=active.report.missing||[];nextCursor=null;
        paragraphs=active.doc.blocks.map((_,i)=>i);
      }
      populate();
    }catch(error){if(version===revision)feedback(error.message);}
  }
  function update(session,change){
    active=session;active.change=change;
    const remaining=session.stream?Number(session.report.missing)||0:(session.report.missing||[]).length;
    const edits=session.placements.length;
    el('panel').hidden=!remaining&&!edits;el('undo').hidden=!edits;
    el('title').textContent=remaining?'Completar '+remaining+(remaining===1?' dato pendiente':' datos pendientes'):'Correcciones manuales';
    el('help').textContent=!remaining?'Ya ubicaste todos los datos pendientes.':session.stream?
      'Podés descargar el archivo parcial y pegar estos valores en tu editor.':
      'Podés descargar el archivo como está o elegir dónde va cada dato.';
    el('editor').hidden=true;el('which-wrap').hidden=true;el('more').hidden=true;
    if(el('panel').open)load();
  }
  async function edit(undo){
    if(!active || busy)return;
    const session=active;
    const placements=session.placements.slice();
    if(undo)placements.pop();
    else{
      const item=currentEntry(),text=el('text');
      if(!item || !placeSelected || el('block').value==='' || !el('value').value)return;
      placements.push({index:item.index,block:Number(el('block').value),start:text.selectionStart,end:text.selectionEnd,value:el('value').value});
    }
    busy=true;el('undo').disabled=el('apply').disabled=true;feedback('Actualizando el archivo…');
    try{
      await session.change(placements);
      if(active===session)feedback(undo?'Se deshizo la última corrección.':'Corrección aplicada al archivo de descarga.');
    }catch(error){if(active===session)feedback(error.message);}
    finally{if(active===session){busy=false;el('undo').disabled=false;el('apply').disabled=!placeSelected;}}
  }
  el('panel').ontoggle=()=>{
    if(el('panel').open)load();
    else{revision++;entries=[];paragraphs=[];el('value').value=el('text').value='';el('context').textContent='';el('block').replaceChildren();el('which').replaceChildren();}
  };
  el('more').onclick=()=>load(true);
  el('which').onchange=showEntry;el('search').oninput=()=>listBlocks();el('block').onchange=blockChanged;
  for(const event of ['pointerup','keyup','select'])el('text').addEventListener(event,()=>{
    if(!active || !el('text').matches(':focus') || el('block').value==='')return;
    placeSelected=true;el('apply').disabled=busy;
  });
  el('apply').onclick=()=>edit(false);el('undo').onclick=()=>edit(true);
  el('copy').onclick=async()=>{
    try{await navigator.clipboard.writeText(el('value').value);feedback('Valor copiado.');}
    catch{el('value').select();feedback('El valor quedó seleccionado para copiar.');}
  };
  globalThis.RepairUI={clear,update};
})();
