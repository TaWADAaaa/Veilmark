(() => {
  'use strict';

  const jobTag = 'ANONYMIZER1:';
  const guideTag = 'PX_TRANSLATION_GUIDE_V1 ';
  const jobExpression = /^ANONYMIZER1:([A-F0-9]{16}):([A-Za-z0-9_+\-]+)$/;
  const xmlRoots = new Map([
    ['xml', null], ['xlf', 'xliff'], ['xliff', 'xliff'], ['sdlxliff', 'xliff'], ['mxliff', 'xliff'],
    ['mqxliff', 'xliff'], ['txlf', 'xliff'], ['tmx', 'tmx'], ['tbx', 'tbx|martif'],
    ['ts', 'TS'], ['qph', 'QPH'], ['resx', 'root'], ['resw', 'root'], ['wxl', 'WixLocalization'],
    ['xmb', 'messagebundle'], ['xtb', 'translationbundle'], ['stringsdict', 'plist'], ['plist', 'plist'],
    ['adml', 'policyDefinitionResources'], ['dita', 'topic|task|reference|concept|glossentry|glossgroup|troubleshooting|dita'],
    ['ditamap', 'map|bookmap'], ['dbk', 'book|article|chapter|part|reference|section|refentry|set'],
    ['docbook', 'book|article|chapter|part|reference|section|refentry|set'], ['xhtml', 'html'],
    ['ttml', 'tt'], ['dfxp', 'tt'], ['xspf', 'playlist'], ['ncx', 'ncx'], ['opf', 'package'],
    ['kml', 'kml'], ['gpx', 'gpx'], ['musicxml', 'score-partwise|score-timewise|opus'],
    ['rss', 'rss|RDF'], ['atom', 'feed|entry'], ['svg', 'svg']
  ]);
  const htmlTypes = ['html', 'htm', 'smi', 'sami'];
  const jsonTypes = ['json', 'jsonc', 'jsonl', 'ndjson', 'arb', 'webmanifest'];
  const subtitleTypes = ['srt', 'vtt', 'sbv', 'ass', 'ssa', 'lrc', 'sub'];
  const lineTypes = ['properties', 'ini', 'desktop', 'strings', 'vcf', 'vcard', 'ics', 'ifb'];
  const proseTypes = ['rst', 'adoc', 'asciidoc', 'org', 'textile', 'creole', 'wiki'];
  const extensions = Object.freeze([...xmlRoots.keys(), ...htmlTypes, ...jsonTypes, ...subtitleTypes,
    ...lineTypes, ...proseTypes, 'po', 'pot', 'yaml', 'yml', 'ftl', 'csv', 'tsv']);
  const acceptedControl = /^[\t\n\r ]*$/;

  function textFile(data) {
    const utf8 = new TextDecoder('utf-8', {fatal: true});
    if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le', {fatal: true}).decode(data);
    if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be', {fatal: true}).decode(data);
    if (data[0] && !data[1] && data[2] && !data[3]) return new TextDecoder('utf-16le', {fatal: true}).decode(data);
    if (!data[0] && data[1] && !data[2] && data[3]) return new TextDecoder('utf-16be', {fatal: true}).decode(data);
    try { return utf8.decode(data); } catch { return new TextDecoder('windows-1252').decode(data); }
  }

  function buildEdit(text, edits) {
    const output = [];
    let offset = 0;
    for (const {start, end, value} of edits || []) {
      if (start < offset || end < start || end > text.length) throw new Error('Los cambios no coinciden con el archivo.');
      output.push(text.slice(offset, start), value);
      offset = end;
    }
    return output.join('') + text.slice(offset);
  }

  const blob = (source, type = 'text/plain') => new Blob([source], {type: type + ';charset=utf-8'});
  const commonNotice = 'Se conserva el formato de archivo. Revisá los datos incrustados en identificadores y la vista previa antes de compartir.';

  function extractJob(text) {
    const match = jobExpression.exec(text.trim());
    return match ? {jobId: match[1], envelope: match[2].replace(/\+/g, '-')} : {};
  }

  function metaLines(options = {}) {
    const {jobId, envelope, instruction} = options;
    const items = [];
    if (jobId && envelope) {
      const value = jobTag + jobId + ':' + envelope;
      if (!jobExpression.test(value)) throw new Error('Identificador de trabajo inválido.');
      items.push(value);
    }
    if (instruction) items.push(guideTag + instruction.replace(/[\r\n]/g, ' ').replace(/--/g, '—'));
    return items;
  }

  function splitLines(text) {
    return Array.from(text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g))
      .filter(match => match[0].length)
      .map(match => ({start: match.index, raw: match[0], text: match[0].replace(/[\r\n]+$/, '')}));
  }

  function entryHints(entry, block) {
    const found=entry.hints?.map(hint=>({...hint,block})) || [];
    return entry.hint ? [...found,{block,start:0,end:entry.text.length,type:entry.hint}] : found;
  }

  function sourceAdapter(ext, source, entries, {notices = [commonNotice], type, job = {}, embed, verify} = {}) {
    const sorted = entries.filter(entry => entry.text.trim()).sort((a,b) => a.start - b.start);
    let offset = 0;
    for (const entry of sorted) {
      if (entry.start < offset || entry.end < entry.start) throw new Error('Se superponen dos campos editables.');
      offset = entry.end;
    }
    return {
      ext, ...job, blocks: sorted.map(entry => entry.text), notices,
      hints: sorted.flatMap(entryHints),
      async save(edits, options = {}) {
        const replacements = [];
        for (const [index,entry] of sorted.entries()) {
          if (!edits[index]?.length) continue;
          const value = buildEdit(entry.text, edits[index]);
          for (const field of [entry,...(entry.linked||[])]) {
            replacements.push({start:field.start,end:field.end,value:field.encode ? field.encode(value,options) : value});
          }
        }
        const outputText = buildEdit(source, replacements.sort((a,b)=>a.start-b.start));
        let output = outputText;
        if (embed) output = embed(output, metaLines(options));
        if (verify) verify(output);
        return blob(output,type);
      }
    };
  }

  const nodes = (node, accept = 1) => {
    const walker = document.createTreeWalker(node, accept);
    const result = [];
    let next;
    while ((next = walker.nextNode())) result.push(next);
    return result;
  };
  const names = value => new Set(value.split(' '));
  const inline = names('b strong em i u s sup sub strike span a abbr acronym kbd samp mark label small q ruby rb rp rt code time var cite term ph pc sc ec it hi mrk bpt ept ut x bx ex g bold italic monospace emphasis phrase xref link literal bu tspan textPath');
  const categories = new Map(Object.entries({
    author: 'name', creator: 'name', editor: 'name', email: 'email', mail: 'email', phone: 'phone',
    address: 'address', birthday: 'birth', bday: 'birth', contact: 'name', dni:'dni', cuit:'tax', cuil:'tax',
    passport:'passport', tel:'phone', telefono:'phone', direccion:'address', domicilio:'address'
  }));
  // These are schema labels, not text to be exposed as a standalone PII candidate.
  const publicCredentialLabels=/^(?:true|false|on|off|enabled|disabled|required|optional|password|passwd|pwd|contraseña|contrasena|clave de acceso|api[ _-]?key|access[ _-]?token|token|secret|bearer|basic|authorization|autorización)$/iu;
  function credentialHints(field,text) {
    const detector=globalThis.PiiDetection;
    if (!detector?.credentialField||!field||!text) return [];
    const start=text.length-text.trimStart().length;
    const scalar=text.trim();
    if (!scalar||publicCredentialLabels.test(scalar)) return [];
    const key=String(field).split(/[./]/u).at(-1).trim();
    const authorization=/^(?:proxy[ _-]*)?(?:authorization|autorizaci[oó]n)$/iu.test(key);
    const cue=authorization?'Authorization':key;
    if (!detector.credentialField(scalar,cue)) return [];
    const prefix=cue+': ';
    const statuses=detector.detect(prefix+scalar).filter(hit=>hit.type==='credential'&&hit.start>=prefix.length&&hit.end<=prefix.length+scalar.length)
      .map(hit=>({start:hit.start-prefix.length+start,end:hit.end-prefix.length+start,type:hit.type}));
    if (authorization) {
      if (statuses.length) return statuses;
      const scheme=/^(?:Bearer|Basic)[ \t]+/iu.exec(scalar)?.[0].length;
      return scheme?[{start:start+scheme,end:start+scalar.length,type:'credential'}]:[];
    }
    const end=start+scalar.length;
    // A validated structured scalar can include spaces, separators or newlines that the loose text matcher treats as a boundary.
    return [statuses.find(hit=>hit.start===start&&hit.end===end) || {start,end,type:'credential'}];
  }
  const settingsElements=names('entry property parameter param setting option item data resource string field config add input');
  function fieldCredentialHints(owner,text,attribute) {
    if (!owner?.localName) return [];
    if (attribute) {
      const direct=credentialHints(attribute.localName,text);
      if (direct.length||attribute.localName.toLowerCase()!=='value') return direct;
    } else {
      const direct=credentialHints(owner.localName,text);
      if (direct.length) return direct;
    }
    const setting=owner.localName.toLowerCase()==='value'?owner.parentElement:owner;
    if (!setting||!settingsElements.has(setting.localName.toLowerCase())) return [];
    for (const name of ['key','name','id','Id','type']) {
      const hints=credentialHints(setting.getAttribute(name),text);
      if (hints.length) return hints;
    }
    return [];
  }
  const structuralAttributes = names('id idref src srclang trglang trgLang target-language source-language lang version href xmlns xmlns:xsi xsi:schemaLocation xml:space xml:lang xml:id xml:base class style role xml:space dir hidden type datatype format name key state translate xid size length plural index unit min max width height cols rows valueType');
  const scriptAttribute = /^(?:on[a-z]+|src|srcdoc|srcset|href|ping|data|poster|action|formaction|background|profile|cite|usemap|longdesc|archive|codebase|xlink:href|xml:base)$/i;
  const externalReference = /^(?:[a-z][a-z0-9+.-]*:|\/\/|[A-Z]:[\\/]|\\\\)/i;
  const visibleDataUri = /^data:[\w/+.-]+(?:;[\w=+.-]+)*,/i;
  const encodedReference = {test(value){
    return /\[\[PX_[A-F0-9]{16}_[1-9]\d*\]\]/u.test(value) ||
      (globalThis.JobEngine?.references ? JobEngine.references(value).length>0 :
        /~[A-Z]{1,2}[1-9]\d*~|\[[\p{Lu}/]+ [A-Z]{1,2}[1-9]\d*\]/u.test(value));
  }};
  const detectedKey=value=>globalThis.PiiDetection?.detect(value)||[];
  function reviewKey(value) {
    const hints=detectedKey(value);
    return hints.length || encodedReference.test(value) ? {text:value,hints} : null;
  }
  function omittedNotice(details,label) {
    const names=[...details.entries()].filter(([,n])=>n>0).map(([name,n])=>name+' ('+n+')');
    return names.length ? 'Revisá '+label+' que el programa conservó como identificadores. Hallazgos por campo: '+names.join(', ')+'.' : '';
  }
  const deniedHtml = 'script,noscript,template,iframe,frame,frameset,object,embed,img,picture,video,audio,source,track,canvas,svg,math,applet,base,link,meta,form input[type=hidden],[hidden],[aria-hidden="true"]';
  const safeCSS = value => !/(?:url\s*\(|@import\b|@font-face\b|expression\s*\(|\bcontent\s*:|behavior\s*:|-moz-binding\s*:)/i.test(value.replace(/\/\*[\s\S]*?\*\//g,''));
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const xhtmlNamespace = 'http://www.w3.org/1999/xhtml';
  const svgText = names('text tspan textPath title desc tref altGlyph a');
  const svgRemoved = names('script metadata foreignObject image audio video source discard animate animateMotion animateTransform mpath set');
  const xhtmlRemoved = names('script style noscript template iframe frame frameset object embed img picture video audio source track canvas svg math applet base link meta');
  const localSvgUrl = /url\(\s*(['"]?)#[A-Za-z0-9_.:-]+\1\s*\)/gi;
  const svgEditor = /inkscape|sodipodi|adobe\.com\/adobesvgviewer/i;
  const svgSafe = value => safeCSS(value.replace(localSvgUrl,''));

  function cleanSvg(root, outer = root.documentElement) {
    if (outer.namespaceURI!==svgNamespace) throw new Error('El elemento SVG requiere su espacio de nombres.');
    for (const element of [outer,...nodes(outer)]) {
      if (svgRemoved.has(element.localName) || svgEditor.test(element.namespaceURI || '') ||
          element.getAttribute('aria-hidden')==='true' || element.getAttribute('display')==='none' ||
          element.getAttribute('visibility')==='hidden' ||
          /(?:display\s*:\s*none\b|visibility\s*:\s*hidden\b)/i.test(element.getAttribute('style')||'')) {
        if (element===root.documentElement) throw new Error('El SVG está marcado como oculto.');
        element.remove();
        continue;
      }
      if (element.localName==='style') {
        const css = element.textContent.replace(/\/\*[\s\S]*?\*\//g,'');
        if (!svgSafe(css)) element.remove();
        else element.textContent=css;
      }
      for (const attribute of Array.from(element.attributes)) {
        const name=attribute.name;
        if (svgEditor.test(attribute.namespaceURI || '') || name.startsWith('data-') ||
            (/^(?:href|xlink:href)$/i.test(name) && !/^#[A-Za-z0-9_.:-]+$/.test(attribute.value)) ||
            ((!/^(?:href|xlink:href)$/i.test(name) && scriptAttribute.test(name))) ||
            (/url\s*\(/i.test(attribute.value) && !svgSafe(attribute.value)) ||
            (name==='style' && !svgSafe(attribute.value))) element.removeAttributeNode(attribute);
      }
    }
  }

  function cleanXhtml(root, explicit) {
    for (const element of nodes(root)) {
      if (!explicit && element.namespaceURI!==xhtmlNamespace) continue;
      if (xhtmlRemoved.has(element.localName) || element.hasAttribute('hidden') ||
          element.getAttribute('aria-hidden')?.toLowerCase()==='true' ||
          (element.localName==='input' && element.getAttribute('type')?.toLowerCase()==='hidden')) {
        if (element===root.documentElement) throw new Error('El elemento XHTML principal contiene contenido oculto o activo.');
        element.remove();
        continue;
      }
      for (const attribute of Array.from(element.attributes)) {
        if (scriptAttribute.test(attribute.name) || (attribute.name==='style'&&!safeCSS(attribute.value))) {
          element.removeAttributeNode(attribute);
        }
      }
    }
  }

  function guardedXml(source) {
    if (/<!ENTITY\b/i.test(source)) throw new Error('El XML contiene entidades externas o personalizadas. Exportalo con las entidades resueltas.');
    const clean = source.replace(/^\s*<\?xml\s+[^?]*\?>\s*/i, '')
      .replace(/<!DOCTYPE\s+[A-Za-z0-9_:.-]+(?:\s+(?:SYSTEM|PUBLIC)(?:\s+(?:"[^"]*"|'[^']*')){1,2})?\s*>/gi, '')
      // Previous versions wrote the raw Base64URL envelope immediately before the root.
      .replace(/^(\s*(?:<!--(?!\s*ANONYMIZER1:)[\s\S]*?-->\s*)*)<!--(\s*ANONYMIZER1:[A-F0-9]{16}:[A-Za-z0-9_+\-]+\s*)-->/,
        (_,prefix,metadata)=>prefix+'<!--'+metadata.replace(/-/g, '+')+'-->');
    if (/<!DOCTYPE\b/i.test(clean)) throw new Error('El documento XML incluye una declaración de tipo incompatible.');
    const xml = new DOMParser().parseFromString(clean, 'application/xml');
    if (!xml.documentElement || xml.documentElement.localName === 'parsererror' || xml.getElementsByTagNameNS('*', 'parsererror').length) {
      throw new Error('El archivo XML no es válido.');
    }
    return xml;
  }

  function htmlTree(source, sami) {
    const template = document.createElement('template');
    template.innerHTML = source;
    const doc = document.implementation.createHTMLDocument('');
    doc.querySelector('title')?.remove();
    const language = /<html\b[^>]*\blang\s*=\s*["']?([a-z]{2,8}(?:-[a-z0-9]{1,8})*)\b/i.exec(source)?.[1];
    if (language) doc.documentElement.lang = language;
    const context = {root: doc, type: 'text/html', clean: []};
    for (const record of nodes(template.content, 128)) {
      const job = extractJob(record.data);
      if (job.jobId) context.job = job;
      record.remove();
    }
    for (const node of template.content.querySelectorAll(deniedHtml)) node.remove();
    for (const element of template.content.querySelectorAll('*')) {
      if ((element.localName === 'style' && !safeCSS(element.textContent)) ||
          /(?:display\s*:\s*none\b|visibility\s*:\s*hidden\b)/i.test(element.getAttribute('style') || '')) {
        element.remove();
        continue;
      }
      for (const attr of Array.from(element.attributes)) {
        if (scriptAttribute.test(attr.name) && !(attr.name === 'href' && attr.value.startsWith('#'))) element.removeAttributeNode(attr);
        if (attr.name === 'style' && !safeCSS(attr.value)) element.removeAttributeNode(attr);
      }
    }
    for (const element of template.content.querySelectorAll('title,style')) {
      if (element.localName === 'style') element.textContent = element.textContent.replace(/\/\*[\s\S]*?\*\//g,'');
      doc.head.appendChild(element);
    }
    if (!sami) {
      const meta = doc.createElement('meta');
      meta.setAttribute('charset','utf-8');
      doc.head.prepend(meta);
      const policy = doc.createElement('meta');
      policy.httpEquiv = 'Content-Security-Policy';
      policy.content = "default-src 'none'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'";
      doc.head.appendChild(policy);
    }
    doc.body.appendChild(template.content);
    return context;
  }

  function xmlTree(ext, source) {
    const root = guardedXml(source);
    const expected = xmlRoots.get(ext);
    if (expected && !expected.split('|').includes(root.documentElement.localName)) {
      throw new Error(ext === 'ts' ? 'El archivo TS debe ser un catálogo de traducción Qt Linguist.' : 'El contenido XML no corresponde a .' + ext + '.');
    }
    const context = {root, type: 'application/xml', clean: []};
    if (root.documentElement.localName.toLowerCase()==='script') throw new Error('El XML contiene código ejecutable como elemento principal.');
    for (const item of nodes(root)) if (item.localName.toLowerCase()==='script') item.remove();
    for (const item of nodes(root, 128 | 64)) {
      if (item.nodeType === 8) {
        const job = extractJob(item.data);
        if (job.jobId) context.job = job;
      }
      item.remove();
    }
    if (ext==='svg') {
      cleanSvg(root);
      context.type='image/svg+xml';
    }
    const renderable=nodes(root).filter(node=>node.namespaceURI===xhtmlNamespace||node.namespaceURI===svgNamespace);
    if (ext==='xhtml'||renderable.some(node=>node.namespaceURI===xhtmlNamespace)) cleanXhtml(root,ext==='xhtml');
    if (ext!=='svg') {
      for (const canvas of renderable) {
        if (canvas.isConnected&&canvas.namespaceURI===svgNamespace&&canvas.parentNode.namespaceURI!==svgNamespace) cleanSvg(root,canvas);
      }
    }
    context.mixedMarkup=ext!=='xhtml'&&ext!=='svg'&&renderable.length>0;
    if (ext === 'resx' || ext === 'resw') {
      for (const el of nodes(root)) {
        if (el.localName === 'data' && /ResXFileRef|mimetype/i.test([el.getAttribute('type'),el.getAttribute('mimetype') && 'mimetype'].filter(Boolean).join(' '))) el.remove();
      }
    }
    if (ext === 'plist' || ext === 'stringsdict') {
      for (const el of nodes(root).filter(el => el.localName === 'data')) el.textContent = '';
    }
    if (/^(?:xlf|xliff|sdlxliff|mxliff|mqxliff|txlf|tmx|tbx|ts)$/.test(ext)) {
      for (const el of nodes(root)) {
        if (['skl','internal-file','bin-unit','embeddedFile','base64'].includes(el.localName)) el.remove();
        if (ext==='ts' && el.localName==='message' && Array.from(el.children).some(item=>
          item.localName==='translation' && /^(?:obsolete|vanished)$/i.test(item.getAttribute('type') || ''))) el.remove();
      }
    }
    return context;
  }

  function collectEditable(root, html, svg, ext, omitted) {
    const chunks = new Map();
    let lastOwner, lastKey;
    const add = (key, owner, target) => {
      if (target.text.length) {
        if (!chunks.has(key)) chunks.set(key, {owner,runs:[]});
        chunks.get(key).runs.push(target);
      }
    };
    const isolated = names('data bpt ept ph it ut');
    const structuralNames = names('id idref uid xid name resname key class href src');
    const reportUnedited = (attr,key) => {
      if (!omitted||!structuralNames.has(key)) return;
      const count=detectedKey(attr.value).length;
      if(count)omitted.set('@'+attr.name,(omitted.get('@'+attr.name)||0)+count);
    };
    const textOwner = node => {
      let owner = node.parentNode;
      while (inline.has(owner.localName) && !isolated.has(owner.localName) && owner.parentNode?.nodeType === 1) owner = owner.parentNode;
      return owner;
    };
    const excluded = element => element.closest?.('style,schema,script') ||
      (html && element.localName === 'meta') || ['bin-source','bin-target','internal-file'].includes(element.localName);
    for (const node of nodes(root, 1 | 4 | 8)) {
      if (node.nodeType === 3 || node.nodeType === 4) {
        if (excluded(node.parentNode)) continue;
        if (svg && !svgText.has(node.parentNode.localName)) continue;
        if (!acceptedControl.test(node.nodeValue) || inline.has(node.parentNode.localName)) {
          const owner = textOwner(node);
          if (owner !== lastOwner) {
            lastOwner = owner;
            lastKey = Symbol('editable text');
          }
          add(lastKey, owner, {text: node.nodeValue, hint: categories.get(owner.localName?.toLowerCase()),
            apply(value) {
              if (node.nodeType === 4 && value.includes(']]>')) node.replaceWith(node.ownerDocument.createTextNode(value));
              else node.nodeValue = value;
            }});
        }
        continue;
      }
      if (excluded(node)) continue;
      for (const attr of Array.from(node.attributes)) {
        const key = attr.localName.toLowerCase();
        if (svg && !/^(?:aria-label|aria-description|title|alt)$/i.test(attr.name)) {reportUnedited(attr,key);continue;}
        const linked = !html && ['src','href','location'].includes(key) &&
          (externalReference.test(attr.value) || encodedReference.test(attr.value));
        const resourceName=['resx','resw'].includes(ext)&&node.localName==='data'&&key==='name'&&reviewKey(attr.value);
        if ((structuralAttributes.has(attr.name.toLowerCase()) && !linked && !resourceName) ||
            attr.name.startsWith('xmlns') || ['http://www.w3.org/2000/xmlns/', 'http://www.w3.org/XML/1998/namespace'].includes(attr.namespaceURI)) {
          reportUnedited(attr,key);continue;
        }
        if (html && !/^(?:title|alt|aria-label|placeholder|value|summary|label|datetime)$/i.test(attr.name)) continue;
        const credentials=fieldCredentialHints(node,attr.value,attr);
        if (!attr.value.trim() || (/^[\d.-]+$/.test(attr.value) && !categories.has(key) && !credentials.length)) continue;
        add(attr, attr, {text: attr.value, hints:[...(resourceName?.hints||[]),...credentials],
          hint:credentials.length?undefined:categories.get(key) || (visibleDataUri.test(attr.value)?'id':undefined),
          apply(value) { attr.value = value; }});
      }
    }
    return [...chunks.values()].map(({owner,runs}) => {
      const text=runs.map(run=>run.text).join('');
      const hints=owner.nodeType===1?fieldCredentialHints(owner,text):(runs[0].hints||[]);
      return {owner,runs,text,hint:hints.some(hit=>hit.type==='credential')?undefined:runs[0].hint,hints};
    })
      .filter(entry => entry.text.trim());
  }

  function patchRuns(entry, edits) {
    let start = 0;
    for (const run of entry.runs) {
      const end = start + run.text.length;
      const local = [];
      for (const edit of edits || []) {
        if (edit.start >= end || edit.end <= start) continue;
        local.push({start: Math.max(0,edit.start-start), end: Math.min(end,edit.end)-start, value: edit.start >= start ? edit.value : ''});
      }
      if (local.length) run.apply(buildEdit(run.text, local));
      start = end;
    }
  }

  function catMirrors(ext, root, entries) {
    const xliff = /^(?:xlf|xliff|sdlxliff|mxliff|mqxliff|txlf)$/.test(ext);
    const qt = ext==='ts' || ext==='qph';
    const tmx = ext==='tmx';
    if (!xliff && !qt && !tmx) return {};
    const roles = xliff ? names('source target') : qt ? names('source target translation') : names('seg');
    const omitted = names('data bpt ept ph it ut');
    const blocks = new Map();
    for (const [index,entry] of entries.entries()) {
      let node = entry.owner;
      while (node?.nodeType === 1 && !roles.has(node.localName) && !omitted.has(node.localName)) node = node.parentNode;
      if (node?.nodeType !== 1 || !roles.has(node.localName)) continue;
      if (!blocks.has(node)) blocks.set(node,[]);
      blocks.get(node).push(index);
    }
    const mirrorPairs = [], mirrorSources = [];
    function register(source, targets) {
      const sourceBlocks = blocks.get(source) || [];
      if (sourceBlocks.length!==1) return;
      const targetBlocks = targets.flatMap(node=>blocks.get(node) || []);
      if (!targetBlocks.length) mirrorSources.push(sourceBlocks[0]);
      for (const target of targets) {
        const indices = blocks.get(target) || [];
        if (indices.length===1) mirrorPairs.push({source:sourceBlocks[0],target:indices[0]});
      }
    }
    const items = nodes(root);
    const allByName = (owner,name) => Array.from(owner.children).filter(item=>item.localName===name);
    if (tmx) {
      const language = items.find(node=>node.localName==='header')?.getAttribute('srclang')?.toLowerCase();
      for (const unit of items.filter(node=>node.localName==='tu')) {
        const variants = allByName(unit,'tuv');
        const source = language && language!=='*all*' ? variants.find(node=>
          (node.getAttributeNS('http://www.w3.org/XML/1998/namespace','lang') || node.getAttribute('lang'))?.toLowerCase()===language) : variants[0];
        if (source) register(allByName(source,'seg')[0],variants.filter(item=>item!==source).flatMap(item=>allByName(item,'seg')));
      }
    } else {
      const units = xliff ? names('segment trans-unit') : ext==='qph' ? names('phrase') : names('message');
      for (const unit of items.filter(node=>units.has(node.localName))) {
        register(allByName(unit,'source')[0],Array.from(unit.children).filter(node=>
          node.localName==='target' || (qt && node.localName==='translation')));
      }
    }
    return {mirrorPairs,mirrorSources};
  }

  function openMarkup(ext, source) {
    const html = htmlTypes.includes(ext);
    const sami = ['smi','sami'].includes(ext);
    const svg = ext==='svg';
    const parse = () => html ? htmlTree(source,sami) : xmlTree(ext,source);
    const original = parse(), omitted=new Map(), entries = collectEditable(original.root,html,svg,ext,omitted);
    let notice = 'Se conservan las etiquetas y los campos editables. Se eliminan los comentarios, los scripts y las instrucciones de procesamiento.';
    if (html || ext === 'xhtml') notice = 'Se conserva el HTML editable. Se retiran los scripts, los recursos externos y el contenido no editable.';
    if (svg) notice = 'Se conservan los vectores y el texto editable del SVG. Se retiran imágenes, animaciones y recursos externos. Los contornos dibujados no se reconocen como texto.';
    if (original.mixedMarkup) notice += ' Las secciones XHTML y SVG también pierden los elementos y enlaces que podrían cargar recursos externos.';
    if (/^(?:xlf|xliff|sdlxliff|mxliff|mqxliff|txlf|tmx|tbx|qph|ts)$/.test(ext)) notice += ' Conservá los marcadores de cada unidad de origen y destino.';
    const omittedFields=omittedNotice(omitted,'los atributos de enlace y de identificación de .'+ext);
    return {
      ext, ...(original.job || {}), ...catMirrors(ext,original.root,entries),
      blocks: entries.map(entry=>entry.text), notices:[notice,...(omittedFields?[omittedFields]:[])],
      hints: entries.flatMap(entryHints),
      async save(edits, options = {}) {
        const copy = parse(), fields = collectEditable(copy.root,html,svg,ext);
        fields.forEach((entry,index)=>patchRuns(entry,edits[index]));
        for (const item of metaLines(options)) {
          const location = html ? copy.root.head : copy.root;
          // XML comments cannot contain consecutive hyphens or end in a hyphen.
          const comment = copy.root.createComment(item.startsWith(jobTag) ? item.replace(/-/g, '+') : item);
          if (html) location.appendChild(comment);
          else location.insertBefore(comment, copy.root.documentElement);
        }
        if (html) {
          const output = copy.root.documentElement.outerHTML;
          return blob(sami ? output.replace(/^<html\b/i, '<SAMI').replace(/<\/html>$/i,'</SAMI>') : '<!doctype html>\n' + output, copy.type);
        }
        return blob('<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(copy.root), copy.type);
      }
    };
  }

  function delimited(source, sep, visit) {
    const fields = [];
    let end = 0;
    while (end < source.length) {
      const start = end;
      let text, quote = false;
      if (source[start] === '"') {
        quote = true;
        end++;
        const parts = [];
        let offset = end;
        while (end < source.length) {
          if (source[end] === '"') {
            parts.push(source.slice(offset,end));
            if (source[end+1] !== '"') break;
            parts.push('"');
            end += 2;
            offset = end;
          } else end++;
        }
        if (source[end] !== '"') throw new Error('Hay una celda con comillas sin cerrar.');
        text = parts.join('');
        end++;
        if (source[end] && source[end] !== sep && !/[\r\n]/.test(source[end])) throw new Error('Hay caracteres después del cierre de una celda entre comillas.');
      } else {
        while (end < source.length && source[end] !== sep && !/[\r\n]/.test(source[end])) end++;
        text = source.slice(start,end);
      }
      const encode = value => quote || value.includes(sep) || /["\r\n]/.test(value) ? '"' + value.replace(/"/g,'""') + '"' : value;
      const field = {start,end,text,encode};
      const rowEnd = source[end] !== sep;
      if (visit) visit(field,rowEnd);
      fields.push(field);
      if (source[end] === '\r' && source[end+1] === '\n') end++;
      end++;
    }
    return fields;
  }

  const columnTypes = new Map(Object.entries({
    nombre:'name',nombres:'name',apellido:'name',apellidos:'name','nombre completo':'name','first name':'name','last name':'name','full name':'name',
    dni:'dni',cuit:'tax',cuil:'tax',correo:'email',email:'email','e-mail':'email',telefono:'phone',celular:'phone',phone:'phone',
    direccion:'address',domicilio:'address',address:'address',pasaporte:'passport',passport:'passport','fecha de nacimiento':'birth'
  }));
  const header = value => value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim();
  function openDelimited(ext, source) {
    let sep = ext === 'tsv' ? '\t' : ',';
    if (ext === 'csv') {
      const first = splitLines(source)[0]?.text || '';
      const withoutQuotes = first.replace(/"(?:[^"]|"")*"/g,'');
      if (withoutQuotes.includes(';') && !withoutQuotes.includes(',')) sep = ';';
    }
    let column = 0, row = 0;
    const headings = [];
    const entries = delimited(source, sep, (field, rowEnd) => {
      if (!row) headings[column] = field.text;
      else if (headings[column] && field.text.trim() && !/^(?:n\/a|s\/d|sin dato|desconocido|-+)$/i.test(field.text.trim())) {
        field.hint=columnTypes.get(header(headings[column]));
        field.hints=credentialHints(headings[column],field.text);
      }
      column = rowEnd ? 0 : column + 1;
      if (rowEnd) row++;
    });
    return sourceAdapter(ext,source,entries,{type:ext==='csv'?'text/csv':'text/tab-separated-values',notices:['Se conservan los campos, el separador y las comillas de la tabla.']});
  }

  function stripSourceComments(source, matches, valueOf = item => item.value) {
    const parts = [];
    let cursor = 0, job = {};
    for (const match of matches) {
      const found = extractJob(valueOf(match));
      if (found.jobId) job = found;
      parts.push(source.slice(cursor, match.start), source.slice(match.start, match.end).replace(/[^\r\n]/g,''));
      cursor = match.end;
    }
    parts.push(source.slice(cursor));
    return {source:parts.join(''),job};
  }

  const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  const numberTag = 'PX_NUMBER_V1:';
  function jsonScan(source, allowComments) {
    const pattern = /"(?:[^"\\\r\n]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[^\s]/gy;
    const tokens = [], comments = [];
    let cursor = 0;
    while (cursor < source.length) {
      if (/\s/.test(source[cursor])) { cursor++; continue; }
      pattern.lastIndex = cursor;
      const match = pattern.exec(source);
      if (!match) throw new Error('El archivo JSON no se pudo leer.');
      const raw = match[0], start = cursor, end = pattern.lastIndex;
      cursor = end;
      if (allowComments && /^\/[/*]/.test(raw)) {
        comments.push({start,end,value:raw.slice(2,raw.startsWith('/*') ? -2 : undefined)});
      } else tokens.push({start,end,raw});
    }
    return {tokens, comments};
  }

  function validateJson(source, allowComments) {
    if (!allowComments) { JSON.parse(source); return; }
    const {tokens,comments} = jsonScan(source,true);
    const extras = tokens.filter((token,index)=>token.raw===',' && /^[}\]]$/.test(tokens[index+1]?.raw || ''))
      .map(token => ({...token,value:''}));
    const cleaned = stripSourceComments(source, [...comments,...extras].sort((a,b)=>a.start-b.start)).source;
    JSON.parse(cleaned);
  }

  function jsonObjects(tokens) {
    const stack=[], objects=[];
    for (const [index,token] of tokens.entries()) {
      if (token.raw==='{') {
        const scope={keys:new Map(),depth:stack.length};
        stack.push(scope);
        objects.push(scope);
      } else if (token.raw==='[') stack.push(null);
      else if (token.raw==='}'||token.raw===']') stack.pop();
      else if (token.raw.startsWith('"')&&tokens[index+1]?.raw===':'&&stack.at(-1)) {
        const {keys}=stack.at(-1), name=JSON.parse(token.raw);
        if(!keys.has(name))keys.set(name,[]);
        keys.get(name).push(token);
      }
    }
    return objects;
  }

  function refuseNewJsonCollisions(before,after) {
    for (const [index,scope] of after.entries()) {
      const original=before[index]?.keys;
      for (const [name,positions] of scope.keys) {
        if (positions.length>1&&positions.length>(original?.get(name)?.length||0)) {
          throw new Error('Después de sustituir un dato, dos claves JSON quedarían con el mismo nombre.');
        }
      }
    }
  }

  const arbKeyPrefix='veilmarkKeyV1_';
  function arbKeyValue(name) {
    const at=name.startsWith('@')?'@':'', payload=name.slice(at.length);
    if (!payload.startsWith(arbKeyPrefix)) return name;
    const hex=payload.slice(arbKeyPrefix.length);
    if (!/^(?:[a-f0-9]{2})+$/u.test(hex)) return name;
    try {
      const chars=Uint8Array.from(hex.match(/../g),item=>parseInt(item,16));
      const value=new TextDecoder('utf-8',{fatal:true}).decode(chars);
      return encodedReference.test(value)?at+value:name;
    } catch {return name;}
  }
  function arbKeyName(value) {
    if (!encodedReference.test(value)) return value;
    const at=value.startsWith('@')?'@':'';
    const bytes=new TextEncoder().encode(value.slice(at.length));
    return at+arbKeyPrefix+Array.from(bytes,item=>item.toString(16).padStart(2,'0')).join('');
  }

  function openJson(ext, source) {
    const comments = ext === 'jsonc';
    const lines = ext === 'jsonl' || ext === 'ndjson';
    function validate(value) {
      if (lines) for (const line of splitLines(value)) { if (line.text.trim()) JSON.parse(line.text); }
      else validateJson(value,comments);
    }
    try { validate(source); } catch { throw new Error('El archivo .' + ext + ' no contiene JSON válido.'); }
    let job = {};
    if (comments) ({source,job} = stripSourceComments(source,jsonScan(source,true).comments));
    const {tokens} = jsonScan(source,comments);
    const entries = [];
    const omitted=new Map();
    const sourceObjects=jsonObjects(tokens);
    for (const scope of sourceObjects) {
      const aliases=new Set();
      if (ext==='arb'&&scope.depth===0) {
        for (const [name,positions] of scope.keys) {
          if (name.startsWith('@')) continue;
          const other=scope.keys.get('@'+name);
          if (positions.length===1&&other?.length===1) aliases.add(other[0]);
        }
      }
      for (const [name,positions] of scope.keys) {
        if(ext==='arb'&&scope.depth===0&&name.startsWith('@@')) {
          omitted.set('claves de control @@',(omitted.get('claves de control @@')||0)+detectedKey(name).length);
          continue;
        }
        const editable=reviewKey(ext==='arb'?arbKeyValue(name):name);
        if (!editable) continue;
        for (const token of positions) {
          if (aliases.has(token)) continue;
          const other=ext==='arb'&&scope.depth===0&&!name.startsWith('@')&&positions.length===1?scope.keys.get('@'+name):null;
          const nativeArbName=(next,options)=>options?.jobId||options?.sanitize===true?arbKeyName(next):next;
          const linked=other?.length===1?other.map(item=>({start:item.start,end:item.end,encode:(next,options)=>JSON.stringify('@'+nativeArbName(next,options))})):null;
          const encode=ext==='arb'?(next,options)=>JSON.stringify(nativeArbName(next,options)):JSON.stringify;
          entries.push({...editable,start:token.start,end:token.end,encode,linked});
        }
      }
    }
    for (const [index, token] of tokens.entries()) {
      if (tokens[index+1]?.raw === ':') continue;
      const previous = tokens[index-1]?.raw === ':' ? JSON.parse(tokens[index-2].raw) : '';
      const hint = columnTypes.get(header(previous));
      if (ext === 'arb' && previous === '@@locale') continue;
      if (token.raw.startsWith('"')) {
        const value = JSON.parse(token.raw);
        const typed = value.startsWith(numberTag) && encodedReference.test(value);
        const text=typed?value.slice(numberTag.length):value;
        entries.push({start:token.start,end:token.end,text,
          hints:credentialHints(previous,text),
          encode:typed ? next => jsonNumber.test(next)?next:JSON.stringify(numberTag+next) : JSON.stringify,
          hint:hint||(visibleDataUri.test(value)?'id':undefined)});
      } else if (jsonNumber.test(token.raw)) {
        const hints=credentialHints(previous,token.raw);
        if(hint||hints.length) entries.push({start:token.start,end:token.end,text:token.raw,hint,hints,
          encode:next=>jsonNumber.test(next)?next:JSON.stringify(numberTag+next)});
      }
    }
    const notice='Las claves con datos detectables se pueden proteger y recuperar. Los valores recuperan su tipo al restaurarlos.';
    const omittedKeys=omittedNotice(omitted,'las claves de control ARB');
    return sourceAdapter(ext,source,entries,{type:'application/json',job,verify(value) {
      validate(value);
      refuseNewJsonCollisions(sourceObjects,jsonObjects(jsonScan(value,comments).tokens));
    },
      embed:comments ? (output, items) => items.map(item=>'// '+item+'\n').join('')+output : undefined,
      notices:[notice,...(omittedKeys?[omittedKeys]:[])]});
  }

  function unescapeString(raw) {
    return raw.slice(1,-1).replace(/\\(u[0-9a-f]{4}|U[0-9a-f]{4}|x[0-9a-f]{1,2}|[0-7]{1,3}|.)/gi, (_, code) => {
      const escaped = {n:'\n',r:'\r',t:'\t',a:'\x07',b:'\b',f:'\f',v:'\v','"':'"',"'":"'",'\\':'\\','?':'?'};
      if (Object.hasOwn(escaped,code)) return escaped[code];
      if (/^[uUxX]/.test(code) && code.length > 1) return String.fromCharCode(parseInt(code.slice(1),16));
      if (/^[0-7]{1,3}$/.test(code)) return String.fromCharCode(parseInt(code,8));
      return code;
    });
  }

  function poEncode(value) {
    return '"' + value.replace(/[\\"\x00-\x1f]/g,char => {
      const pairs = {'\\':'\\\\','"':'\\"','\n':'\\n','\r':'\\r','\t':'\\t','\b':'\\b','\f':'\\f','\v':'\\v','\x07':'\\a'};
      return pairs[char] || '\\' + char.charCodeAt(0).toString(8).padStart(3,'0');
    }) + '"';
  }

  function openPo(ext,source) {
    const remove = [];
    for (const line of splitLines(source)) {
      const match = /^\s*#(?!,)(.*)$/.exec(line.text);
      if (match) remove.push({start:line.start,end:line.start+line.raw.length,value:match[1]});
      else if (/^\s*#,(?!\s*[\w-]+(?:\s*,\s*[\w-]+)*\s*$)/.test(line.text)) {
        remove.push({start:line.start,end:line.start+line.raw.length,value:''});
      }
    }
    const cleaned = stripSourceComments(source,remove);
    source = cleaned.source.replace(/(charset=)(?!CHARSET)([\w-]+)(?=\\n")/gi,'$1UTF-8');
    const entries = [];
    let current;
    const config = /^\s*(msgctxt|msgid_plural|msgid|msgstr(?:\[\d+\])?)\s+("(?:[^"\\]|\\.)*")\s*$/;
    for (const line of splitLines(source)) {
      const first = config.exec(line.text);
      if (first) {
        const start = line.start + line.text.indexOf(first[2]);
        current = {start,end:start+first[2].length,text:unescapeString(first[2]),encode:poEncode};
        entries.push(current);
        continue;
      }
      const continued = /^\s*("(?:[^"\\]|\\.)*")\s*$/.exec(line.text);
      if (continued && current) {
        current.text += unescapeString(continued[1]);
        current.end = line.start + line.text.indexOf(continued[1]) + continued[1].length;
      } else {
        current = null;
        if (line.text.trim() && !/^\s*#,/.test(line.text)) throw new Error('El catálogo PO contiene una entrada sin reconocer.');
      }
    }
    return sourceAdapter(ext,source,entries,{job:cleaned.job,embed:(output,items)=>items.map(item=>'# '+item+'\n').join('')+output,
      notices:['Se conservan los mensajes originales, las traducciones y los plurales. Los comentarios y mensajes obsoletos se omiten. Conservá todos los marcadores de origen y destino.']});
  }

  function plainEntry(line, from = 0, to = line.text.length, encode, hint) {
    return {start:line.start+from,end:line.start+to,text:line.text.slice(from,to), encode,hint};
  }

  function subtitleClock(ext, text) {
    const patterns = {
      srt: /^\s*\d{1,3}:\d\d:\d\d[,.]\d{1,3}\s*-->\s*\d{1,3}:\d\d:\d\d[,.]\d{1,3}/,
      vtt: /^\s*(?:\d{1,3}:)?\d\d:\d\d\.\d{3}\s*-->\s*(?:\d{1,3}:)?\d\d:\d\d\.\d{3}/,
      sbv: /^\s*\d{1,3}:\d\d:\d\d[.,]\d{1,3}\s*,\s*\d{1,3}:\d\d:\d\d[.,]\d{1,3}/,
      sub: /^\s*\d{1,3}:\d\d:\d\d[.,]\d{1,3}\s*,\s*\d{1,3}:\d\d:\d\d[.,]\d{1,3}/
    };
    return patterns[ext]?.test(text);
  }

  function subtitleLineTokens(line, from, entries, stylePattern) {
    const content = line.text.slice(from);
    let cursor = 0;
    for (const markup of content.matchAll(stylePattern)) {
      if (markup.index > cursor) entries.push(plainEntry(line,from+cursor,from+markup.index));
      const speaker = /^<v(?:\.[^\s>]*)?\s+([^>]+)>$/i.exec(markup[0]);
      if (speaker) {
        const offset = from+markup.index+markup[0].indexOf(speaker[1]);
        entries.push(plainEntry(line,offset,offset+speaker[1].length,undefined,'name'));
      }
      cursor = markup.index + markup[0].length;
    }
    if (cursor < content.length) entries.push(plainEntry(line,from+cursor));
  }

  function openAss(ext, source) {
    const removable = splitLines(source).filter(line=>/^\s*;|^\s*Comment\s*:/i.test(line.text));
    const clean = stripSourceComments(source,removable.map(line=>({start:line.start,end:line.start+line.raw.length,value:line.text.replace(/^\s*;\s*/, '')})));
    const entries = [];
    let events = false, valid = false, format = [];
    for (const line of splitLines(clean.source)) {
      if (/^\s*\[[^\]]+\]\s*$/.test(line.text)) events = /^\s*\[Events\]/i.test(line.text);
      if (/^\s*\[Script Info\]/i.test(line.text)) valid = true;
      const field = /^(\s*[^:\[\]]+:\s*)/.exec(line.text);
      if (!field) continue;
      const label = field[1].replace(/:\s*$/,'').trim().toLowerCase();
      if (events && label === 'format') format = line.text.slice(field[1].length).split(',').map(header);
      if (events && label === 'dialogue') {
        const textPos = format.length ? format.indexOf('text') : 9;
        if (textPos < 0 || (format.length && textPos !== format.length-1)) throw new Error('El campo Text debe estar al final del diálogo ASS o SSA.');
        let start = field[1].length;
        for (let i=0;i<textPos;i++) {
          const comma = line.text.indexOf(',',start);
          if (comma < 0) throw new Error('Hay un diálogo incompleto en el archivo de subtítulos.');
          if (format[i] === 'name') entries.push(plainEntry(line,start,comma,undefined,'name'));
          start = comma+1;
        }
        if (!/\\p[1-9]/i.test(line.text.slice(start))) subtitleLineTokens(line,start,entries,/\{[^}]*\}|\\[nNh]/g);
      } else if (['title','original script','original translation','original editing','original timing','script updated by','update details'].includes(label)) {
        entries.push(plainEntry(line,field[1].length,undefined,undefined,label!=='title' && label!=='update details' ? 'name' : undefined));
      }
    }
    if (!valid) throw new Error('El archivo no corresponde al formato de subtítulos ASS o SSA.');
    return sourceAdapter(ext,clean.source,entries,{job:clean.job,embed:(output,items)=>items.map(item=>'; '+item+'\n').join('')+output,
      notices:['Se conservan los tiempos, los estilos y la estructura de subtítulos. Se omiten los comentarios.']});
  }

  function openSubtitle(ext,source) {
    if (ext === 'ass' || ext === 'ssa') return openAss(ext,source);
    let entries = [], job = {}, valid = false;
    const lines = splitLines(source);
    if (ext === 'vtt' && !/^WEBVTT(?:[\t ]|[\r\n]|$)/.test(lines[0]?.text || '')) throw new Error('No se encontró el encabezado WEBVTT.');
    if (ext === 'lrc') {
      for (const line of lines) {
        const timing = /^(?:\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\])+/.exec(line.text);
        if (timing) {
          valid = true;
          subtitleLineTokens(line,timing[0].length,entries,/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g);
        } else {
          const field = /^\s*\[(ti|ar|al|au|by):([^\]]+)\]\s*$/i.exec(line.text);
          if (field) {
            const offset = line.text.indexOf(':')+1;
            entries.push(plainEntry(line,offset,offset+field[2].length,undefined,['ar','au','by'].includes(field[1].toLowerCase())?'name':undefined));
          }
        }
      }
    } else if (ext === 'sub' && lines.some(line => /^\{\d+\}\{\d+\}/.test(line.text))) {
      valid = true;
      for (const line of lines) {
        const timing = /^\{\d+\}\{\d+\}/.exec(line.text);
        if (timing && !/^\d+(?:\.\d+)?$/.test(line.text.slice(timing[0].length))) {
          subtitleLineTokens(line,timing[0].length,entries,/\{[^}]*\}|\|/g);
        }
      }
    } else {
      if (ext === 'vtt') {
        const removed = [];
        let note = false, notePrivate = false;
        for (const line of lines) {
          if (!line.text.trim()) note = notePrivate = false;
          if (/^\s*NOTE(?:[ \t]|$)/.test(line.text)) note = true;
          if (/^\s*STYLE\s*$/.test(line.text)) notePrivate = true;
          if (note || (notePrivate && !safeCSS(line.text))) {
            removed.push({start:line.start,end:line.start+line.raw.length,value:line.text.replace(/^\s*NOTE\s*/, '')});
          }
        }
        ({source,job} = stripSourceComments(source,removed));
        const firstLine = splitLines(source)[0];
        const description = firstLine?.text.match(/^WEBVTT[ \t]+(\S.*)$/);
        if (description) entries.push(plainEntry(firstLine,firstLine.text.indexOf(description[1])));
      }
      let inCue = false;
      for (const line of splitLines(source)) {
        if (!line.text.trim()) { inCue = false; continue; }
        if (subtitleClock(ext,line.text)) { valid = inCue = true; continue; }
        if (inCue) subtitleLineTokens(line,0,entries,/<[^>]+>|\{\\[^}]*\}|\[br\]/ig);
      }
    }
    if (!valid) throw new Error('No se encontraron marcas de tiempo válidas en el archivo de subtítulos.');
    const embed = ext === 'vtt' ? (output,items) => {
      if (!items.length) return output;
      const index = output.search(/\r\n|\r|\n/);
      return index < 0 ? output : output.slice(0,index) + '\n\n' + items.map(item=>'NOTE '+item).join('\n\n') + '\n\n' + output.slice(index);
    } : undefined;
    return sourceAdapter(ext,source,entries,{job,embed,notices:['Se conservan las marcas de tiempo y el formato del subtítulo.']});
  }

  function openYaml(ext, source) {
    const yaml = globalThis.TranslationSyntax?.yaml;
    if (!yaml) throw new Error('El lector de YAML no está disponible.');
    function documents(content) {
      const docs = yaml.parseAllDocuments(content,{strict:true,uniqueKeys:true,intAsBigInt:true});
      if (docs.some(doc=>doc.errors.length || doc.warnings.some(item=>item.code==='TAG_RESOLVE_FAILED'))) {
        throw new Error('El YAML usa una etiqueta personalizada, tiene claves repetidas o no es válido.');
      }
      return docs;
    }
    const parse = (report = false) => {
      const docs=documents(source);
      const entries = [];
      const omitted=new Map();
      let job = {};
      function noteKey(name,value) {
        if (!report||!value) return;
        const count=detectedKey(value).length;
        if (count) omitted.set(name,(omitted.get(name)||0)+count);
      }
      function strip(node) {
        for (const key of ['comment','commentBefore']) {
          for (const line of (node[key] || '').split('\n')) {
            const next = extractJob(line);
            if (next.jobId) job = next;
          }
          node[key] = undefined;
        }
      }
      for (const doc of docs) {
        strip(doc);
        yaml.visit(doc, {
          Node(key, node, path) {
            strip(node);
            noteKey('anclas YAML',node.anchor);
            if (yaml.isAlias(node)) noteKey('referencias a anclas YAML',node.source);
            if (!yaml.isScalar(node)) return;
            if (path.at(-1)?.key===node) {
              if (typeof node.value==='string') {
                const editable=reviewKey(node.value);
                if (editable) entries.push({...editable,node});
              }
              return;
            }
            const fieldName=String(path.at(-1)?.key?.value || '');
            const hint = columnTypes.get(header(fieldName));
            if (typeof node.value==='string' && node.value.trim()) {
              const typed = node.value.startsWith(numberTag) && encodedReference.test(node.value);
              const text=typed?node.value.slice(numberTag.length):node.value;
              entries.push({node,text,typed,hint:hint||(visibleDataUri.test(node.value)?'id':undefined),hints:credentialHints(fieldName,text)});
            } else if (typeof node.value==='bigint' || Number.isFinite(node.value)) {
              const text=String(node.value),hints=credentialHints(fieldName,text);
              if(hint||hints.length) entries.push({node,text,hint,hints,typed:true});
            }
          }
        });
      }
      return {docs,entries,job,omitted};
    };
    const {entries,job,omitted} = parse(true);
    const namedOmissions=omittedNotice(omitted,'las anclas y sus referencias');
    return {
      ext,...job,blocks:entries.map(entry=>entry.text),
      hints:entries.flatMap(entryHints),
      notices:['Se conservan los documentos, las referencias y los tipos de YAML. Las claves con datos detectables se pueden proteger. Se omiten los comentarios.',
        ...(namedOmissions?[namedOmissions]:[])],
      async save(edits, options = {}) {
        const {docs,entries} = parse();
        entries.forEach((entry,index)=>{
          if (!edits[index]?.length) return;
          const value = buildEdit(entry.text,edits[index]);
          if (!entry.typed) { entry.node.value=value; return; }
          if (/^-?(?:0|[1-9]\d*)$/.test(value)) entry.node.value=BigInt(value);
          else if (jsonNumber.test(value) && Number.isFinite(Number(value))) entry.node.value=Number(value);
          else entry.node.value=numberTag+value;
        });
        const parts = docs.map((doc,index)=> {
          const output = doc.toString();
          return index && !/^%|^---\s/m.test(output) ? '---\n' + output : output;
        });
        const metadata = metaLines(options).map(item=>'# '+item+'\n').join('');
        const output=metadata+parts.join('');
        documents(output);
        return blob(output,'application/yaml');
      }
    };
  }

  function openFluent(ext,source) {
    const fluent = globalThis.TranslationSyntax?.fluent;
    if (!fluent) throw new Error('El lector de Fluent no está disponible.');
    const ast = fluent.parse(source,{withSpans:true});
    if (ast.body.some(entry=>entry.type==='Junk')) throw new Error('El catálogo Fluent contiene expresiones no válidas.');
    let job = {};
    const entries = [], omitted=new Map();
    const parts = new Set(['Message','Term']);
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'TextElement') entries.push({node,text:node.value});
      else if (node.type === 'StringLiteral') entries.push({node,text:node.parse().value,quoted:true});
      else if (node.type==='Identifier') {
        const found=detectedKey(node.name).length;
        if (found) omitted.set('identificadores Fluent',(omitted.get('identificadores Fluent')||0)+found);
      }
      else for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      }
    }
    function findJob(comment) {
      for (const line of (comment?.content || '').split('\n')) {
        const next = extractJob(line);
        if (next.jobId) job = next;
      }
    }
    function catalogue(resource) {
      for (const item of resource.body) {
        if (!parts.has(item.type)) findJob(item);
        else { findJob(item.comment); item.comment=null; visit(item); }
      }
      resource.body = resource.body.filter(item=>parts.has(item.type));
    }
    catalogue(ast);
    const namedOmissions=omittedNotice(omitted,'las claves y referencias .ftl');
    return {
      ext,...job,blocks:entries.map(entry=>entry.text),
      notices:['Se conservan las claves, las variables y las variantes de Fluent. Se omiten los comentarios.',
        ...(namedOmissions?[namedOmissions]:[])],
      async save(edits, options = {}) {
        const result = fluent.parse(fluent.serialize(ast),{withSpans:true});
        const snapshot = entries.splice(0);
        catalogue(result);
        try {
          entries.forEach((entry,index)=>{
            if (!edits[index]?.length) return;
            const value = buildEdit(entry.text,edits[index]);
            entry.node.value = entry.quoted ? value.replace(/\\/g,'\\\\').replace(/"/g,'\\"') : value;
          });
          const metadata = metaLines(options).map(item=>'### '+item+'\n').join('');
          const output = metadata + (metadata?'\n':'') + fluent.serialize(result);
          if (fluent.parse(output).body.some(entry=>entry.type==='Junk')) throw new Error('Los cambios no caben en la estructura de Fluent.');
          return blob(output);
        } finally {
          entries.splice(0,entries.length,...snapshot);
        }
      }
    };
  }

  function propertiesUnescape(value) {
    return value.replace(/\\(u[0-9a-f]{4}|[^\r\n])/gi, (_, code)=> {
      if (/^u[0-9a-f]{4}$/i.test(code)) return String.fromCharCode(parseInt(code.slice(1),16));
      return ({t:'\t',f:'\f',r:'\r',n:'\n'})[code] ?? code;
    });
  }

  function propertiesEscape(value) {
    return value.replace(/^[ \t\f]+|[\\\t\r\n\f]/g, match=>{
      const map={' ':'\\ ','\t':'\\t','\f':'\\f','\r':'\\r','\n':'\\n','\\':'\\\\'};
      return Array.from(match,char=>map[char]).join('');
    });
  }

  function propertyKeyEscape(value) {
    return value.replace(/[\\\t\r\n\f :=#!\u0080-\uffff]/g,char => {
      if (char.charCodeAt(0)>=128) return '\\u'+char.charCodeAt(0).toString(16).padStart(4,'0');
      const control={'\t':'\\t','\r':'\\r','\n':'\\n','\f':'\\f'};
      return control[char]||'\\'+char;
    });
  }

  function openConfig(ext,source) {
    const java = ext === 'properties', desktop = ext === 'desktop';
    const lines = splitLines(source);
    const comment = java ? /^\s*[#!]\s?/ : /^\s*[#;]\s?/;
    const removed = lines.filter(line=>comment.test(line.text)).map(line=>({start:line.start,end:line.start+line.raw.length,value:line.text.replace(comment,'')}));
    const clean = stripSourceComments(source,removed);
    const entries = [], omitted=new Map();
    function keepTechnical(label,value) {
      const found=detectedKey(value).length;
      if (found) omitted.set(label,(omitted.get(label)||0)+found);
    }
    const logical = [];
    for (const line of splitLines(clean.source)) {
      if (java && logical.at(-1)?.continues) {
        const current = logical.at(-1);
        current.text = current.text.slice(0,-1) + line.text.trimStart();
        current.end = line.start+line.text.length;
        current.continues = /(?:^|[^\\])(?:\\\\)*\\$/.test(current.text);
      } else logical.push({start:line.start,end:line.start+line.text.length,text:line.text,continues:java&&/(?:^|[^\\])(?:\\\\)*\\$/.test(line.text)});
    }
    for (const line of logical) {
      if (line.continues) throw new Error('Hay una propiedad con continuación de línea incompleta.');
      if (!line.text.trim()) continue;
      const section = /^\s*\[([^\]]+)\]\s*$/.exec(line.text);
      if (!java && section) {
        keepTechnical('nombres de sección',section[1]);
        continue;
      }
      const field = java
        ? /^(\s*(?:[^\\\s:=]|\\.)+)(?:\s*[:=]\s*|\s+)([\s\S]*)$/.exec(line.text)
        : /^(\s*[^=:\[\]]+?)\s*[:=]\s*([\s\S]*)$/.exec(line.text);
      if (!field) {
        if (java) {
          const keyOnly=/^\s*((?:[^\\\s:=]|\\.)+)\s*$/.exec(line.text);
          if (keyOnly) {
            const offset=line.text.indexOf(keyOnly[1]), key=propertiesUnescape(keyOnly[1]), editable=reviewKey(key);
            if (editable&&clean.source.slice(line.start+offset,line.start+offset+keyOnly[1].length)===keyOnly[1]) {
              entries.push({...editable,start:line.start+offset,end:line.start+offset+keyOnly[1].length,encode:propertyKeyEscape});
            } else if (editable) keepTechnical('claves Java Properties continuadas',key);
          }
        }
        if (java || !desktop) continue;
        throw new Error('Hay una propiedad sin reconocer en el archivo.');
      }
      const name = field[1].trim();
      const rawKey=field[1].trimStart(), keyOffset=field[1].length-rawKey.length;
      const value = field[2];
      const offset = field[0].length-value.length;
      const prefix = clean.source.slice(line.start,line.end).split(/\r\n|\r|\n/)[0];
      const key=java?propertiesUnescape(rawKey):name;
      if (java) {
        const editable=reviewKey(key);
        if (editable&&offset<=prefix.length&&prefix.slice(keyOffset,keyOffset+rawKey.length)===rawKey) {
          entries.push({...editable,start:line.start+keyOffset,end:line.start+keyOffset+rawKey.length,encode:propertyKeyEscape});
        } else if (editable) keepTechnical('claves Java Properties continuadas',key);
      } else keepTechnical(desktop?'claves de Desktop Entry':'claves INI',key);
      const decodedValue=java?propertiesUnescape(value):value;
      const hints=credentialHints(key,decodedValue);
      if (offset > prefix.length) {
        if (!value.trim()) continue;
        entries.push({start:line.start,end:line.end,text:decodedValue,encode:patched=>name+'='+propertiesEscape(patched),
          hint:columnTypes.get(header(key)),hints});
      } else entries.push({start:line.start+offset,end:line.end,text:decodedValue,encode:java?propertiesEscape:undefined,
        hint:columnTypes.get(header(key)),hints});
    }
    const namedOmissions=omittedNotice(omitted,'las claves y secciones de .'+ext);
    const description=java?'Se conservan los separadores y la estructura de Java Properties. Las claves con datos detectables se pueden proteger.'
      :'Se protegen los valores de .'+ext+'. Se conservan las claves y los nombres de sección que usan los programas.';
    return sourceAdapter(ext,clean.source,entries,{job:clean.job,embed:(output,items)=>items.map(item=>'# '+item+'\n').join('')+output,
      notices:[description+' Se omiten los comentarios.',...(namedOmissions?[namedOmissions]:[])]});
  }

  function openStrings(ext,source) {
    const tokens = /"(?:[^"\\]|\\.)*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|[=;]/g;
    const comments = [];
    for (const m of source.matchAll(tokens)) if (m[0].startsWith('/')) comments.push({start:m.index,end:m.index+m[0].length,value:m[0].slice(2,m[0].startsWith('/*')?-2:undefined)});
    const clean = stripSourceComments(source,comments);
    const values = /("(?:[^"\\]|\\.)*")\s*=\s*("(?:[^"\\]|\\.)*")\s*;/g;
    const entries = [];
    let last = 0;
    for (const match of clean.source.matchAll(values)) {
      if (clean.source.slice(last,match.index).trim()) throw new Error('No se pudo leer la sintaxis de las cadenas de Apple.');
      const keyName=unescapeString(match[1]);
      const key=reviewKey(keyName);
      if (key) entries.push({...key,start:match.index,end:match.index+match[1].length,encode:poEncode});
      const start = match.index + match[0].indexOf(match[2],match[1].length);
      const text=unescapeString(match[2]);
      entries.push({start,end:start+match[2].length,text,encode:poEncode,hints:credentialHints(keyName,text)});
      last = match.index+match[0].length;
    }
    if (clean.source.slice(last).trim()) throw new Error('El archivo no es un catálogo de cadenas de Apple válido.');
    return sourceAdapter(ext,clean.source,entries,{job:clean.job,embed:(output,items)=>items.map(item=>'/* '+item+' */\n').join('')+output,
      notices:['Se conservan las parejas clave–valor de Apple .strings. Si se detecta un dato en una clave, se puede proteger y recuperar en esa clave. Se omiten los comentarios.']});
  }

  const binaryContactProperties = names('PHOTO LOGO SOUND KEY ATTACH IMAGE X-APPLE-STRUCTURED-LOCATION X-MOZILLA-HTML');
  const retainedContactProperties = names('BEGIN END VERSION PRODID CALSCALE METHOD KIND CLASS RRULE RDATE EXDATE SEQUENCE STATUS TRANSP ACTION TRIGGER VALUE DTSTART DTEND DTSTAMP LAST-MODIFIED CREATED GENDER TZID RELATED-TO');
  const contactHints = new Map(Object.entries({FN:'name',N:'name',NICKNAME:'name',EMAIL:'email',TEL:'phone',ADR:'address',LABEL:'address',
    BDAY:'birth',ANNIVERSARY:'birth',CONTACT:'name',GEO:'address',ORGANIZER:'email',ATTENDEE:'email',CN:'name'}));
  const typedContactFields = names('BDAY ANNIVERSARY GEO');
  const typedContactPrefix = 'X-ANONYMIZER-FIELD-';
  const contactValue = text => text.replace(/\\([nN,;\\])/g,(_,char)=>/[nN]/.test(char)?'\n':char);
  const encodeContact = value => value.replace(/[\\,;\r\n]/g,char=>char==='\r'?'':char==='\n'?'\\n':'\\'+char);
  function openContact(ext,source) {
    const isCalendar = ['ics','ifb'].includes(ext);
    if (!new RegExp('^\\s*BEGIN:'+(isCalendar?'VCALENDAR':'VCARD')+'\\s*$', 'im').test(source)) {
      throw new Error('El archivo no contiene un calendario o una tarjeta de contacto válida.');
    }
    const unfolded = source.replace(/(?:\r\n|\r|\n)[ \t]/g,'');
    const entries = [], removed = [];
    for (const line of splitLines(unfolded)) {
      const field = /^(?:[a-z0-9-]+\.)?([a-z0-9-]+)((?:;(?:"[^"]*"|[^":])*)?)\s*:/i.exec(line.text);
      if (!field) continue;
      const property = field[1].toUpperCase();
      if (binaryContactProperties.has(property) || /\bENCODING=(?:B|BASE64)(?:;|$)/i.test(field[2])) {
        removed.push({start:line.start,end:line.start+line.raw.length,value:''});
      }
      if (/\bENCODING=QUOTED-PRINTABLE(?:;|$)/i.test(field[2])) throw new Error('La tarjeta usa una codificación antigua. Guardala como vCard 3.0 o 4.0.');
    }
    const clean = stripSourceComments(unfolded,removed);
    for (const line of splitLines(clean.source)) {
      const field = /^(?:[a-z0-9-]+\.)?([a-z0-9-]+)((?:;(?:"[^"]*"|[^":])*)?)\s*:/i.exec(line.text);
      if (!field) continue;
      const originalProperty = field[1].toUpperCase();
      const property = originalProperty.startsWith(typedContactPrefix) ? originalProperty.slice(typedContactPrefix.length) : originalProperty;
      if (retainedContactProperties.has(property)) continue;
      if (typedContactFields.has(property)) {
        const value = line.text.slice(field[0].length);
        const header = field[0].replace(new RegExp('\\b'+typedContactPrefix,'i'),'');
        entries.push({start:line.start,end:line.start+line.text.length,text:value,hint:contactHints.get(property),
          encode:value=>encodedReference.test(value) ? header.replace(new RegExp('\\b'+property+'(?=[:;\\s])','i'),typedContactPrefix+property)+value : header+value});
        continue;
      }
      for (const attribute of field[0].matchAll(/;(CN|LABEL)=("[^"]*"|[^;:]+)/ig)) {
        const raw = attribute[2], quote = raw.startsWith('"');
        const start = attribute.index + attribute[0].indexOf(raw);
        entries.push({start:line.start+start,end:line.start+start+raw.length,text:quote?raw.slice(1,-1):raw,
          encode:value=>value.includes('"')?value.replace(/"/g,'^\''):quote?'"'+value+'"':value,hint:contactHints.get(attribute[1].toUpperCase())});
      }
      const valueStart = field[0].length;
      const mail = /^mailto:/i.exec(line.text.slice(valueStart));
      if (mail) {
        entries.push(plainEntry(line,valueStart+mail[0].length,undefined,undefined,contactHints.get(property)));
        continue;
      }
      const value = line.text.slice(valueStart);
      if (['N','ADR','ORG','CATEGORIES'].includes(property)) {
        for (const match of value.matchAll(/(?:\\.|[^;,\\])+/g)) {
          entries.push({start:line.start+valueStart+match.index,end:line.start+valueStart+match.index+match[0].length,
            text:contactValue(match[0]),encode:encodeContact,hint:contactHints.get(property)});
        }
      } else entries.push({start:line.start+valueStart,end:line.start+line.text.length,text:contactValue(value),
        encode:encodeContact,hint:contactHints.get(property)});
    }
    const markerProperty = 'X-ANONYMIZER:';
    const metadata = splitLines(clean.source).filter(line=>line.text.startsWith(markerProperty));
    if (metadata.length) {
      const next = stripSourceComments(clean.source,metadata.map(line=>({start:line.start,end:line.start+line.raw.length,value:line.text.slice(markerProperty.length)})));
      // Metadata is excluded from field scanning, then the clean file is parsed once more for exact offsets.
      const adapter = openContact(ext,next.source);
      return {...adapter,...next.job};
    }
    function embed(output,items) {
      const newline = output.indexOf('\n');
      if (newline<0 || !items.length) return output;
      const lines = items.map(item => (markerProperty+item).match(/.{1,65}/g).join('\r\n ')+'\r\n');
      return output.slice(0,newline+1)+lines.join('')+output.slice(newline+1);
    }
    return sourceAdapter(ext,clean.source,entries,{embed,type:isCalendar?'text/calendar':'text/vcard',
      notices:['Se conservan la estructura y los campos de texto. Se retiran las imágenes, los adjuntos y las claves incrustadas.']});
  }

  function openProse(ext,source) {
    const comment = ext==='adoc'||ext==='asciidoc'?/^\s*\/\/\s?/ : ext==='org'?/^\s*#\s+/ : ext==='rst'?/^\s*\.\.\s+(?!\S+::)/ : null;
    const removed = comment ? splitLines(source).filter(line=>comment.test(line.text)).map(line=>({
      start:line.start,end:line.start+line.raw.length,value:line.text.replace(comment,'')
    })) : [];
    ({source} = stripSourceComments(source,removed));
    const edits = splitLines(source).map(line=>{
      const directive = /^(?:\s*#\+[\w-]+:|\s*(?:include|image|video|audio)::|\s*\.\.\s+(?:raw|include|image|figure)::)\s*/i.exec(line.text);
      return plainEntry(line,directive?.[0].length || 0);
    });
    return sourceAdapter(ext,source,edits,{notices:['Se mantienen las líneas y los delimitadores del marcado de texto. Revisá los identificadores y enlaces antes de compartir.']});
  }

  async function open(file) {
    const ext = file.name.split('.').at(-1).toLowerCase();
    if (!extensions.includes(ext)) return null;
    if (file.size > 60_000_000) throw new Error('Elegí un archivo de hasta 60 MB.');
    const source = textFile(new Uint8Array(await file.arrayBuffer()));
    if (/[\x00-\x08\x0e-\x1f]/.test(source)) throw new Error('El archivo contiene datos binarios o una codificación incompatible.');
    if (xmlRoots.has(ext) || htmlTypes.includes(ext)) return openMarkup(ext,source);
    if (ext==='csv'||ext==='tsv') return openDelimited(ext,source);
    if (jsonTypes.includes(ext)) return openJson(ext,source);
    if (subtitleTypes.includes(ext)) return openSubtitle(ext,source);
    if (ext==='po'||ext==='pot') return openPo(ext,source);
    if (ext==='yaml'||ext==='yml') return openYaml(ext,source);
    if (ext==='ftl') return openFluent(ext,source);
    if (ext==='strings') return openStrings(ext,source);
    if (['vcf','vcard','ics','ifb'].includes(ext)) return openContact(ext,source);
    if (proseTypes.includes(ext)) return openProse(ext,source);
    return openConfig(ext,source);
  }

  globalThis.TranslationFormats = Object.freeze({extensions,open});
})();
