(() => {
  'use strict';
  const el=id=>document.getElementById(id);
  el('show-guide').onclick=()=>{el('format-guide').open=true;el('format-guide').querySelector('summary').focus();el('format-guide').scrollIntoView({block:'start'});};
  let source,groups=[],current,activeFile,restoreFile,repairSession,allJobs=[],selectedResume=null;
  let anonTask,restoreTask,historyVersion=0;
  let visibleGroups=100, draftQueue=Promise.resolve();
  const progressValues={anon:0,restore:0};
  const checkedCaches=new Set();
  const markdownHtml=/<(?:script|iframe|object|embed|svg|math)\b|\bon[a-z]+\s*=|(?:href|src)\s*=\s*["']?\s*javascript:/iu;
  const markdownNotice='El Markdown contiene HTML incrustado. Revisalo antes de abrirlo en otro visor.';
  const LIMIT=10_000_000_000,largeThreshold=8_000_000;
  const msg=(id,t,error=false)=>{el(id).textContent=t;el(id).classList.toggle('error',error);};
  function meter(mode,percent,text){
    const p=el(mode+'-progress');el(mode+'-meter').hidden=false;
    if(Number.isFinite(percent)){
      percent=Math.max(progressValues[mode],Math.min(100,Math.round(percent)));
      progressValues[mode]=percent;p.value=percent;el(mode+'-percent').textContent=percent+' %';
    }else {p.removeAttribute('value');el(mode+'-percent').textContent='En curso';}
    msg(mode+'-status',text||'');
  }
  function phase(mode,label){el(mode+'-phase').textContent=label;}
  function fileCard(mode,file){
    el(mode+'-file-card').hidden=false;el(mode+'-drop').hidden=true;
    msg(mode+'-file-name',file.name);
    const size=file.size>=1e9?(file.size/1e9).toFixed(2)+' GB':file.size>=1e6?(file.size/1e6).toFixed(1)+' MB':Math.max(1,Math.ceil(file.size/1000))+' KB';
    msg(mode+'-file-meta',FormatHub.extOf(file).toUpperCase()+' · '+size);
  }
  function begin(mode,file){
    progressValues[mode]=0;el(mode+'-cancel').hidden=false;el(mode+'-cancel').disabled=false;
    el(mode+'-recovery').hidden=true;el(mode+'-recover-text').onclick=null;
    el(mode+'-change').disabled=true;el('panel-'+mode).setAttribute('aria-busy','true');
    fileCard(mode,file);PreviewUI.clear(mode);
  }
  function end(mode){el(mode+'-cancel').hidden=true;el(mode+'-change').disabled=false;el('panel-'+mode).setAttribute('aria-busy','false');}
  async function offerTextRecovery(mode,file,signal,chosen){
    if(FormatHub.streamable.has(FormatHub.extOf(file)))return;
    let text;
    try{text=await FileInspection.textRecovery(file);}catch{return;}
    if(!text||signal.aborted)return;
    el(mode+'-recovery').hidden=false;
    el(mode+'-recover-text').onclick=()=>mode==='anon'?original(text):restore(text,chosen);
  }
  for(const mode of ['anon','restore']){
    el(mode+'-change').onclick=()=>el(mode+'-file').click();
    el(mode+'-cancel').onclick=async()=>{
      (mode==='anon'?anonTask:restoreTask)?.abort();
      el(mode+'-meter').hidden=true;end(mode);msg(mode+'-status','Pausado. Podés volver a elegir el archivo para continuar.');
      if(mode==='anon'&&current){const job=await Vault.get('jobs',current.id);if(job){await Vault.put('jobs',{...job,state:'paused'});await history();}}
    };
  }
  function bindFile(mode,handler) {
    const input=el(mode+'-file'),drop=el(mode+'-drop');
    input.onchange=()=>{const f=input.files[0];input.value='';if(f)handler(f);};
    drop.ondragover=e=>{e.preventDefault();drop.classList.add('dragover');}; drop.ondragleave=()=>drop.classList.remove('dragover');
    drop.ondrop=e=>{e.preventDefault();drop.classList.remove('dragover');if(e.dataTransfer.files.length)handler(e.dataTransfer.files[0]);};
  }
  function downloadLink(id,blob,name){
    const a=el(id);if(a.hasAttribute('href'))URL.revokeObjectURL(a.href);a.removeAttribute('href');a.removeAttribute('download');a.onclick=null;a.removeAttribute('role');a.removeAttribute('tabindex');a.onkeydown=null;
    if(blob){a.href=URL.createObjectURL(blob);a.download=name;a.querySelector('span').textContent='Descargar '+name.split('.').pop().toUpperCase();}
  }
  function resultLink(element,blob,job,mode,name,streamed=job.large){
    downloadLink(element,blob,name);if(blob||!streamed)return;
    const a=el(element),panel=mode==='anonymize'?'anon':'restore';a.role='button';a.tabIndex=0;
    a.querySelector('span').textContent='Descargar '+job.ext.toUpperCase();
    a.onkeydown=e=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();a.click();}};
    a.onclick=async()=>{
      try{
        if(!window.showSaveFilePicker)throw Error('Para escribir este volumen directamente en el disco, abrí el HTML en Chrome o Edge de escritorio.');
        const handle=await window.showSaveFilePicker({suggestedName:name});
        await LargeText.saveOutput(job,mode,{handle,onProgress:(n,s)=>meter(panel,n,s)});
        meter(panel,100,'Archivo guardado.');
      }catch(e){if(e.name!=='AbortError')msg(panel+'-status',e.message,true);}
    };
  }
  function download(blob,name){
    const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),60000);
  }
  function activate(mode,focus=false){for(const m of ['anon','restore']){const selected=m===mode;el('panel-'+m).hidden=!selected;el('tab-'+m).setAttribute('aria-selected',selected);el('tab-'+m).tabIndex=selected?0:-1;if(selected&&focus)el('tab-'+m).focus();}}
  for(const m of ['anon','restore']){
    el('tab-'+m).onclick=()=>activate(m);
    el('tab-'+m).onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();activate(e.key==='Home'?'anon':e.key==='End'?'restore':m==='anon'?'restore':'anon',true);}};
  }
  const guard=signal=>{if(signal.aborted)throw new DOMException('Cancelado','AbortError');};
  const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
  async function history(){
    const v=++historyVersion;const loaded=await Vault.all('jobs');if(v!==historyVersion)return;
    allJobs=loaded.sort((a,b)=>b.created-a.created);
    for(const j of allJobs){
      if((j.large||j.largeResult)&&!checkedCaches.has(j.id)&&LargeText.cleanupLegacyCaches){
        checkedCaches.add(j.id);
        LargeText.cleanupLegacyCaches(j.id).catch(()=>checkedCaches.delete(j.id));
      }
    }
    el('saved').hidden=!allJobs.length;
    const container=el('history'),selectedJob=el('job-select').value;container.replaceChildren();el('job-select').replaceChildren(new Option('Elegí el trabajo',''));
    const icons={open:'folder-open',repair:'rotate-ccw',backup:'key-round',remove:'trash-2'};
    for(const j of allJobs){
      if(j.envelope||j.largeResult?.anonymize||j.largeMaps)el('job-select').append(new Option(j.name+' · '+j.id,j.id));
      if(j.supersededBy&&allJobs.some(other=>other.id===j.supersededBy))continue;
      const row=document.createElement('div'),name=document.createElement('div'),title=document.createElement('strong'),sub=document.createElement('small'),buttons=document.createElement('div');
      row.className='history-row';buttons.className='actions';title.textContent=j.name;
      const running=current?.id===j.id&&!anonTask?.signal.aborted&&el('panel-anon').getAttribute('aria-busy')==='true';
      const state=j.state==='ready'||j.largeResult?.anonymize?'Listo':j.state==='imported'?'Respaldo':running?'En proceso':'Pendiente';
      sub.textContent=state+' · '+j.ext?.toUpperCase()+' · '+new Date(j.created).toLocaleDateString('es-AR');
      sub.title='Identificador del trabajo '+j.id;name.append(title,sub);
      function action(key,label,fn){const b=document.createElement('button');b.type='button';b.className='icon-btn';b.title=label;b.setAttribute('aria-label',label+' · '+j.name);b.innerHTML='<svg class="symbol" aria-hidden="true"><use href="#ic-'+icons[key]+'"></use></svg>';b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){msg('anon-status',e.message,true);activate('anon');}finally{b.disabled=false;}};buttons.append(b);}
      if(j.restoreDraft){
        action('repair','Continuar restauración',async()=>{const f=await RestoreDraft.reopen(j);activate('restore');await restore(f,j.id);});
        const resumeButton=buttons.lastElementChild;resumeButton.textContent='Continuar restauración';resumeButton.className='button resume-text';
      }
      if(j.state!=='imported'){
        action('open','Abrir trabajo',()=>reopen(j));
        const label=document.createElement('span');label.textContent=state==='Listo'?'Abrir':'Continuar';buttons.lastElementChild.append(label);
      }
      if(j.envelope||j.largeResult?.anonymize||j.largeMaps)action('backup','Guardar respaldo privado',async()=>{
        const name='privado-'+j.id+'.anonymizer';
        if(j.large && j.size>100_000_000 && window.showSaveFilePicker && LargeText.saveBackup){
          const handle=await window.showSaveFilePicker({suggestedName:name});await LargeText.saveBackup(j,{handle});
        }else download(await Vault.backup(j),name);
      });
      if(j.envelope||j.largeResult?.anonymize||j.largeMaps){const label=document.createElement('span');label.textContent='Respaldo';buttons.lastElementChild.append(label);}
      action('remove','Borrar del navegador',async()=>{
        if(!confirm('¿Borrar este trabajo del navegador? Para restaurarlo más adelante vas a necesitar su respaldo privado.'))return;
        if(current?.id===j.id){anonTask?.abort();current=null;source=null;el('anon-result').hidden=true;downloadLink('anon-download',null);msg('anon-status','Trabajo eliminado.');}
        if(repairSession?.job.id===j.id){restoreTask?.abort();repairSession=null;RepairUI.clear();downloadLink('restore-download',null);el('restore-result').hidden=el('issues').hidden=true;msg('restore-saved','');msg('restore-status','Trabajo eliminado.');}
        await Vault.remove(j.id);await history();
      });
      row.append(name,buttons);container.append(row);
    }
    if([...el('job-select').options].some(option=>option.value===selectedJob))el('job-select').value=selectedJob;
  }
  async function showReady(job,blob,note=''){
    current=job;el('anon-result').hidden=false;el('review').hidden=!source||job.large;
    el('anon-download').hidden=false;
    el('review-count').textContent=job.count+' '+(job.count===1?'dato protegido':'datos protegidos');
    resultLink('anon-download',blob,job,'anonymize','Anonimizado-'+job.id+'.'+job.ext);
    msg('format-note',note||job.note||'');msg('anon-file-name',job.name);
    if(!job.count)msg('format-note','No se detectaron datos personales. Revisá el texto y agregá los que necesites proteger.'+(job.note?' '+job.note:''));
    fileCard('anon',{name:job.name,size:job.size||0});phase('anon','Listo para descargar');
    meter('anon',100,await Vault.persistent()?(FileIdentity.active?'Trabajo guardado cifrado en este equipo.':'Trabajo guardado en este navegador.'):'Sesión temporal. Guardá el respaldo privado antes de cerrar.');
    el('file-integrity').hidden=!job.inputIntegrity;
    if(job.inputIntegrity){
      msg('file-integrity-status','Identidad del original registrada y firmada con la clave local de este equipo.');
      msg('file-integrity-hash',job.inputIntegrity.fingerprint.digest);
    }
    el('anon-meter').hidden=true;
    el('anon-drop').classList.add('has-file');el('anon-choose').textContent='Cambiar archivo';el('apply').hidden=true;
    el('review-status').textContent='';end('anon');
  }
  async function reopen(job){
    activate('anon');selectedResume=null;anonTask?.abort();source=null;groups=[];PreviewUI.clear('anon');el('review').open=false;el('review-list').replaceChildren();
    if(job.state==='ready'||job.largeResult?.anonymize){
      let blob;
      try{blob=job.large?await LargeText.output(job,'anonymize'):(await Vault.get('pieces',job.id+'/output'))?.blob;}
      catch(error){
        const stored=await Vault.get('pieces',job.id+'/input');
        const review=await Vault.get('pieces',job.id+'/review');
        if(!job.large&&stored&&review)return original(await Vault.readFile({...job,input:stored.blob}),job,await Vault.unseal(job,review.envelope));
        throw error;
      }
      if(blob||job.largeResult?.anonymize){
        await showReady(job,blob);
        if(!job.large&&blob){
          const parsed=await FormatHub.open(new File([blob],'protegido.'+job.ext));
          if(current?.id===job.id)PreviewUI.set('anon',parsed.blocks);
        }
        if(!job.large && (await Vault.get('pieces',job.id+'/input'))){
          el('review').hidden=false;
          if(job.hasDraft){el('anon-download').hidden=true;el('apply').hidden=false;el('review').open=true;msg('review-status','Tu selección está guardada. Aplicá los cambios para descargarla.');}
        }
        return;
      }
    }
    const stored=await Vault.get('pieces',job.id+'/input');
    if(stored)return original(await Vault.readFile({...job,input:stored.blob}),job);
    selectedResume=job;current=null;el('anon-result').hidden=true;msg('anon-status','Elegí el mismo archivo original para continuar desde el punto guardado.');el('anon-file').click();
  }
  async function original(file,resume=selectedResume,previousGroups){
    selectedResume=null;anonTask?.abort();anonTask=new AbortController();const signal=anonTask.signal;
    el('anon-result').hidden=true;el('anon-drop').classList.remove('has-file');el('review').open=false;downloadLink('anon-download',null);el('review-list').replaceChildren();
    source=null;groups=[];begin('anon',file);phase('anon','Leyendo documento');meter('anon',0,'Abriendo archivo…');
    let job,readComplete=false,preparedForDownload;
    try {
      const inspected=await FileInspection.normalized(file,{asText:!!resume?.textRecovered});guard(signal);
      file=inspected.file;fileCard('anon',file);
      const ext=FormatHub.extOf(file);if(!FormatHub.extensions().includes(ext))throw Error('El formato '+ext.toUpperCase()+' no tiene lector nativo. Consultá la lista de formatos.');if(file.size>LIMIT)throw Error('El máximo por archivo es de 10 GB.');
      if(resume&&(resume.size!==file.size||resume.name!==file.name))throw Error('El archivo elegido no coincide con el trabajo que querés continuar.');
      job=resume||await Vault.make(file);guard(signal);activeFile=file;current=job;
      if(inspected.notice)job.normalizationNote=inspected.notice;
      if(file.textRecovered)job.textRecovered=true;
      job.large=FormatHub.streamable.has(ext)&&file.size>largeThreshold;
      job.state='processing';await Vault.put('jobs',job);await history();guard(signal);
      if(FileIdentity.active){
        phase('anon','Verificando el archivo');
        const previous=job.inputIntegrity;
        const identity=await FileIdentity.create(file,{signal,onProgress:fraction=>meter('anon',10*fraction,'Comprobando la identidad del archivo…')});
        if(previous&&(previous.fingerprint.digest!==identity.fingerprint.digest||previous.fingerprint.bytes!==identity.fingerprint.bytes))
          throw Error('El archivo no coincide con el original guardado. Elegí el mismo archivo para continuar.');
        job.inputIntegrity=identity;await Vault.put('jobs',job);guard(signal);
        phase('anon','Leyendo documento');
      }
      if(job.large){
        if(!await Vault.persistent())throw Error('Para continuar archivos grandes después de cerrar, habilitá el almacenamiento local del navegador.');
        if(!globalThis.LargeText)throw Error('El procesador por bloques no está disponible.');
        source=null;groups=[];
        phase('anon','Procesando por bloques');
        let reviewHtml=false;
        const result=await LargeText.run(file,{job,mode:'anonymize',signal,detect:async text=>{
          if(['md','markdown'].includes(ext)&&markdownHtml.test(text))reviewHtml=true;
          const hits=await JobEngine.detect([text],signal);
          return Resguardo.mergeRanges(hits.flatMap(g=>g.occurrences),1)[0];
        },onProgress:(n,s)=>{if(!signal.aborted)meter('anon',0.98*n,s);}});
        guard(signal);job=await Vault.get('jobs',job.id);Object.assign(job,{count:result.count,state:'ready',progress:100});
        if(reviewHtml)job.note=[job.note,markdownNotice].filter(Boolean).join(' ');
        await Vault.put('jobs',job);await showReady(job,result.blob,job.normalizationNote||'');await history();return;
      }
      if(file.size<=48_000_000&&!resume)await Vault.put('pieces',{id:job.id+'/input',blob:await Vault.sealFile(job,file)});
      guard(signal);meter('anon',undefined,'Leyendo '+ext.toUpperCase()+'…');
      job.progress=0;await Vault.put('jobs',job);
      const parsed=await FormatHub.open(file,(t,fraction)=>{if(!signal.aborted)meter('anon',Number.isFinite(fraction)?20*fraction:undefined,t);},{job,signal});guard(signal);source=parsed;readComplete=true;
      if(['md','markdown'].includes(ext)&&source.blocks.some(text=>markdownHtml.test(text)))source.notices=[...(source.notices||[]),markdownNotice];
      if(!source.blocks.some(s=>s.trim()))throw Error('El archivo no contiene texto legible.');
      phase('anon','Detectando datos personales');meter('anon',20,'Buscando datos personales…');job.progress=20;await Vault.put('jobs',job);await tick();
      const savedGroups=resume?await Vault.get('pieces',job.id+'/review'):null;
      const detected=previousGroups||(savedGroups?await Vault.unseal(job,savedGroups.envelope):await JobEngine.detect(source,signal,(fraction,message)=>{if(!signal.aborted)meter('anon',20+45*fraction,message);}));guard(signal);groups=detected;
      await Vault.put('pieces',{id:job.id+'/review',envelope:await Vault.seal(job,groups)});
      job.progress=65;await Vault.put('jobs',job);phase('anon','Preparando el archivo');meter('anon',undefined,'Sustituyendo los datos y reconstruyendo el documento…');await tick();guard(signal);
      const result=await JobEngine.prepare(source,groups,job);guard(signal);
      preparedForDownload=result;
      if(FileIdentity.active){
        phase('anon','Registrando la salida');
        job.outputIntegrity=await FileIdentity.create(result.blob,{signal,onProgress:()=>{}});
      }
      phase('anon','Guardando el trabajo');meter('anon',90,'Guardando el documento y su diccionario cifrado…');job.envelope=result.envelope;job.count=result.count;job.note=[job.normalizationNote,...(source.notices||[])].filter(Boolean).join(' ');
      await Vault.put('pieces',{id:job.id+'/output',blob:result.blob});
      job.state='ready';job.progress=100;await Vault.put('jobs',job);guard(signal);visibleGroups=100;await showReady(job,result.blob);PreviewUI.set('anon',result.blocks,source.blocks);await history();
    }catch(error){if(signal.aborted)return;el('anon-meter').hidden=true;msg('anon-status',error.message||'No se pudo procesar el archivo.',true);
      if(preparedForDownload){
        Object.assign(job,{state:'ready',envelope:preparedForDownload.envelope,count:preparedForDownload.count});
        await showReady(job,preparedForDownload.blob);
        PreviewUI.set('anon',preparedForDownload.blocks,source.blocks);
        msg('anon-status','El archivo está preparado. No se pudo guardar el trabajo completo en el navegador. Descargá el archivo y su respaldo privado antes de cerrar.',true);
        return;
      }
      if(job){const stored=await Vault.get('jobs',job.id);if(stored){stored.state='failed';await Vault.put('jobs',stored);}await history();}
      if(!readComplete)await offerTextRecovery('anon',file,signal);
    }
    finally{if(anonTask?.signal===signal)end('anon');}
  }
  bindFile('anon',f=>original(f));
  async function loadReview(){
    if(!source&&current){
      const j=current,s=await Vault.get('pieces',j.id+'/input'),r=(j.hasDraft && await Vault.get('pieces',j.id+'/draft'))||await Vault.get('pieces',j.id+'/review');
      if(!s||!r)throw Error('Volvé a cargar el original para editar la selección.');
      const f=await Vault.readFile({...j,input:s.blob}),d=await FormatHub.open(f);if(current!==j)return;
      activeFile=f;source=d;groups=await Vault.unseal(j,r.envelope);
    }
  }
  function changed(){
    downloadLink('anon-download',null);el('anon-download').hidden=true;el('apply').hidden=false;
    const job=current, snapshot=groups.map(g=>({...g}));
    PreviewUI.set('anon',JobEngine.preview(source,groups,job).blocks,source.blocks);
    msg('review-status','Guardando selección…');
    draftQueue=draftQueue.catch(()=>{}).then(async()=>{
      if(!await Vault.get('jobs',job.id))return;
      await Vault.put('pieces',{id:job.id+'/draft',envelope:await Vault.seal(job,snapshot)});
      job.hasDraft=true;await Vault.put('jobs',job);
      if(current===job)msg('review-status','Selección guardada. Aplicá los cambios para descargar la nueva versión.');
    }).catch(e=>{if(current===job)msg('review-status',e.message,true);});
  }
  function renderReview(){
    const fragment=document.createDocumentFragment();
    for(const g of groups.slice(0,visibleGroups)){
      const li=document.createElement('li'),lab=document.createElement('label'),cb=document.createElement('input'),value=document.createElement('span'),type=document.createElement('span');
      li.className='review-item';lab.className='review-choice';cb.type='checkbox';cb.checked=g.checked;value.className='review-value';value.textContent=g.value;type.className='review-type';type.textContent=g.label+(g.occurrences.length>1?' × '+g.occurrences.length:'');
      cb.onchange=()=>{g.checked=cb.checked;changed();};lab.append(cb,value,type);li.append(lab);fragment.append(li);
      const hit=g.occurrences[0],text=source.blocks[hit.block],context=document.createElement('p');
      context.className='review-context';context.textContent=text.slice(Math.max(0,hit.start-45),Math.min(text.length,hit.end+45));li.append(context);
    }
    if(groups.length>visibleGroups){const li=document.createElement('li'),b=document.createElement('button');b.className='button';b.textContent='Ver más';b.onclick=()=>{visibleGroups+=100;renderReview();};li.append(b);fragment.append(li);}
    el('review-list').replaceChildren(fragment);
  }
  el('review').ontoggle=async()=>{if(el('review').open)try{await loadReview();if(source){renderReview();PreviewUI.set('anon',JobEngine.preview(source,groups,current).blocks,source.blocks);}}catch(e){msg('review-status',e.message,true);}};
  el('manual-form').onsubmit=e=>{e.preventDefault();if(!source)return;const term=el('manual').value.trim();if(!term)return;const occurrences=Resguardo.manualMatches(source.blocks,term);
    if(!occurrences.length){msg('review-status','Ese texto no aparece en el archivo.',true);return;}
    groups.unshift({value:term,label:'Manual',checked:true,occurrences});el('manual').value='';changed();renderReview();};
  el('apply').onclick=async()=>{
    await draftQueue;const prior=current,selection=groups;
    await original(activeFile,null,selection);
    if(current?.id!==prior?.id&&current?.state==='ready'){const saved=await Vault.get('jobs',prior.id);if(saved){await Vault.put('jobs',{...saved,hasDraft:false,supersededBy:current.id});await history();}}
  };
  el('anon-backup').onclick=async()=>{try{if(current)download(await Vault.backup(current),'privado-'+current.id+'.anonymizer');}catch(e){msg('anon-status',e.message,true);}};
  el('ai-note').textContent=JobEngine.prompt;
  el('verify-file').onclick=()=>el('verify-file-input').click();
  el('verify-file-input').onchange=async()=>{
    const file=el('verify-file-input').files[0];el('verify-file-input').value='';
    if(!file||!current?.inputIntegrity)return;
    el('verify-file').disabled=true;msg('verify-file-status','Comprobando el archivo…');
    try{
      const input=await FileIdentity.verify(file,current.inputIntegrity);
      let output;
      if(!input.matches&&current.outputIntegrity)output=await FileIdentity.verify(file,current.outputIntegrity);
      msg('verify-file-status',input.matches?'Coincide con el original registrado.':output?.matches?'Coincide con la salida registrada.':'El contenido es diferente del archivo registrado.',!input.matches&&!output?.matches);
    }catch(error){msg('verify-file-status',error.message,true);}
    finally{el('verify-file').disabled=false;}
  };
  if(FileIdentity.active)DesktopDisk.request('storage.status').then(status=>{
    el('desktop-status').textContent='Guardado cifrado en disco, vinculado a tu usuario de Windows. '+(status.path||'');
  }).catch(error=>{el('desktop-status').textContent=error.message;});
  el('copy-prompt').onclick=async()=>{try{await navigator.clipboard.writeText(JobEngine.prompt);msg('anon-status','Aviso copiado para pegar junto con el pedido de traducción.');}catch{window.prompt('Copiá el aviso para la IA.',JobEngine.prompt);}};
  function showIssues(issues){
    el('issues').hidden=!issues?.length;
    el('issue-list').replaceChildren(...(issues||[]).slice(0,80).map(t=>{const li=document.createElement('li');li.textContent=t;return li;}));
  }
  async function writeRepair(session){
    const {job,signal,draft,placements}=session;
    if(draft){
      try{
        const saved=await RestoreDraft.save(job,draft,placements,signal);guard(signal);
        if(saved){msg('restore-saved','Podés cerrar y retomar desde Trabajos guardados.');await history();return;}
      }catch(e){guard(signal);}
    }
    guard(signal);
    msg('restore-saved',session.stream?'Para continuar después de cerrar, volvé a elegir la misma traducción.':'Para volver después de cerrar, guardá la descarga y conservá la traducción y el respaldo privado.');
  }
  function showRestoration(session){
    const {job,file,report}=session;
    const ext=FormatHub.extOf(file);
    const missing=session.stream?(Number(report.missing)||0):(report.missing||[]).length;
    const partial=missing>0||report.complete===false||!!report.issues?.length;
    const canDownload=!!report.blob||session.stream;
    const label=partial?'parcial':'restaurado';
    resultLink('restore-download',report.blob,job,'restore',(partial?'Parcial-':'Restaurado-')+job.id+'.'+ext,session.stream);
    el('restore-result').hidden=!canDownload;
    if(canDownload)el('restore-download').querySelector('span').textContent='Descargar '+ext.toUpperCase()+' '+label;
    const already=report.present?.length||0;
    let summary=report.count+' '+(report.count===1?'dato recuperado':'datos recuperados');
    if(already)summary+=' · '+already+(already===1?' ya figuraba en la traducción':' ya figuraban en la traducción');
    if(missing)summary+=' · '+missing+(missing===1?' pendiente':' pendientes');
    else if(partial)summary+=' · Revisá las referencias restantes';
    if(report.issueCounts?.unknown)summary+=' · '+report.issueCounts.unknown+' referencias ajenas';
    phase('restore',partial?'Restauración parcial':'Restauración completa');
    meter('restore',100,summary);showIssues(report.issues);
    if(report.blocks)PreviewUI.set('restore',report.blocks);
    RepairUI.update(session,async placements=>{
      guard(session.signal);
      const next=await JobEngine.restore(session.doc,session.engineJob,{placements,allowEmpty:session.allowEmpty});guard(session.signal);
      session.placements=placements;session.report=next;await writeRepair(session);guard(session.signal);showRestoration(session);
    });
  }
  async function restore(file,chosen){
    restoreTask?.abort();restoreTask=new AbortController();const signal=restoreTask.signal;
    repairSession=null;RepairUI.clear();msg('restore-saved','');restoreFile=file;el('restore-result').hidden=el('issues').hidden=el('restore-pick').hidden=true;downloadLink('restore-download',null);
    begin('restore',file);phase('restore','Leyendo traducción');meter('restore',0,'Buscando el trabajo guardado…');
    let readComplete=false,normalizationNotice='';
    try{
      const inspected=await FileInspection.normalized(file);guard(signal);
      file=inspected.file;normalizationNotice=inspected.notice;restoreFile=file;fileCard('restore',file);
      if(file.size>LIMIT)throw Error('El máximo por archivo es de 10 GB.');
      const filenameId=file.name.match(/(?:^|[^A-F0-9])([A-F0-9]{16})(?=[^A-F0-9]|$)/i)?.[1]?.toUpperCase();
      if(filenameId&&chosen&&filenameId!==chosen)throw Error('El identificador del nombre de archivo corresponde a otro trabajo.');
      let job=chosen?await Vault.get('jobs',chosen):filenameId?await Vault.get('jobs',filenameId):null;
      let doc;
      const streamable=FormatHub.streamable.has(FormatHub.extOf(file));
      if(!(streamable && (file.size>largeThreshold||job?.large))){
        doc=await FormatHub.open(file,(t,fraction)=>{if(!signal.aborted)meter('restore',Number.isFinite(fraction)?20*fraction:undefined,t);});guard(signal);readComplete=true;
        if(doc.jobId && (chosen||filenameId) && (chosen||filenameId)!==doc.jobId)throw Error('El trabajo elegido no coincide con el identificador del archivo.');
        if(doc.jobId)job=await Vault.get('jobs',doc.jobId);
        if(!job && !doc.jobId)el('job-select').value='';
      }
      if(!job){el('restore-pick').hidden=!!(filenameId||doc?.jobId)||!allJobs.some(j=>j.envelope||j.largeResult?.anonymize||j.largeMaps);el('restore-meter').hidden=true;
        if(doc?.blocks.some(b=>/\[\[PX_[A-F0-9]{16}_\d+\]\]/.test(b))){el('restore-pick').hidden=true;msg('restore-status','Este archivo pertenece a la versión Resguardo. Podés restaurarlo allí con su clave anterior o iniciar un trabajo nuevo en Anonymizer con el original.');return;}
        msg('restore-status',filenameId||doc?.jobId?'Este trabajo no está en el navegador. Importá su respaldo privado para recuperar los datos.':'Elegí el trabajo original o importá su respaldo privado.');return;}
      guard(signal);phase('restore','Recuperando datos');meter('restore',20,'Verificando las referencias…');await tick();
      const allowEmpty=!!(filenameId===job.id||doc?.jobId===job.id||chosen===job.id);
      let draft;
      try{draft=await RestoreDraft.start(job,file,signal);}catch{guard(signal);}
      const placements=draft?.placements||[];
      const stream=streamable&&(file.size>largeThreshold||job.large);
      if(stream)readComplete=true;
      if(!stream&&!doc)doc=await FormatHub.open(file);
      let engineJob=job;
      if(!stream&&job.large){
        const map=await LargeText.nativeMap(job);
        engineJob={...job,envelope:await Vault.seal(job,map)};
      }
      if(!stream)meter('restore',undefined,'Reconstruyendo el documento con los datos originales…');
      const report=stream?await LargeText.run(file,{job,mode:'restore',signal,onProgress:(n,t)=>{if(!signal.aborted)meter('restore',20+0.7*n,t);}}):await JobEngine.restore(doc,engineJob,{placements,allowEmpty});guard(signal);
      if(stream)job=await Vault.get('jobs',job.id);guard(signal);
      if(normalizationNotice){el('restore-file-meta').textContent+=' · Extensión corregida';el('restore-file-meta').title=normalizationNotice;}
      const session={job,engineJob,file,doc,report,stream,placements,draft,signal,allowEmpty};
      repairSession=session;phase('restore','Guardando restauración');meter('restore',95,'Guardando el trabajo cifrado…');await writeRepair(session);guard(signal);showRestoration(session);
    }catch(e){if(signal.aborted)return;el('restore-meter').hidden=true;msg('restore-status',e.message||'No se pudo restaurar el archivo.',true);
      showIssues(e.issues);
      if(!readComplete)await offerTextRecovery('restore',file,signal,chosen);
    }
    finally{if(restoreTask?.signal===signal)end('restore');}
  }
  bindFile('restore',f=>restore(f));el('job-select').onchange=()=>{if(restoreFile&&el('job-select').value)restore(restoreFile,el('job-select').value);};
  el('import-backup').onchange=async()=>{const f=el('import-backup').files[0];el('import-backup').value='';if(!f)return;
    try{const job=await Vault.importBackup(f);await history();if(restoreFile)await restore(restoreFile,job.id);else msg('restore-status','Respaldo importado. Elegí el archivo traducido.');}catch(e){msg('restore-status',e.message||'Respaldo inválido.',true);}};
  document.addEventListener('paste',e=>{if(e.target.closest?.('input:not([type=file]),textarea,select,[contenteditable=true]'))return;
    const data=e.clipboardData;let f=data.files[0];if(!f){const t=data.getData('text/plain');if(!t.trim())return;f=new File([t],'Texto pegado.txt',{type:'text/plain'});}
    e.preventDefault();if(!el('panel-anon').hidden)original(f);else restore(f);});
  history().catch(e=>msg('anon-status',e.message,true));
})();
