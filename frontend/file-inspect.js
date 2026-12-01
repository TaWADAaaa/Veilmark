(() => {
  'use strict';
  const decoder=new TextDecoder();
  const signature=(bytes,...expected)=>expected.every((value,index)=>bytes[index]===value);
  async function zipType(file){
    const tail=new Uint8Array(await file.slice(Math.max(0,file.size-65557)).arrayBuffer());
    const end=new DataView(tail.buffer);
    let index=tail.length-22;
    for(;index>=0;index--){
      if(end.getUint32(index,true)===0x06054b50&&index+22+end.getUint16(index+20,true)===tail.length)break;
    }
    if(index<0)return null;
    const count=end.getUint16(index+10,true),length=end.getUint32(index+12,true),offset=end.getUint32(index+16,true);
    if(count>10000||length>2_000_000||offset+length>file.size)return null;
    const bytes=new Uint8Array(await file.slice(offset,offset+length).arrayBuffer());
    const view=new DataView(bytes.buffer),names=new Set();
    let cursor=0;
    for(let item=0;item<count;item++){
      if(cursor+46>bytes.length||view.getUint32(cursor,true)!==0x02014b50)return null;
      const nameLength=view.getUint16(cursor+28,true),extra=view.getUint16(cursor+30,true),comment=view.getUint16(cursor+32,true);
      const stop=cursor+46+nameLength+extra+comment;
      if(stop>bytes.length)return null;
      const name=decoder.decode(bytes.subarray(cursor+46,cursor+46+nameLength));
      names.add(name);cursor=stop;
    }
    if(names.has('word/document.xml'))return 'docx';
    if(names.has('xl/workbook.xml'))return 'xlsx';
    if(names.has('ppt/presentation.xml'))return 'pptx';
    // ODF and EPUB identify their type in the uncompressed, first mimetype entry.
    const head=new Uint8Array(await file.slice(0,512).arrayBuffer());
    const text=decoder.decode(head);
    const od=/application\/vnd\.oasis\.opendocument\.(text-template|spreadsheet-template|presentation-template|text|spreadsheet|presentation|graphics)(?=[\x00-\x20P])/u.exec(text)?.[1];
    const odf={'text-template':'ott','spreadsheet-template':'ots','presentation-template':'otp',text:'odt',spreadsheet:'ods',presentation:'odp',graphics:'odg'};
    if(od&&names.has('content.xml'))return odf[od];
    if(text.includes('application/epub+zip')&&names.has('META-INF/container.xml'))return 'epub';
    return null;
  }
  async function identify(file){
    const head=new Uint8Array(await file.slice(0,4096).arrayBuffer());
    const text=decoder.decode(head);
    let ext=null;
    if(/(?:^|[\r\n])%PDF-\d\.\d/u.test(text.slice(0,1024)))ext='pdf';
    else if(signature(head,137,80,78,71,13,10,26,10))ext='png';
    else if(signature(head,255,216,255))ext='jpg';
    else if(/^GIF8[79]a/u.test(text))ext='gif';
    else if(signature(head,73,73,42,0)||signature(head,77,77,0,42))ext='tiff';
    else if(signature(head,66,77))ext='bmp';
    else if(text.startsWith('RIFF')&&text.slice(8,12)==='WEBP')ext='webp';
    else if(signature(head,80,75,3,4))ext=await zipType(file);
    const declared=file.name.split('.').pop().toLowerCase();
    if((ext==='jpg'&&['jpg','jpeg','jfif'].includes(declared))||(ext==='tiff'&&['tif','tiff'].includes(declared)))ext=declared;
    return ext&&ext!==declared?{ext,notice:'El contenido es '+ext.toUpperCase()+'. La descarga usa esa extensión.'}:null;
  }
  async function normalized(file,{asText=false}={}){
    if(asText||file.textRecovered)return {file,notice:'Se recuperó el contenido legible en TXT. Revisá el texto antes de compartirlo.'};
    const result=await identify(file);
    if(!result)return {file,notice:''};
    const stem=file.name.includes('.')?file.name.slice(0,file.name.lastIndexOf('.')):file.name;
    return {file:new File([file],stem+'.'+result.ext,{lastModified:file.lastModified}),notice:result.notice};
  }
  async function textRecovery(file){
    if(!file||!file.size||file.size>25*1024*1024)return null;
    const bytes=new Uint8Array(await file.arrayBuffer());
    const utf16=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':null;
    let text;
    try{text=new TextDecoder(utf16||'utf-8',{fatal:true}).decode(bytes);}catch{return null;}
    if(!text.trim()||/[\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(text))return null;
    const stem=file.name.includes('.')?file.name.slice(0,file.name.lastIndexOf('.')):file.name;
    const recovered=new File([text],stem+'.txt',{type:'text/plain',lastModified:file.lastModified});
    Object.defineProperty(recovered,'textRecovered',{value:true});
    return recovered;
  }
  globalThis.FileInspection={normalized,textRecovery};
})();
