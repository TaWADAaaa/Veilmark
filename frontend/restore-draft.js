(() => {
  'use strict';
  const maxCachedBytes=48_000_000;
  let saves=Promise.resolve();
  const key=job=>job.id+'/restore-translation';
  async function read(job){
    const row=await Vault.get('pieces',key(job));
    if(!row)return null;
    const metadata=await Vault.unseal(job,row.envelope);
    return {...metadata,blob:row.blob};
  }
  async function start(job,file,signal){
    if(file.size>maxCachedBytes || !await Vault.persistent())return null;
    const bytes=await file.arrayBuffer();
    const digest=Vault.b64(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
    await saves.catch(()=>{});
    const previous=await read(job);
    signal.throwIfAborted();
    if(previous?.digest===digest && previous.version===(job.envelope||job.tag).slice(-40)){
      return {...previous,name:file.name};
    }
    return {digest,version:(job.envelope||job.tag).slice(-40),name:file.name,type:file.type,modified:file.lastModified,textRecovered:!!file.textRecovered,
      blob:await Vault.sealFile(job,file),placements:[]};
  }
  function save(job,draft,placements,signal){
    if(!draft)return Promise.resolve(false);
    const write=async()=>{
      signal.throwIfAborted();
      const latest=await Vault.get('jobs',job.id);
      if(!latest)return false;
      const {blob,...metadata}=draft;
      const envelope=await Vault.seal(job,{...metadata,placements});
      signal.throwIfAborted();
      await Vault.put('pieces',{id:key(job),blob,envelope});
      if(!latest.restoreDraft)await Vault.put('jobs',{...latest,restoreDraft:true});
      return true;
    };
    saves=saves.catch(()=>{}).then(write);
    return saves;
  }
  async function reopen(job){
    const draft=await read(job);
    if(!draft?.blob)throw Error('Elegí de nuevo el archivo traducido para continuar.');
    const file=await Vault.readFile({...job,name:draft.name,type:draft.type,modified:draft.modified,input:draft.blob});
    if(draft.textRecovered)Object.defineProperty(file,'textRecovered',{value:true});
    return file;
  }
  globalThis.RestoreDraft={start,save,reopen};
})();
