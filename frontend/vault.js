(() => {
  'use strict';
  const utf8=new TextEncoder(), decoder=new TextDecoder();
  const cacheChunkBytes=8*1024*1024;
  const b64=bytes=>{
    let s='';
    for(let i=0;i<bytes.length;i+=12000) s+=String.fromCharCode(...bytes.subarray(i,i+12000));
    return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  };
  const bytes=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
  const random=n=>crypto.getRandomValues(new Uint8Array(n));
  const memory=new Map(['jobs','pieces','config'].map(s=>[s,new Map()]));
  const desktop=!!globalThis.DesktopDisk?.active;
  const db=desktop?Promise.resolve(null):new Promise((resolve,reject)=>{
    const req=indexedDB.open('Anonymizer-v2',1);
    req.onupgradeneeded=()=>{for(const name of ['config','jobs','pieces']) req.result.createObjectStore(name,{keyPath:'id'});};
    req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(new Error('Este navegador no permite guardar trabajos. Abrí el HTML con almacenamiento local habilitado.'));
  }).catch(()=>null);
  async function query(store,action,arg) {
    if(desktop)return DesktopDisk.query(store,action,arg);
    const database=await db;
    if(!database){
      const table=memory.get(store);
      if(action==='get')return table.get(arg);
      if(action==='getAll')return [...table.values()];
      if(action==='delete')return table.delete(arg);
      if(action==='add' && table.has(arg.id))throw new DOMException('Ya existe','ConstraintError');
      table.set(arg.id,arg);return arg.id;
    }
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(store,['get','getAll','getAllKeys'].includes(action)?'readonly':'readwrite');
      const table=tx.objectStore(store), req=arg===undefined?table[action]():table[action](arg);
      tx.oncomplete=()=>resolve(req.result);
      tx.onerror=tx.onabort=()=>reject((req.readyState==='done'&&req.error)||tx.error||new Error('No se pudo guardar el trabajo en el navegador.'));
    });
  }
  async function rewrite(store,id,replacement){
    if(desktop)return DesktopDisk.rewrite(store,id,replacement);
    const database=await db;
    if(!database){
      const table=memory.get(store), updated=replacement(table.get(id));
      if(updated)table.set(id,updated);
      return !!updated;
    }
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(store,'readwrite'), table=tx.objectStore(store), read=table.get(id);
      let edited;
      read.onsuccess=()=>{try{const next=replacement(read.result);if(next)edited=table.put(next);}
        catch(error){reject(error);tx.abort();}};
      tx.oncomplete=()=>resolve(!!edited);
      const reason=request=>request?.readyState==='done'?request.error:null;
      tx.onerror=tx.onabort=()=>reject(reason(edited)||reason(read)||tx.error||new Error('No se pudo actualizar el trabajo.'));
    });
  }
  let device;
  async function deviceKey(){
    if(!device) device=(async()=>{
      let row=await query('config','get','device');
      if(!row) {
        const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},desktop,['encrypt','decrypt']);
        try{await query('config','add',{id:'device',key});} catch(e){if(e.name!=='ConstraintError') throw e;}
        row=await query('config','get','device');
      }
      return row.key;
    })();
    return device;
  }
  async function crypt(key,input,id,encrypt){
    const iv=encrypt?random(12):input.slice(0,12);
    const p={name:'AES-GCM',iv,additionalData:utf8.encode('Anonymizer/2/'+id)};
    if(!encrypt) return new Uint8Array(await crypto.subtle.decrypt(p,key,input.subarray(12)));
    const cipher=new Uint8Array(await crypto.subtle.encrypt(p,key,input));
    const out=new Uint8Array(cipher.length+12); out.set(iv);out.set(cipher,12);return out;
  }
  const keys=new Map();
  function dataKey(job){
    if(!keys.has(job.key)) keys.set(job.key,crypto.subtle.importKey('raw',bytes(job.key),'AES-GCM',false,['encrypt','decrypt']));
    return keys.get(job.key);
  }
  async function seal(job,obj){return b64(await crypt(await dataKey(job),utf8.encode(JSON.stringify(obj)),job.id,true));}
  async function unseal(job,s){return JSON.parse(decoder.decode(await crypt(await dataKey(job),bytes(s),job.id,false)));}
  async function sealFile(job,file){return new Blob([await crypt(await dataKey(job),new Uint8Array(await file.arrayBuffer()),job.id+'/input',true)]);}
  async function readFile(job){return new File([await crypt(await dataKey(job),new Uint8Array(await job.input.arrayBuffer()),job.id+'/input',false)],job.name,{type:job.type,lastModified:job.modified});}
  async function jobKey(record){
    return {id:record.id,key:b64(await crypt(await deviceKey(),record.wrappedKey,record.id,false))};
  }
  const matchesBytes=(a,b)=>a instanceof Uint8Array&&b instanceof Uint8Array&&a.length===b.length&&a.every((value,i)=>value===b[i]);
  const sealName=async(job,name)=>b64(await crypt(await dataKey(job),utf8.encode(name),job.id+'/name',true));
  async function materialize(record){
    if(!record) return record;
    const job=await jobKey(record),{nameCipher,...fields}=record;
    if(nameCipher){
      fields.name=decoder.decode(await crypt(await dataKey(job),bytes(nameCipher),job.id+'/name',false));
    }else if(typeof record.name==='string'){
      const sealed=await sealName(job,record.name);
      try{await rewrite('jobs',job.id,latest=>{
        if(!latest || latest.nameCipher || latest.name!==record.name || !matchesBytes(latest.wrappedKey,record.wrappedKey))return;
        const {name,...safe}=latest;
        return {...safe,nameCipher:sealed};
      });}catch(error){if(error.name!=='QuotaExceededError')throw error;}
    }
    return {...fields,key:job.key};
  }

  const outputOwner=id=>/^[A-F0-9]{16}\/output$/.test(id||'')?id.slice(0,16):null;
  async function outputKey(id){
    const record=await query('jobs','get',outputOwner(id));
    return record?jobKey(record):null;
  }
  const outputChunkId=(id,generation,index)=>id+'/cache/'+generation+'/'+index;
  async function sealOutput(record,job){
    const {blob,...fields}=record,key=await dataKey(job),generation=b64(random(12));
    const chunks=[];
    for(let offset=0;offset<blob.size;offset+=cacheChunkBytes){
      const part=new Uint8Array(await blob.slice(offset,offset+cacheChunkBytes).arrayBuffer());
      chunks.push(new Blob([await crypt(key,part,outputChunkId(record.id,generation,chunks.length),true)]));
    }
    const header=b64(await crypt(key,utf8.encode(JSON.stringify({generation,type:blob.type,size:blob.size})),record.id+'/cache',true));
    return {...fields,outputCache:{header,chunks}};
  }
  async function openOutput(record,job){
    const {outputCache:{header,chunks},...fields}=record,key=await dataKey(job);
    const {generation,type,size}=JSON.parse(decoder.decode(await crypt(key,bytes(header),record.id+'/cache',false)));
    if(!Number.isSafeInteger(size)||size<0||typeof type!=='string'||!/^[A-Za-z0-9_-]{16}$/.test(generation||'')||
        !Array.isArray(chunks)||chunks.length!==Math.ceil(size/cacheChunkBytes))throw new Error('Caché de descarga inválida.');
    const parts=[];
    for(const [index,chunk] of chunks.entries()){
      const cipher=chunk instanceof Blob?new Uint8Array(await chunk.arrayBuffer()):chunk;
      const length=Math.min(cacheChunkBytes,size-index*cacheChunkBytes);
      if(!(cipher instanceof Uint8Array)||cipher.length!==length+28)throw new Error('Caché de descarga incompleta.');
      parts.push(new Blob([await crypt(key,cipher,outputChunkId(record.id,generation,index),false)]));
    }
    return {...fields,blob:new Blob(parts,{type})};
  }

  let piecesAsBytes=false;
  const asBytes=async blob=>new Uint8Array(await blob.arrayBuffer());
  function containsBlob(record){
    return record.blob instanceof Blob || record.outputCache?.chunks?.some(chunk=>chunk instanceof Blob);
  }
  async function typedPiece(record){
    const {blob,outputCache,...fields}=record;
    if(blob instanceof Blob){
      const chunks=[];
      for(let offset=0;offset<blob.size;offset+=cacheChunkBytes)chunks.push(await asBytes(blob.slice(offset,offset+cacheChunkBytes)));
      return {...fields,storedBlob:{type:blob.type,chunks}};
    }
    const chunks=[];
    for(const chunk of outputCache.chunks)chunks.push(chunk instanceof Blob?await asBytes(chunk):chunk);
    return {...fields,outputCache:{header:outputCache.header,chunks}};
  }
  async function writePiece(record,write){
    if(!containsBlob(record))return write(record);
    if(piecesAsBytes)return write(await typedPiece(record));
    try{return await write(record);}
    catch(error){
      const unsupported=error.name==='DataCloneError'||(error.name==='UnknownError'&&/blob|file data/i.test(error.message));
      if(!unsupported)throw error;
      const result=await write(await typedPiece(record));
      piecesAsBytes=true;
      return result;
    }
  }
  function openPieceBlob(record){
    if(!record.storedBlob)return record;
    const {storedBlob,...fields}=record;
    return {...fields,blob:new Blob(storedBlob.chunks,{type:storedBlob.type})};
  }
  async function materializePiece(record){
    if(!record)return record;
    const readable=openPieceBlob(record);
    if(!outputOwner(record.id))return readable;
    if(!record.outputCache&&!(readable.blob instanceof Blob))return readable;
    const job=await outputKey(record.id);
    if(!job)return undefined;
    if(record.outputCache)return openOutput(record,job);
    const encrypted=await sealOutput(readable,job);
    try{
      await writePiece(encrypted,updated=>rewrite('pieces',record.id,latest=>{
        if(!latest||latest.outputCache)return;
        const visible=openPieceBlob(latest);
        if(!(visible.blob instanceof Blob)||visible.blob.size!==readable.blob.size||visible.blob.type!==readable.blob.type)return;
        return updated;
      }));
    }catch(error){if(error.name!=='QuotaExceededError')throw error;}
    return readable;
  }
  async function persistedJob(record){
    const {key,name,...saved}=record;
    if(typeof name==='string')saved.nameCipher=await sealName(record,name);
    saved.wrappedKey=await crypt(await deviceKey(),bytes(key),record.id,true);
    return saved;
  }
  async function put(store,record){
    if(store==='jobs')return query(store,'put',await persistedJob(record));
    if(store==='pieces'){
      if(outputOwner(record.id)&&record.blob instanceof Blob){
        const job=await outputKey(record.id);
        if(!job)throw new Error('No se encontró el trabajo de esta descarga.');
        record=await sealOutput(record,job);
      }
      return writePiece(record,value=>query(store,'put',value));
    }
    return query(store,'put',record);
  }
  async function get(store,id){
    const record=await query(store,'get',id);
    return store==='jobs'?materialize(record):store==='pieces'?materializePiece(record):record;
  }
  async function all(store){
    const rows=await query(store,'getAll');
    if(store==='jobs')return Promise.all(rows.map(materialize));
    if(store==='pieces'){
      const pieces=[];
      for(const row of rows){
        const opened=await materializePiece(row);
        if(opened)pieces.push(opened);
      }
      return pieces;
    }
    return rows;
  }
  async function remove(id) {
    await query('jobs','delete',id);
    const database=await db;
    if(desktop)await DesktopDisk.removePrefix('pieces',id+'/');
    else if(!database){for(const k of memory.get('pieces').keys())if(k.startsWith(id+'/'))memory.get('pieces').delete(k);}
    else await new Promise((resolve,reject)=>{
      const tx=database.transaction('pieces','readwrite');tx.objectStore('pieces').delete(IDBKeyRange.bound(id+'/',id+'/\uffff'));
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    });
    if(globalThis.LargeText?.cleanup) await LargeText.cleanup(id);
  }
  async function make(file) {
    const id=Array.from(random(8),b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();
    return {id,key:b64(random(32)),tag:String.fromCharCode(65+parseInt(id.slice(0,2),16)%26,65+parseInt(id.slice(2,4),16)%26),
      name:file.name,ext:file.name.split('.').pop().toLowerCase(),size:file.size,modified:file.lastModified,type:file.type,created:Date.now(),state:'processing',progress:0};
  }
  async function backup(job) {
    const info={format:'Anonymizer/private',v:2,id:job.id,key:job.key,tag:job.tag,ext:job.ext,count:job.count,large:!!job.large,envelope:job.envelope};
    if(job.large && globalThis.LargeText?.backup) return LargeText.backup(job,info);
    info.binding=b64(await crypt(await dataKey(job),utf8.encode(backupIdentity(info)),job.id+'/backup',true));
    return new Blob([JSON.stringify(info)],{type:'application/octet-stream'});
  }
  const backupIdentity=data=>JSON.stringify([data.id,data.tag,data.ext,data.count,Boolean(data.large)]);
  function validMap(data) {
    if(!data || !Array.isArray(data.values) || !data.values.every(value=>typeof value==='string'&&value.length>0))return false;
    if(data.mirrors!==undefined && (!Array.isArray(data.mirrors) ||
        !data.mirrors.every(index=>Number.isInteger(index)&&index>=0&&index<data.values.length)))return false;
    if(data.markerLabels!==undefined && (!Array.isArray(data.markerLabels)||data.markerLabels.length!==data.values.length||
        !data.markerLabels.every(label=>typeof label==='string'&&label.length<=80)))return false;
    return data.contexts===undefined || (Array.isArray(data.contexts) && data.contexts.length===data.values.length &&
      data.contexts.every(context=>context && typeof context.context==='string' && context.context.length<=1000 &&
        Number.isSafeInteger(context.sourceBlock)&&context.sourceBlock>=0));
  }
  function sameMap(first,second){
    const matches=(a,b)=>a.length===b.length&&a.every((item,index)=>item===b[index]);
    return matches(first.values,second.values)&&matches(first.mirrors||[],second.mirrors||[])&&
      (!first.markerLabels||!second.markerLabels||matches(first.markerLabels,second.markerLabels));
  }
  async function importBackup(file) {
    if(globalThis.LargeText?.importBackup && await file.slice(0,2).text()==='PK') return LargeText.importBackup(file);
    if(file.size>160_000_000) throw Error('El respaldo excede la memoria disponible.');
    let data,payload;
    try{
      data=JSON.parse(await file.text());
      if(!data||data.format!=='Anonymizer/private'||data.v!==2||!/^[A-F0-9]{16}$/.test(data.id)||!/^[A-Za-z0-9_-]{43}$/.test(data.key)||
          !/^[A-Z]{1,2}$/.test(data.tag)||!/^[a-z0-9]{1,16}$/.test(data.ext)||typeof data.envelope!=='string'||
          !/^[A-Za-z0-9_-]+$/.test(data.envelope))throw new Error();
      if(data.binding!==undefined){
        if(typeof data.binding!=='string'||!/^[A-Za-z0-9_-]{32,180}$/.test(data.binding))throw new Error();
        const identity=decoder.decode(await crypt(await dataKey(data),bytes(data.binding),data.id+'/backup',false));
        if(identity!==backupIdentity(data))throw new Error();
      }
      payload=await unseal(data,data.envelope);
    }catch{throw Error('El respaldo privado es inválido o está dañado.');}
    if(!validMap(payload)||(data.count!==undefined&&data.count!==payload.values.length))
      throw Error('El respaldo no contiene un mapa válido del trabajo.');
    const reconcile=async(raw)=>{
      const existing=await materialize(raw);
      if(existing.key!==data.key||existing.tag!==data.tag||existing.ext!==data.ext||existing.largeMaps)
        throw Error('Existe otro trabajo con ese identificador.');
      if(existing.envelope){
        const active=await unseal(existing,existing.envelope);
        if(!validMap(active)||!sameMap(active,payload))throw Error('El respaldo corresponde a otra revisión de este trabajo. Se conservó el trabajo guardado.');
        return existing;
      }
      const merged={...existing,envelope:data.envelope,count:payload.values.length};
      const encoded=await persistedJob(merged);
      const changed=await rewrite('jobs',data.id,latest=>{
        if(latest&&!latest.envelope&&matchesBytes(latest.wrappedKey,raw.wrappedKey))return encoded;
      });
      if(!changed)throw Error('El trabajo cambió mientras se importaba el respaldo. Volvé a intentarlo.');
      return merged;
    };
    const existing=await query('jobs','get',data.id);
    if(existing)return reconcile(existing);
    const imported={id:data.id,tag:data.tag,key:data.key,ext:data.ext,count:payload.values.length,envelope:data.envelope,
      name:'Respaldo importado',created:Date.now(),state:'imported',progress:100};
    try{await query('jobs','add',await persistedJob(imported));}
    catch(error){
      if(error.name!=='ConstraintError')throw error;
      const winner=await query('jobs','get',data.id);
      if(!winner)throw Error('El trabajo cambió mientras se importaba el respaldo. Volvé a intentarlo.');
      return reconcile(winner);
    }
    return imported;
  }
  globalThis.Vault={get,put,all,make,remove,backup,importBackup,seal,unseal,sealFile,readFile,b64,bytes,persistent:async()=>desktop||!!(await db)};
})();
