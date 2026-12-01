(() => {
  'use strict';
  const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const all=(n,k)=>Array.from(n.getElementsByTagNameNS('*',k));
  function xml(bytes){
    const source=fflate.strFromU8(bytes);
    if(/<!DOCTYPE|<!ENTITY/iu.test(source))throw Error('El documento contiene declaraciones XML incompatibles.');
    const doc=new DOMParser().parseFromString(source,'application/xml');
    if(all(doc,'parsererror').length)throw Error('XML inválido en el documento.');
    return doc;
  }
  function unpack(bytes,pick) {let size=0;return fflate.unzipSync(bytes,{filter:e=>{if(!pick(e.name))return false;size+=e.originalSize;if(size>160_000_000)throw Error('El contenido descomprimido supera la memoria de este lector.');return true;}});}
  const pack=entries=>fflate.zipSync(Object.fromEntries(Object.entries(entries).map(([name,value])=>[name,[fflate.strToU8(value),{level:name==='mimetype'?0:5}]])));
  const odw='urn:oasis:names:tc:opendocument:xmlns:';
  const odMime={odt:'text',ods:'spreadsheet',odp:'presentation',odg:'graphics',ott:'text-template',ots:'spreadsheet-template',otp:'presentation-template'};
  const validODTags=new Set('document-content body text spreadsheet presentation drawing p h span s tab line-break list list-item table table-row table-cell covered-table-cell table-header-rows frame page text-box g a section'.split(' '));
  const numberAttrs=new Set('c outline-level number-columns-repeated number-rows-repeated number-columns-spanned number-rows-spanned x y width height'.split(' '));
  function openOdf(bytes,ext){
    const entries=unpack(bytes,n=>n==='content.xml');
    if(!entries['content.xml'])throw Error('No se encontró el contenido OpenDocument.');
    const doc=xml(entries['content.xml']), blocks=[], paths=[], root=doc.documentElement;
    const body=all(root,'body')[0];if(!body)throw Error('El archivo OpenDocument no tiene cuerpo.');
    function clean(node){
      for(const child of Array.from(node.children)){
        const name=child.localName;
        if(!validODTags.has(name) || ![odw+'office:1.0',odw+'text:1.0',odw+'table:1.0',odw+'drawing:1.0'].includes(child.namespaceURI)) {child.remove();continue;}
        if((name==='p'||name==='h')){
          const extract=n=>{if(n.nodeType===3)return n.nodeValue;if(n.localName==='s')return ' '.repeat(Math.min(100,Math.max(1,Number(n.getAttribute('text:c'))||1)));if(n.localName==='tab')return '\t';if(n.localName==='line-break')return '\n';if(!validODTags.has(n.localName))return '';return Array.from(n.childNodes,extract).join('');};
          const text=extract(child);child.replaceChildren();paths.push(child);blocks.push(text);
        }else{clean(child);for(const n of [...child.childNodes])if(n.nodeType!==1)n.remove();}
        for(const attr of [...child.attributes]) {
          if(!numberAttrs.has(attr.localName)|| !/^\d+(?:[.]\d+)?(?:cm|mm|in|pt|px)?$/.test(attr.value)) child.removeAttributeNode(attr);
        }
      }
    }
    clean(body);
    for(const n of Array.from(body.childNodes))if(n.nodeType!==1)n.remove();
    let ix=0;for(const table of all(body,'table'))table.setAttributeNS(odw+'table:1.0','table:name','Hoja '+(++ix));
    let page=0;for(const s of all(body,'page'))s.setAttributeNS(odw+'drawing:1.0','draw:name','Página '+(++page));
    const mime='application/vnd.oasis.opendocument.'+odMime[ext];
    return {ext,blocks,notices:['Se conserva la estructura de párrafos, celdas o páginas. Se omiten objetos y estilos personalizados.'],async save(edits){
      const copy=body.cloneNode(true), nodes=Array.from(copy.getElementsByTagName('*')).filter(n=>['p','h'].includes(n.localName));
      nodes.forEach((n,i)=>{const value=Resguardo.replaceRanges(blocks[i],edits[i]||[]);
        const pieces=value.split(/(\t|\n| {2,})/);for(const part of pieces){if(!part)continue;if(part==='\t'||part==='\n'||/^ {2,}$/.test(part)){const name=part==='\t'?'tab':part==='\n'?'line-break':'s',s=doc.createElementNS(odw+'text:1.0','text:'+name);if(name==='s')s.setAttributeNS(odw+'text:1.0','text:c',part.length);n.append(s);}else n.append(doc.createTextNode(part));}
      });
      const content='<office:document-content xmlns:office="'+odw+'office:1.0" office:version="1.2">'+new XMLSerializer().serializeToString(copy)+'</office:document-content>';
      const manifest='<manifest:manifest xmlns:manifest="'+odw+'manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="'+mime+'"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>';
      return new Blob([pack({mimetype:mime,'content.xml':content,'META-INF/manifest.xml':manifest})],{type:mime});
    }};
  }
  async function openEpub(bytes){
    const files=unpack(bytes,n=>/\.(?:opf|x?html?)$/i.test(n)||n==='META-INF/container.xml');
    const opf=files['META-INF/container.xml']&&all(xml(files['META-INF/container.xml']),'rootfile')[0]?.getAttribute('full-path');
    if(!opf||!files[opf])throw Error('El EPUB carece de un índice de lectura válido.');
    const book=xml(files[opf]), links=new Map(all(book,'item').map(n=>[n.getAttribute('id'),n.getAttribute('href')]));
    const chapters=[];
    for(const ref of all(book,'itemref')){
      const href=links.get(ref.getAttribute('idref'));if(!href)continue;
      const name=decodeURIComponent(new URL(href,'https://local.invalid/'+opf).pathname.slice(1));if(!files[name])continue;
      const source=extractVisibleHtml(fflate.strFromU8(files[name]));chapters.push(source);
    }
    return {ext:'epub',blocks:chapters,notices:['Se conservan los capítulos y el orden de lectura. El libro se reconstruye con texto.'],async save(edits){
      const mime='application/epub+zip',id=crypto.randomUUID(),archive={mimetype:mime,'META-INF/container.xml':'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'};
      const manifest=[],spine=[],nav=[];
      chapters.forEach((text,i)=>{const path='c'+i+'.xhtml';archive[path]='<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>'+Resguardo.replaceRanges(text,edits[i]||[]).split('\n').map(l=>'<p>'+esc(l)+'</p>').join('')+'</body></html>';manifest.push('<item id="c'+i+'" href="'+path+'" media-type="application/xhtml+xml"/>');spine.push('<itemref idref="c'+i+'"/>');nav.push('<li><a href="'+path+'">'+(i+1)+'</a></li>');});
      archive['nav.xhtml']='<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Índice</title></head><body><nav epub:type="toc"><ol>'+nav.join('')+'</ol></nav></body></html>';
      archive['book.opf']='<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:'+id+'</dc:identifier><dc:title>Documento</dc:title><dc:language>und</dc:language><meta property="dcterms:modified">2020-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'+manifest.join('')+'</manifest><spine>'+spine.join('')+'</spine></package>';
      return new Blob([pack(archive)],{type:mime});
    }};
  }
  async function open(file,progress){
    const ext=file.name.split('.').pop().toLowerCase();
    if(odMime[ext]||ext==='epub'){const bytes=new Uint8Array(await file.arrayBuffer());return ext==='epub'?openEpub(bytes):openOdf(bytes,ext);}
    if(ext==='xls'){
      const workbook=XLSX.read(await file.arrayBuffer(),{type:'array',cellStyles:true});
      const blocks=[],sheets=[];
      workbook.SheetNames.forEach((name,i)=>{
        if(workbook.Workbook?.Sheets?.[i]?.Hidden)return;
        const sheet=workbook.Sheets[name],cells=[];
        for(const [address,cell] of Object.entries(sheet)){if(address.startsWith('!'))continue;const pos=XLSX.utils.decode_cell(address);if(sheet['!rows']?.[pos.r]?.hidden||sheet['!cols']?.[pos.c]?.hidden)continue;const text=XLSX.utils.format_cell(cell);if(text)cells.push([address,blocks.push(text)-1]);}sheets.push(cells);
      });
      return {ext,blocks,notices:['Se conservan posiciones y valores visibles. Se omiten fórmulas, macros y objetos.'],async save(edits){const book=XLSX.utils.book_new();sheets.forEach((cells,i)=>{const sheet=XLSX.utils.aoa_to_sheet([]);for(const [address,idx]of cells)XLSX.utils.sheet_add_aoa(sheet,[[Resguardo.replaceRanges(blocks[idx],edits[idx]||[])]],{origin:address});XLSX.utils.book_append_sheet(book,sheet,'Hoja '+(i+1));});return new Blob([XLSX.write(book,{bookType:'biff8',type:'array'})],{type:'application/vnd.ms-excel'});}};
    }
    const old=await LegacyFormats.open(file);
    const text=old.blocks.join('\n');
    return {ext,blocks:[text],notices:[ext==='rtf'?'El RTF se reconstruye con texto y párrafos.':'El correo se reconstruye como mensaje de texto. Los encabezados originales revisados figuran en el cuerpo. Se omiten los adjuntos.'],
      async save(edits){const value=Resguardo.replaceRanges(text,edits[0]||[]);
        if(ext==='rtf'){let s='';for(let i=0;i<value.length;i++){const n=value.charCodeAt(i),c=value[i];if(c==='\r')continue;s+=c==='\n'?'\\par\n':c==='\t'?'\\tab ':/[{}\\]/.test(c)?'\\'+c:n>=128?'\\u'+(n>32767?n-65536:n)+'?':c;}return new Blob(['{\\rtf1\\ansi\\uc1 '+s+'}'],{type:'application/rtf'});}
        return new Blob(['MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',value],{type:'message/rfc822'});
      }};
  }
  globalThis.ContainerFormats={extensions:[...Object.keys(odMime),'epub','xls','rtf','eml'],open};
})();
