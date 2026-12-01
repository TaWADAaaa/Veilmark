(() => {
  'use strict';
  const enc=new TextEncoder(), dec=new TextDecoder();
  const extToMime={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',jfif:'image/jpeg',webp:'image/webp',bmp:'image/bmp'};
  const table=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=(n&1)?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
  function crc(data){let s=0xffffffff;for(const b of data)s=table[(s^b)&255]^(s>>>8);return (s^0xffffffff)>>>0;}
  const hash=async blob=>Vault.b64(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())));
  function pngChunk(type,data){
    const out=new Uint8Array(data.length+12),v=new DataView(out.buffer);v.setUint32(0,data.length);out.set(enc.encode(type),4);out.set(data,8);v.setUint32(8+data.length,crc(out.subarray(4,8+data.length)));return out;
  }
  async function packageImage(blob,ext,meta){
    const zip=fflate.gzipSync(enc.encode(JSON.stringify({...meta,hash:await hash(blob)}))),prefix=enc.encode('ANZ2');
    if(ext==='png') return new Blob([blob.slice(0,-12),pngChunk('anZr',zip),blob.slice(-12)],{type:blob.type});
    if(['jpg','jpeg','jfif'].includes(ext)){
      const chunks=[blob.slice(0,2)];
      for(let i=0;i<zip.length;i+=64000){const part=zip.subarray(i,i+64000),len=part.length+6; chunks.push(Uint8Array.of(255,254,len>>8,len&255),prefix,part);}
      return new Blob([...chunks,blob.slice(2)],{type:blob.type});
    }
    if(ext==='webp'){
      const extra=new Uint8Array(8+zip.length+(zip.length%2)),v=new DataView(extra.buffer);extra.set(prefix);v.setUint32(4,zip.length,true);extra.set(zip,8);
      const size=new Uint8Array(4);new DataView(size.buffer).setUint32(0,blob.size+extra.length-8,true);
      return new Blob([blob.slice(0,4),size,blob.slice(8),extra],{type:blob.type});
    }
    if(ext==='bmp'){
      const footer=new Uint8Array(8),size=new Uint8Array(4);
      new DataView(footer.buffer).setUint32(0,zip.length,true);footer.set(prefix,4);
      new DataView(size.buffer).setUint32(0,blob.size+zip.length+8,true);
      return new Blob([blob.slice(0,2),size,blob.slice(6),zip,footer],{type:blob.type});
    }
    return blob;
  }
  async function unpack(file,ext){
    const data=new Uint8Array(await file.arrayBuffer()),v=new DataView(data.buffer),is=(p,s)=>p+s.length<=data.length && s===dec.decode(data.subarray(p,p+s.length));
    let raw, stripped;
    if(ext==='png' && data[0]===137){
      let pos=8;
      while(pos+12<=data.length){const n=v.getUint32(pos);if(pos+n+12>data.length)break;
        if(is(pos+4,'anZr')){raw=data.subarray(pos+8,pos+8+n);stripped=new Blob([file.slice(0,pos),file.slice(pos+12+n)]);break;}pos+=n+12;}
    } else if(['jpg','jpeg','jfif'].includes(ext)) {
      const parts=[];let p=2;
      while(p+8<data.length && data[p]===255 && data[p+1]===254 && is(p+4,'ANZ2')){const n=v.getUint16(p+2);if(n<6||p+n+2>data.length)break;parts.push(data.subarray(p+8,p+n+2));p+=n+2;}
      if(parts.length){raw=new Uint8Array(await new Blob(parts).arrayBuffer());stripped=new Blob([file.slice(0,2),file.slice(p)]);}
    } else if(ext==='bmp'&&data.length>62&&is(data.length-4,'ANZ2')){
      const size=v.getUint32(data.length-8,true),p=data.length-8-size;
      if(p>=54){const old=new Uint8Array(4);new DataView(old.buffer).setUint32(0,p,true);raw=data.subarray(p,p+size);stripped=new Blob([file.slice(0,2),old,file.slice(6,p)]);}
    } else if(ext==='webp'&&is(8,'WEBP')){
      let p=12;while(p+8<=data.length){const n=v.getUint32(p+4,true);if(p+8+n>data.length)break;
        if(is(p,'ANZ2')){raw=data.subarray(p+8,p+8+n);const size=new Uint8Array(4);new DataView(size.buffer).setUint32(0,p-8,true);stripped=new Blob([file.slice(0,4),size,file.slice(8,p)]);break;}p+=8+n+n%2;}
    }
    if(!raw || raw.length<18 || raw.length>8_000_000) return null;
    const size=new DataView(raw.buffer,raw.byteOffset+raw.length-4,4).getUint32(0,true);
    if(size>24_000_000) return null;
    try{
      const meta=JSON.parse(dec.decode(fflate.gunzipSync(raw,{out:new Uint8Array(size)})));
      if(meta.hash===await hash(stripped) && Array.isArray(meta.lines) && meta.lines.every(l=>typeof l.text==='string'&&['x','y','w','h'].every(k=>Number.isFinite(l[k])))) return meta;
    }catch{}
    return null;
  }
  function bmp(canvas){
    const {width:w,height:h}=canvas,row=Math.ceil(w*3/4)*4,out=new Uint8Array(54+row*h),v=new DataView(out.buffer);
    out.set([66,77]);v.setUint32(2,out.length,true);v.setUint32(10,54,true);v.setUint32(14,40,true);v.setInt32(18,w,true);v.setInt32(22,h,true);v.setUint16(26,1,true);v.setUint16(28,24,true);
    const pixels=canvas.getContext('2d').getImageData(0,0,w,h).data;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const j=4*(y*w+x),k=54+(h-y-1)*row+3*x;out.set([pixels[j+2],pixels[j+1],pixels[j]],k);}
    return new Blob([out],{type:'image/bmp'});
  }
  async function open(file,progress){
    const ext=file.name.split('.').pop().toLowerCase(),meta=await unpack(file,ext);
    let lines,width,height;
    if(meta && meta.width>0 && meta.height>0 && meta.width*meta.height<=18_000_000){({lines,width,height}=meta);}
    else{
      const bitmap=await createImageBitmap(file);
      try {
        const scale=Math.min(1,Math.sqrt(18_000_000/(bitmap.width*bitmap.height)));
        width=Math.max(1,Math.round(bitmap.width*scale));height=Math.max(1,Math.round(bitmap.height*scale));
        const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;canvas.getContext('2d').drawImage(bitmap,0,0,width,height);
        const reader=await VisualFormats.ocrEngine(progress);
        try{
          const result=await reader.recognize(canvas,{}, {blocks:true,text:true});
          lines=(result.data.blocks||[]).flatMap(b=>b.paragraphs).flatMap(p=>p.lines).map(l=>({text:l.text.trim(),x:l.bbox.x0,y:l.bbox.y0,w:l.bbox.x1-l.bbox.x0,h:l.bbox.y1-l.bbox.y0})).filter(l=>l.text);
        }finally{await reader.terminate();}
      }finally{bitmap.close();}
    }
    if(!lines?.length)throw Error('La imagen no contiene texto que el reconocimiento pueda leer.');
    return {ext,jobId:meta?.id,envelope:meta?.envelope,blocks:lines.map(l=>l.text),
      notices:['Se recompuso el texto reconocido sobre fondo blanco en su posición. Revisá la lectura de nombres y números.'],
      async save(edits,options={}){
        const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
        const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,width,height);ctx.fillStyle='#181818';ctx.textBaseline='top';
        const updated=lines.map((l,i)=>({...l,text:Resguardo.replaceRanges(l.text,edits[i]||[])}));
        for(const line of updated){ctx.font=Math.max(5,line.h*1.07)+'px Arial';ctx.fillText(line.text,line.x,line.y,Math.max(1,width-line.x));}
        const raw=ext==='bmp'?bmp(canvas):await new Promise((resolve,reject)=>canvas.toBlob(x=>x?resolve(x):reject(Error('No se pudo crear la imagen.')),extToMime[ext],.95));
        if(raw.type!==extToMime[ext])throw Error('Este navegador carece de un codificador para ese formato de imagen.');
        return options.jobId?packageImage(raw,ext,{id:options.jobId,envelope:options.envelope,guide:options.instruction,width,height,lines:updated}):raw;
      }};
  }
  globalThis.BitmapFormats={open,extensions:Object.keys(extToMime)};
})();
