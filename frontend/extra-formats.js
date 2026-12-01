(() => {
  'use strict';
  const base = DocFormats.open;
  const nativeText = ['csv','tsv','srt','vtt'];
  const packages = ['docx','xlsx','pptx','odt','ods','odp','epub'];
  const newlines = /^(?:address|article|aside|blockquote|br|dd|div|dl|dt|figcaption|footer|form|h[1-6]|header|hr|li|main|nav|p|pre|section|tr|ul|ol|div)$/i;
  function visibleHtml(source) {
    const template = document.createElement('template');
    template.innerHTML = source;
    template.content.querySelectorAll('script,style,template,head,iframe,object,noscript,svg,canvas,[hidden],[aria-hidden="true"]').forEach(el=>el.remove());
    const parts = [];
    function walk(node) {
      if (node.nodeType === 3) { parts.push(node.textContent.replace(/\s+/g,' ')); return; }
      const block = newlines.test(node.localName || '');
      if (block) parts.push('\n');
      for(const child of node.childNodes) walk(child);
      if (block) parts.push('\n');
      if(node.localName === 'td' || node.localName === 'th') parts.push('\t');
    }
    walk(template.content);
    return parts.join('').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  }
  function parseXml(bytes) {
    let xml = fflate.strFromU8(bytes);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('El documento contiene declaraciones XML incompatibles.');
    const doc = new DOMParser().parseFromString(xml,'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('El archivo contiene XML ilegible.');
    return doc;
  }
  const all = (el,tag) => Array.from(el.getElementsByTagNameNS('*',tag));
  const textOf = (el,tag) => all(el,tag).map(n=>n.textContent).join('');
  function unzip(fileBytes, keep) {
    let total = 0, count = 0;
    return fflate.unzipSync(fileBytes,{filter(entry) {
      if (++count > 25000) throw new Error('El archivo tiene demasiados componentes.');
      if (!keep(entry.name)) return false;
      total += entry.originalSize;
      if(total > 70_000_000) throw new Error('El archivo descomprimido es demasiado grande.');
      return true;
    }});
  }
  function readOdf(el) {
    if(el.nodeType === 3) return el.textContent;
    if(['annotation','tracked-changes','deletion','binary-data'].includes(el.localName)) return '';
    if(el.localName === 's') return ' '.repeat(Math.min(128,Math.max(1,Number(el.getAttribute('text:c')) || 1)));
    if(el.localName === 'tab') return '\t';
    if(el.localName === 'line-break') return '\n';
    return Array.from(el.childNodes, readOdf).join('');
  }
  async function fromPackage(file, ext) {
    const matches = {
      xlsx:/^xl\/(?:sharedStrings|workbook|worksheets\/sheet\d+)\.xml$/,
      pptx:/^ppt\/slides\/slide\d+\.xml$/,
      docx:/^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/,
      epub:/\.(?:xhtml|html?|opf)$/i, odt:/^content\.xml$/,odp:/^content\.xml$/,ods:/^content\.xml$/
    };
    const files = unzip(new Uint8Array(await file.arrayBuffer()),name=>matches[ext].test(name));
    const names = Object.keys(files).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
    const blocks = [];
    if (ext === 'epub') {
      let chapters = names.filter(name=>/\.x?html?$/i.test(name));
      const opf = names.find(n=>n.endsWith('.opf'));
      if(opf) {
        const manifest = parseXml(files[opf]);
        const links = new Map(all(manifest,'item').map(el=>[el.getAttribute('id'),el.getAttribute('href')]));
        const ordered = all(manifest,'itemref').map(el=>links.get(el.getAttribute('idref'))).filter(Boolean)
          .map(href=>decodeURIComponent(new URL(href,'https://archive.invalid/'+opf).pathname.slice(1))).filter(n=>chapters.includes(n));
        if(ordered.length) chapters = ordered;
      }
      for(const name of chapters) blocks.push(visibleHtml(fflate.strFromU8(files[name])));
    } else if (ext === 'xlsx') {
      const strings = files['xl/sharedStrings.xml'] ? all(parseXml(files['xl/sharedStrings.xml']),'si').map(el=>textOf(el,'t')) : [];
      for (const name of names.filter(n=>n.includes('/worksheets/'))) {
        const rows = all(parseXml(files[name]),'row').filter(el=>el.getAttribute('hidden')!=='1');
        const lines = rows.map(row=>{
          const cells = [];
          for(const cell of all(row,'c')) {
            const v = textOf(cell,'v'), type = cell.getAttribute('t');
            const ref = (cell.getAttribute('r') || '').match(/^[A-Z]+/);
            const column = ref ? [...ref[0]].reduce((col,l)=>col*26+l.charCodeAt(0)-64,0)-1 : cells.length;
            if(column>=0 && column<16384) cells[column] = type==='s' ? strings[Number(v)] ?? '' : type==='inlineStr' ? textOf(cell,'t') : v;
          }
          return cells.join('\t');
        });
        blocks.push(lines.join('\n'));
      }
    } else if(ext === 'docx' || ext === 'pptx') {
      for(const name of names) {
        const doc = parseXml(files[name]);
        for(const local of ['del','moveFrom','comment','instrText']) all(doc,local).forEach(el=>el.remove());
        for(const run of all(doc,'r')) if(all(run,'vanish').length) run.remove();
        blocks.push(all(doc,'p').map(p=>textOf(p,'t')).filter(s=>!s.startsWith('PX_TRANSLATION_GUIDE_V1 ')).join('\n'));
      }
    } else if(files['content.xml']) {
      const doc = parseXml(files['content.xml']);
      for(const local of ['annotation','tracked-changes','deletion']) all(doc,local).forEach(el=>el.remove());
      blocks.push(Array.from(doc.getElementsByTagName('*')).filter(el=>['p','h'].includes(el.localName)).map(readOdf).join('\n'));
    }
    return VisualFormats.extracted(blocks.join('\n\n'), ext.toUpperCase() + ' → TXT. Se exporta el texto de los documentos, celdas o diapositivas. Las imágenes y los objetos incrustados se omiten.');
  }
  async function open(file, progress = () => {}) {
    const ext = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
    if (file.size > 60_000_000) throw new Error('Elegí un archivo de hasta 60 MB.');
    if(globalThis.LegacyFormats?.extensions.includes(ext)) return LegacyFormats.open(file);
    if(globalThis.OfficeFormats && ['xlsx','pptx'].includes(ext)) { const doc=await OfficeFormats.open(file); if(doc) return doc; }
    if (ext==='pdf') return VisualFormats.fromPdf(file, progress);
    if (['tif','tiff'].includes(ext) && globalThis.openTiff) return openTiff(file,progress);
    if (VisualFormats.imageTypes.includes(ext)) return VisualFormats.fromImage(file,progress);
    if (ext==='docx') {
      try { return await base(file); }
      catch(error) {
        if(error.code==='DOCX_IMAGE_ONLY') {
          const pages=[];
          for(const image of error.extractImages()) {
            try {
              const read = /\.tiff?$/i.test(image.name) ? openTiff : VisualFormats.fromImage;
              pages.push((await read(image,progress)).blocks[0]);
            }
            catch(ocrError) {
              if(!ocrError.message?.startsWith('No se encontró texto legible')) throw ocrError;
              pages.push('');
            }
          }
          return VisualFormats.extracted(pages.join('\n\n'),'Word escaneado → TXT. Revisá el texto reconocido en las imágenes.');
        }
        if(/imagen|multimedia|objeto|dibujo|incrustad|gráfico|contenido.+compatible/i.test(error.message)) return fromPackage(file,ext);
        throw error;
      }
    }
    if(packages.includes(ext)) return fromPackage(file,ext);
    if(ext==='html' || ext==='htm') return VisualFormats.extracted(visibleHtml(await file.text()), 'HTML → TXT. Se exporta el texto de la página.');
    if(nativeText.includes(ext)) {
      const doc = await base(new File([file],'texto.txt'));
      return {...doc,ext};
    }
    if(ext==='markdown') return base(new File([file],'texto.md'));
    if(['txt','md'].includes(ext)) return base(file);
    if(file.type.startsWith('text/') && !['rtf','xml'].includes(ext)) {
      const doc = await base(new File([file],'texto.txt'));
      return {...doc,notices:['El contenido se exporta como TXT.']};
    }
    throw new Error('Formato sin lector incorporado. Exportá el documento como PDF, DOCX, TXT o una imagen PNG.');
  }
  globalThis.extractVisibleHtml = visibleHtml;
  globalThis.openLocalDocument = open;
})();
