(() => {
  'use strict';
  const active=!!(globalThis.VeilmarkDesktop&&globalThis.chrome?.webview);
  if(!active){globalThis.DesktopDisk={active:false};return;}
  const pending=new Map(),encoder=new TextEncoder(),blockSize=4*1024*1024;
  function error(info){return new DOMException(info?.message||'No se pudo acceder al almacenamiento cifrado.',info?.name||'OperationError');}
  chrome.webview.addEventListener('message',event=>{
    const reply=event.data,entry=pending.get(reply?.id);
    if(!entry)return;
    pending.delete(reply.id);clearTimeout(entry.timer);
    if(reply.ok)entry.resolve(reply.result);else entry.reject(error(reply.error));
  });
  function request(type,payload={}){
    const id=crypto.randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(error({message:'El almacenamiento no respondió. El archivo original sigue disponible.'}));},90000);
      pending.set(id,{resolve,reject,timer});
      try{chrome.webview.postMessage({id,type,payload,nonce:VeilmarkDesktop.nonce});}
      catch(reason){clearTimeout(timer);pending.delete(id);reject(reason);}
    });
  }
  function base64(bytes){
    const parts=[];
    for(let offset=0;offset<bytes.length;offset+=12000)parts.push(String.fromCharCode(...bytes.subarray(offset,offset+12000)));
    return btoa(parts.join(''));
  }
  const bytes=text=>Uint8Array.from(atob(text),character=>character.charCodeAt(0));
  const keyFor=(store,id)=>'records/'+store+'/'+id;
  const blobPrefix=key=>'blobs/'+base64(encoder.encode(key)).replace(/[+/=]/gu,character=>({'+':'-','/':'_','=':''})[character])+'/';
  async function encode(value,root,written,depth=0){
    if(depth>80)throw error({message:'El registro es demasiado complejo.'});
    if(value===undefined)return ['undefined'];
    if(value===null||['string','number','boolean'].includes(typeof value))return ['value',value];
    if(value instanceof Uint8Array)return ['bytes',base64(value)];
    if(value instanceof ArrayBuffer)return ['buffer',base64(new Uint8Array(value))];
    if(value instanceof CryptoKey){
      if(value.algorithm.name!=='AES-GCM')throw error({message:'Tipo de clave no compatible.'});
      return ['key',base64(new Uint8Array(await crypto.subtle.exportKey('raw',value)))];
    }
    if(value instanceof Blob){
      const prefix=blobPrefix(root)+crypto.randomUUID()+'/',parts=[];
      for(let offset=0;offset<value.size;offset+=blockSize){
        const key=prefix+parts.length;
        const content=base64(new Uint8Array(await value.slice(offset,offset+blockSize).arrayBuffer()));
        await request('disk.put',{key,value:content,onlyIfMissing:true});
        written.push(key);parts.push(key);
      }
      return ['blob',{type:value.type,size:value.size,parts}];
    }
    if(Array.isArray(value)){
      const result=[];
      for(const item of value)result.push(await encode(item,root,written,depth+1));
      return ['array',result];
    }
    if(typeof value==='object'){
      const result=[];
      for(const [key,item] of Object.entries(value))result.push([key,await encode(item,root,written,depth+1)]);
      return ['object',result];
    }
    throw error({message:'No se pudo guardar un valor de este trabajo.'});
  }
  async function decode(node,root,depth=0){
    if(depth>80||!Array.isArray(node))throw error({message:'El registro cifrado tiene una estructura inválida.'});
    const [type,value]=node;
    if(type==='value')return value;
    if(type==='undefined')return undefined;
    if(type==='bytes')return bytes(value);
    if(type==='buffer')return bytes(value).buffer;
    if(type==='key')return crypto.subtle.importKey('raw',bytes(value),'AES-GCM',false,['encrypt','decrypt']);
    if(type==='array'){
      const result=[];
      for(const item of value)result.push(await decode(item,root,depth+1));
      return result;
    }
    if(type==='object'){
      const result=Object.create(null);
      for(const [key,item] of value)result[key]=await decode(item,root,depth+1);
      return result;
    }
    if(type==='blob'){
      if(!Number.isSafeInteger(value.size)||value.size<0||!Array.isArray(value.parts)||value.parts.length!==Math.ceil(value.size/blockSize))
        throw error({message:'El archivo cifrado está incompleto.'});
      const parts=[];
      for(const [index,key] of value.parts.entries()){
        if(typeof key!=='string'||!key.startsWith(blobPrefix(root)))throw error({message:'Una parte del archivo no corresponde a este trabajo.'});
        const stored=await request('disk.get',{key});
        if(stored.value===null)throw error({message:'Falta una parte del archivo guardado.'});
        const part=bytes(stored.value);
        if(part.length!==Math.min(blockSize,value.size-index*blockSize))throw error({message:'Una parte del archivo tiene un tamaño incorrecto.'});
        parts.push(new Blob([part]));
      }
      return new Blob(parts,{type:value.type});
    }
    throw error({message:'El registro cifrado usa una versión incompatible.'});
  }
  async function read(key){
    const stored=await request('disk.get',{key});
    if(stored.value===null)return {value:undefined,revision:null};
    const parsed=JSON.parse(stored.value);
    if(parsed.format!=='Veilmark/disk-v1')throw error({message:'El registro cifrado usa una versión incompatible.'});
    return {value:await decode(parsed.value,key),revision:stored.revision};
  }
  async function write(key,value,options={}){
    const written=[];
    try{
      const content=JSON.stringify({format:'Veilmark/disk-v1',value:await encode(value,key,written)});
      return await request('disk.put',{key,value:content,...options});
    }catch(reason){
      for(const blobKey of written){try{await request('disk.delete',{key:blobKey});}catch{}}
      throw reason;
    }
  }
  async function remove(key){
    await request('disk.delete',{key});
    const parts=await request('disk.keys',{prefix:blobPrefix(key)});
    for(const part of parts)await request('disk.delete',{key:part});
  }
  async function query(store,action,arg){
    if(!['jobs','pieces','config'].includes(store))throw error({message:'Almacén no compatible.'});
    if(action==='get')return (await read(keyFor(store,arg))).value;
    if(action==='put'||action==='add'){
      await write(keyFor(store,arg.id),arg,action==='add'?{onlyIfMissing:true}:{});
      return arg.id;
    }
    if(action==='delete'){await remove(keyFor(store,arg));return;}
    if(action==='getAll'||action==='getAllKeys'){
      const prefix='records/'+store+'/',keys=await request('disk.keys',{prefix});
      if(action==='getAllKeys')return keys.map(key=>key.slice(prefix.length));
      const rows=[];
      for(const key of keys){const row=await read(key);if(row.value!==undefined)rows.push(row.value);}
      return rows;
    }
    throw error({message:'Operación no compatible.'});
  }
  async function rewrite(store,id,replacement){
    const key=keyFor(store,id);
    for(let attempt=0;attempt<8;attempt++){
      const before=await read(key),next=replacement(before.value);
      if(!next)return false;
      try{await write(key,next,{expectedRevision:before.revision});return true;}
      catch(reason){if(reason.name!=='ConflictError')throw reason;}
    }
    throw error({message:'El trabajo cambió mientras se guardaba. Volvé a intentarlo.'});
  }
  async function removePrefix(store,idPrefix){
    const keys=await request('disk.keys',{prefix:keyFor(store,idPrefix)});
    for(const key of keys)await remove(key);
  }
  globalThis.DesktopDisk={active,request,query,rewrite,removePrefix};
})();
