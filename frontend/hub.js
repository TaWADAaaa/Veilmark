(() => {
  'use strict';
  const streamable=new Set(['txt','md','markdown','log','csv','tsv']);
  const extOf=f=>f.name.split('.').pop().toLowerCase();
  function extensions(){
    return [...new Set(['pdf','docx','xlsx','pptx',...streamable,...ContainerFormats.extensions,...BitmapFormats.extensions,...(globalThis.TranslationFormats?.extensions||[]),...(globalThis.MultiImageFormats?.extensions||[])])].sort();
  }
  function wordFromPages(pages) {
    return {ext:'docx',blocks:pages,notices:['Word escaneado. Se recompusieron las páginas con el texto reconocido.'],async save(edits,options={}){
      const escape=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      let paragraphs=pages.map((p,i)=>Resguardo.replaceRanges(p,edits[i]||[]).split(/\r?\n/).map((l,k)=>'<w:p>'+(i&&!k?'<w:pPr><w:pageBreakBefore/></w:pPr>':'')+'<w:r><w:t xml:space="preserve">'+escape(l)+'</w:t></w:r></w:p>').join('')).join('');
      if(options.instruction)paragraphs+='<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>PX_TRANSLATION_GUIDE_V1 '+escape(options.instruction)+'</w:t></w:r></w:p>';
      const pack={
        '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+paragraphs+'<w:sectPr/></w:body></w:document>'};
      return new Blob([fflate.zipSync(Object.fromEntries(Object.entries(pack).map(([k,v])=>[k,fflate.strToU8(v)])))],{type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
    }};
  }
  async function open(file,progress=()=>{},checkpoint) {
    const ext=extOf(file);
    if(file.size>10_000_000_000)throw Error('El máximo por archivo es de 10 GB.');
    if(!extensions().includes(ext))throw Error('El lector de '+(ext||'este archivo').toUpperCase()+' no está disponible. Podés exportar una copia como PDF o usar un formato de la guía.');
    // Full DOM, bitmap and PDF encoders need random access. Never try allocating multi-gigabyte buffers.
    const original=file;
    if(ZipRanges.supported.has(ext)&&(ext!=='docx'||file.size>24_000_000))file=await ZipRanges.thin(file,progress);
    if(file.size>256_000_000 && ext!=='pdf')throw Error('Este formato necesita reconstruirse en memoria. Usá partes de hasta 256 MB o exportá texto UTF-8 para trabajar por bloques.');
    let doc;
    if(ext==='pdf') doc=await openNativePdf(file,progress,checkpoint);
    else if(ext==='docx'){
      try {doc=await DocFormats.open(file);}catch(e){if(e.code!=='DOCX_IMAGE_ONLY')throw e;const pages=[];for(const image of e.extractImages()){const converted=/\.tiff?$/i.test(image.name)?await openTiff(image,progress):await VisualFormats.fromImage(image,progress);pages.push(converted.blocks.join('\n'));}doc=wordFromPages(pages);}
    }else if(ext==='xlsx'||ext==='pptx')doc=await OfficeFormats.open(file);
    else if(globalThis.MultiImageFormats?.extensions.includes(ext))doc=await MultiImageFormats.open(file,progress);
    else if(BitmapFormats.extensions.includes(ext))doc=await BitmapFormats.open(file,progress);
    else if(ContainerFormats.extensions.includes(ext))doc=await ContainerFormats.open(file,progress);
    else if(TranslationFormats.extensions.includes(ext))doc=await TranslationFormats.open(file,progress);
    else {doc=await DocFormats.open(new File([file],ext==='md'||ext==='markdown'?'data.md':'data.txt'));doc.ext=ext;}
    if(!doc || doc.ext!==ext)throw Error('Este lector no puede reconstruir el archivo en su formato original.');
    if(JobEngine.zipExt.has(ext))Object.assign(doc,await JobEngine.zipComment(original));
    return doc;
  }
  globalThis.FormatHub={open,extensions,streamable,extOf};
})();
