(() => {
  'use strict';
  const supported=new Set(['docx','xlsx','pptx','odt','ods','odp','odg','ott','ots','otp','epub']);
  const maxXml=140_000_000,maxPart=64_000_000;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const view=bytes=>new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const signature={end:0x06054b50, locator:0x07064b50, end64:0x06064b50, central:0x02014b50, local:0x04034b50, descriptor:0x08074b50};
  const max32=0xffffffff;
  const crcTable=Uint32Array.from({length:256},(_,index)=>{
    for(let bit=0;bit<8;bit++)index=(index&1)?0xedb88320^(index>>>1):index>>>1;
    return index>>>0;
  });
  const corrupt=()=>Error('El índice o los datos del archivo ZIP están dañados.');
  const equal=(a,b)=>a.length===b.length&&a.every((value,index)=>value===b[index]);
  const invalidMember=/[\\:\x00-\x1f\x7f]|(?:^|\/)(?:\.{1,2}|__proto__|constructor|prototype)(?:\/|$)/iu;

  function memberKey(name){
    if(typeof name!=='string'||!name||name.startsWith('/')||name.includes('//')||invalidMember.test(name))
      throw Error('Ruta interna ZIP inválida.');
    return name.replace(/\/$/u,'').normalize('NFC').toLowerCase();
  }
  function membersTotal(current,entry,limit=maxXml){
    if(!Number.isSafeInteger(entry.originalSize)||entry.originalSize<0||entry.originalSize>maxPart||
       !Number.isSafeInteger(entry.size)||entry.size<0||entry.size>maxPart||current+entry.originalSize>limit)
      throw Error('El archivo contiene demasiados datos para reconstruirlo en memoria.');
    return current+entry.originalSize;
  }
  function readBig(record,offset){
    const value=record.getBigUint64(offset,true);
    if(value>BigInt(Number.MAX_SAFE_INTEGER))throw corrupt();
    return Number(value);
  }
  function zip64(extras,required){
    const fields=view(extras);
    for(let offset=0;offset+4<=extras.length;){
      const type=fields.getUint16(offset,true),length=fields.getUint16(offset+2,true);
      const from=offset+4,end=from+length;
      if(end>extras.length)throw corrupt();
      if(type===1){
        if(length<required*8)throw corrupt();
        return Array.from({length:required},(_,index)=>readBig(fields,from+index*8));
      }
      offset=end;
    }
    throw corrupt();
  }
  function unpack(raw,record){
    const {originalSize,compression,checksum}=record;
    let bytes=raw;
    if(compression===8){
      bytes=new Uint8Array(originalSize);
      let filled=0;
      const expansion=new fflate.Inflate(chunk=>{
        if(chunk.length>originalSize-filled)throw corrupt();
        bytes.set(chunk,filled);filled+=chunk.length;
      });
      if(!raw.length)throw corrupt();
      for(let offset=0;offset<raw.length;offset+=4096){
        const end=Math.min(raw.length,offset+4096);
        expansion.push(raw.subarray(offset,end),end===raw.length);
      }
      if(filled!==originalSize)throw corrupt();
    }
    if(bytes.length!==originalSize)throw corrupt();
    let crc=0xffffffff;
    for(const octet of bytes)crc=crcTable[(crc^octet)&255]^(crc>>>8);
    if(((crc^0xffffffff)>>>0)!==checksum)throw Error('Una entrada ZIP no coincide con su suma de comprobación.');
    return bytes;
  }
  async function index(file,{maxEntries=90000}={}){
    const reader=async(offset,length)=>{
      if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<0||offset+length>file.size)throw corrupt();
      const data=new Uint8Array(await file.slice(offset,offset+length).arrayBuffer());
      if(data.length!==length)throw corrupt();
      return data;
    };
    const length=Math.min(65557,file.size),tailStart=file.size-length,tail=await reader(tailStart,length),endView=view(tail);
    let end=tail.length-22;
    for(;end>=0;end--)if(endView.getUint32(end,true)===signature.end&&end+22+endView.getUint16(end+20,true)===length)break;
    if(end<0)throw Error('El contenedor no tiene un directorio ZIP válido.');
    if(endView.getUint16(end+4,true)||endView.getUint16(end+6,true))throw Error('El lector ZIP requiere un único archivo.');
    let count=endView.getUint16(end+10,true),size=endView.getUint32(end+12,true),start=endView.getUint32(end+16,true);
    let directoryEnd=tailStart+end;
    if(count===65535||size===max32||start===max32){
      const locatorStart=directoryEnd-20;
      const locator=view(await reader(locatorStart,20));
      if(locator.getUint32(0,true)!==signature.locator||locator.getUint32(4,true)||locator.getUint32(16,true)!==1)throw corrupt();
      directoryEnd=readBig(locator,8);
      const record=view(await reader(directoryEnd,56));
      const recordSize=readBig(record,4);
      if(record.getUint32(0,true)!==signature.end64||recordSize<44||directoryEnd+12+recordSize!==locatorStart||
          record.getUint32(16,true)||record.getUint32(20,true))throw corrupt();
      count=readBig(record,32);size=readBig(record,40);start=readBig(record,48);
      if(count!==readBig(record,24))throw corrupt();
    }else if(count!==endView.getUint16(end+8,true))throw corrupt();
    if(size>32_000_000||count>maxEntries)throw Error('El directorio ZIP supera la capacidad del lector.');
    if(start+size!==directoryEnd||count*46>size)throw corrupt();
    const directory=await reader(start,size),records=view(directory),names=new Set(),offsets=new Set(),members=[];
    let offset=0;
    for(let index=0;index<count;index++){
      const row=offset;
      if(row+46>size||records.getUint32(row,true)!==signature.central)throw corrupt();
      const flags=records.getUint16(row+8,true),compression=records.getUint16(row+10,true);
      const nameLength=records.getUint16(row+28,true),extraLength=records.getUint16(row+30,true),commentLength=records.getUint16(row+32,true);
      const nameStart=row+46,extraStart=nameStart+nameLength,endExtra=extraStart+extraLength;
      offset=endExtra+commentLength;
      if(!nameLength||offset>size||records.getUint16(row+34,true))throw corrupt();
      const rawName=directory.subarray(nameStart,extraStart),name=decoder.decode(rawName);
      const canonical=memberKey(name);
      if(names.has(canonical))throw Error('El ZIP contiene rutas internas duplicadas.');
      names.add(canonical);
      let originalSize=records.getUint32(row+24,true),packed=records.getUint32(row+20,true),local=records.getUint32(row+42,true);
      const wide=originalSize===max32||packed===max32;
      if(wide||local===max32){
        const required=[originalSize,packed,local].filter(value=>value===max32).length;
        const extra=zip64(directory.subarray(extraStart,endExtra),required);
        if(originalSize===max32)originalSize=extra.shift();
        if(packed===max32)packed=extra.shift();
        if(local===max32)local=extra.shift();
      }
      if(local+30+nameLength+packed>start||offsets.has(local))throw corrupt();
      offsets.add(local);
      members.push({name,rawName,flags,compression,originalSize,size:packed,local,wide,checksum:records.getUint32(row+16,true)});
    }
    if(offset!==size)throw corrupt();
    const byOffset=[...members].sort((a,b)=>a.local-b.local);
    for(const [i,member] of byOffset.entries()){
      member.before=byOffset[i+1]?.local??start;
      if(member.local+30+member.rawName.length+member.size>member.before)throw corrupt();
    }
    const read=async(record)=>{
      membersTotal(0,record);
      if((record.flags&~0x080e)||![0,8].includes(record.compression))
        throw Error('El contenedor contiene texto cifrado o una compresión incompatible.');
      if(record.compression===0&&record.size!==record.originalSize)throw corrupt();
      const local=view(await reader(record.local,30));
      if(local.getUint32(0,true)!==signature.local||local.getUint16(6,true)!==record.flags||
          local.getUint16(8,true)!==record.compression||local.getUint16(26,true)!==record.rawName.length)throw corrupt();
      const extraLength=local.getUint16(28,true),nameStart=record.local+30,extraStart=nameStart+record.rawName.length;
      const dataStart=extraStart+extraLength,dataEnd=dataStart+record.size;
      if(dataEnd>record.before||!equal(record.rawName,await reader(nameStart,record.rawName.length)))throw corrupt();
      const descriptor=Boolean(record.flags&8);
      if(!descriptor){
        const packed=local.getUint32(18,true),original=local.getUint32(22,true);
        const required=[original,packed].filter(value=>value===max32).length;
        const sizes=required?zip64(await reader(extraStart,extraLength),required):[];
        if(local.getUint32(14,true)!==record.checksum||(original===max32?sizes.shift():original)!==record.originalSize||
            (packed===max32?sizes.shift():packed)!==record.size)throw corrupt();
      }else{
        const wide=record.wide||local.getUint32(18,true)===max32||local.getUint32(22,true)===max32;
        const rest=wide?20:12;
        if(dataEnd+rest>record.before)throw corrupt();
        const tailLength=Math.min(rest+4,record.before-dataEnd),tail=view(await reader(dataEnd,tailLength));
        const match=offset=>offset+rest<=tailLength&&tail.getUint32(offset,true)===record.checksum&&
          (wide?readBig(tail,offset+4):tail.getUint32(offset+4,true))===record.size&&
          (wide?readBig(tail,offset+12):tail.getUint32(offset+8,true))===record.originalSize;
        if(!match(0)&&!(tail.getUint32(0,true)===signature.descriptor&&match(4)))throw corrupt();
      }
      return unpack(await reader(dataStart,record.size),record);
    };
    return {members,read};
  }
  async function thin(file,progress=()=>{}){
    const archive=await index(file),entries=Object.create(null);
    let total=0;
    for(const [i,record] of archive.members.entries()){
      const {name}=record;
      if(!(/(?:\.xml|\.rels|\.opf|\.x?html?)$/i.test(name)||name==='mimetype')){
        if(/^word\/media\//.test(name)&&!name.endsWith('/'))entries[name]=new Uint8Array(0);
        continue;
      }
      total=membersTotal(total,record);
      entries[name]=await archive.read(record);
      if(i%25===0)progress('Leyendo la estructura del contenedor · '+Math.round(100*i/archive.members.length)+' %');
    }
    return new File([fflate.zipSync(entries,{level:1})],file.name,{type:file.type,lastModified:file.lastModified});
  }
  globalThis.ZipRanges={supported,thin,index,memberKey,membersTotal};
})();
