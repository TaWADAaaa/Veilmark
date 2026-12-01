(() => {
  'use strict';
  const blockSize=4*1024*1024,algorithm='SHA256-BLOCKS-4M-V1';
  const hex=buffer=>Array.from(new Uint8Array(buffer),byte=>byte.toString(16).padStart(2,'0')).join('');
  async function fingerprint(file,{signal,onProgress=()=>{}}={}){
    const prefix=new TextEncoder().encode(algorithm+'\n'+file.size+'\n');
    const hashes=new Uint8Array(prefix.length+32*Math.ceil(file.size/blockSize));hashes.set(prefix);
    let cursor=prefix.length;
    onProgress(0);
    for(let offset=0;offset<file.size;offset+=blockSize){
      signal?.throwIfAborted();
      const end=Math.min(file.size,offset+blockSize),bytes=await file.slice(offset,end).arrayBuffer();
      const hash=await crypto.subtle.digest('SHA-256',bytes);signal?.throwIfAborted();
      hashes.set(new Uint8Array(hash),cursor);cursor+=32;onProgress(end/file.size);
    }
    return {algorithm,bytes:file.size,digest:hex(await crypto.subtle.digest('SHA-256',hashes))};
  }
  async function create(file,options={}){
    const mark=await fingerprint(file,options);options.signal?.throwIfAborted();
    const signature=await DesktopDisk.request('integrity.signDigest',mark);
    return {fingerprint:mark,signature,createdAt:new Date().toISOString()};
  }
  async function verify(file,record,options={}){
    if(!record?.fingerprint||record.fingerprint.algorithm!==algorithm)return {matches:false,reason:'missing'};
    const actual=await fingerprint(file,options);
    if(actual.bytes!==record.fingerprint.bytes||actual.digest!==record.fingerprint.digest)return {matches:false,reason:'different'};
    const checked=await DesktopDisk.request('integrity.verifyDigest',{...record.signature,...record.fingerprint});
    return {matches:checked.valid,localSigner:checked.localSigner,reason:checked.valid?'verified':'signature'};
  }
  globalThis.FileIdentity={active:!!globalThis.DesktopDisk?.active,fingerprint,create,verify};
})();
