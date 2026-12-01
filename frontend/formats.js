(() => {
  'use strict';

  const guide = 'PX_TRANSLATION_GUIDE_V1 ';
  const utf8 = new TextEncoder();
  const maxFile = 25 * 1024 * 1024;
  const mainPart = 'word/document.xml';
  const officeNamespaces = new Set([
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
  ]);
  const customNamespaces = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships',
  ]);
  const wordExtensionNS = /^http:\/\/schemas\.microsoft\.com\/office\/word\//;
  const xmlNS = 'http://www.w3.org/XML/1998/namespace';
  const editablePart = /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/;
  const standardPart = /^word\/(?:styles(?:WithEffects)?|settings|webSettings|fontTable|numbering|theme\/theme\d+)\.xml$/;
  const disposablePart = /^(?:docProps\/|customXml\/|word\/(?:glossary\/|printerSettings\/|(?:comments\w*|people|person)\.xml$|_rels\/(?:comments\w*|people|person)\.xml\.rels$))/i;
  const docxMediaType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const wordMainContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
  const extensions = ['docx', 'txt', 'md'];

  const decode = (data, xml = false) => {
    if (data[0] === 0xff && data[1] === 0xfe) {
      return {text: new TextDecoder('utf-16le', {fatal: true}).decode(data), encoding: 'utf-16le'};
    }
    if (data[0] === 0xfe && data[1] === 0xff) {
      return {text: new TextDecoder('utf-16be', {fatal: true}).decode(data), encoding: 'utf-16be'};
    }
    const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
    try {
      return {text: new TextDecoder('utf-8', {fatal: true}).decode(data), encoding: bom ? 'utf-8-bom' : 'utf-8'};
    } catch (error) {
      if (xml || bom) throw error;
      return {text: new TextDecoder('windows-1252').decode(data), encoding: 'utf-8'};
    }
  };

  function encodeText(text, encoding) {
    if (encoding === 'utf-8-bom') return utf8.encode('\ufeff' + text);
    if (encoding === 'utf-8') return utf8.encode(text);
    const bytes = new Uint8Array(2 + text.length * 2);
    const view = new DataView(bytes.buffer);
    const littleEndian = encoding === 'utf-16le';
    view.setUint16(0, 0xfeff, littleEndian);
    for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian);
    return bytes;
  }

  function validatedEdits(edits, text) {
    let end = 0;
    for (const edit of edits) {
      if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end) ||
          edit.start < end || edit.end < edit.start || edit.end > text.length ||
          typeof edit.value !== 'string') {
        throw new Error('Los cambios no coinciden con el texto del documento.');
      }
      end = edit.end;
    }
    return edits;
  }

  function openText(data, ext) {
    let {text, encoding} = decode(data);
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) {
      throw new Error('El archivo contiene caracteres binarios. Guardalo como texto y volvé a probar.');
    }
    const isMarkdown = ext === 'md';
    const cleanComments = (value) => value.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    // Guides are appended after one separator. Remove it on import with the reserved trailing guide.
    const cleanGuide = (value) => value.replace(/(?:\r?\n){0,2}<!--[\t ]*PX_TRANSLATION_GUIDE_V1 [\s\S]*?-->[\t ]*(?:\r?\n)?$/, '');
    const source = text;
    if (isMarkdown) text = cleanComments(cleanGuide(text));
    return {
      ext,
      blocks: [text],
      notices: source !== text && isMarkdown && /<!--(?![\t ]*PX_TRANSLATION_GUIDE_V1 )/.test(source) ? ['Se quitaron los comentarios ocultos de Markdown.'] : [],
      async save(edits, {instruction} = {}) {
        let cursor = 0;
        const output = [];
        for (const {start, end, value} of validatedEdits(edits[0] || [], text)) {
          output.push(text.slice(cursor, start), value);
          cursor = end;
        }
        output.push(text.slice(cursor));
        if (isMarkdown && instruction) {
          const newline = text.includes('\r\n') ? '\r\n' : '\n';
          output.push(newline, newline, '<!-- ', guide, instruction.replace(/--/g, '—'), ' -->');
        }
        return new Blob([encodeText(output.join(''), encoding)], {
          type: isMarkdown ? 'text/markdown' : 'text/plain',
        });
      },
    };
  }

  const elementList = (root) => Array.from(root.getElementsByTagName('*'));
  const isWord = (node, name) => node && officeNamespaces.has(node.namespaceURI) && node.localName === name;
  const wordChildren = (node, name) => node ? Array.from(node.children).filter((child) => isWord(child, name)) : [];
  const wordChild = (node, name) => wordChildren(node, name)[0];
  const wordAttr = (node, name) => node.getAttributeNS(node.namespaceURI, name);

  function parseXml(data) {
    const {text} = decode(data, true);
    if (/<!DOCTYPE\b|<!ENTITY\b/i.test(text)) throw new Error('El Word contiene construcciones XML incompatibles.');
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (!xml.documentElement || xml.getElementsByTagNameNS('*', 'parsererror').length) {
      throw new Error('La estructura interna del Word está dañada.');
    }
    const walker = xml.createTreeWalker(xml, 128 | 64);
    const remove = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) remove.push(node);
    remove.forEach((node) => node.remove());
    return xml;
  }

  function fileOfRelationship(path) {
    if (path === '_rels/.rels') return '';
    const match = path.match(/^(.*\/)\_rels\/([^/]+)\.rels$/);
    return match ? match[1] + match[2] : null;
  }

  function classification(path) {
    if (path === '[Content_Types].xml' || editablePart.test(path) || standardPart.test(path)) return 'keep';
    const rel = fileOfRelationship(path);
    if (rel === '' || (rel && (editablePart.test(rel) || standardPart.test(rel)))) return 'keep';
    if (disposablePart.test(path)) return 'drop';
    if (/^word\/media\/[^/]+$/i.test(path)) return 'image';
    return 'unknown';
  }

  async function unpack(file) {
    const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (file.size < 22 || header[0] !== 0x50 || header[1] !== 0x4b) {
      throw new Error('El archivo no es un Word .docx válido.');
    }
    let count = 0;
    let size = 0;
    let payload = false;
    let unfamiliar = false;
    let discarded = false;
    const names = new Set();
    const media = new Set();
    let extracted, archive, data;
    const filter = (entry) => {
        const path = entry.name;
        if (++count > 700 || names.has(path) || /[\\:\x00-\x1f]/.test(path) ||
            /(?:^|\/)(?:\.{1,2}|__proto__|prototype|constructor)(?:$|\/)/.test(path) || path.startsWith('/')) {
          throw new Error('El Word contiene elementos internos incompatibles.');
        }
        names.add(path);
        if (path.endsWith('/')) return false;
        const part = classification(path);
        if (part === 'drop') {
          discarded = true;
          return false;
        }
        if (part === 'image') {
          media.add(path);
          return false;
        }
        if (part === 'unknown') {
          if (/\/embeddings\/|\/charts\/|vba|activex/i.test(path)) payload = true;
          else unfamiliar = true;
          return false;
        }
        size += entry.originalSize;
        if (entry.originalSize > 10 * 1024 * 1024 || size > 50 * 1024 * 1024) {
          throw new Error('El contenido descomprimido del Word es demasiado grande.');
        }
        return true;
    };
    try {
      if (globalThis.ZipRanges?.index) {
        archive = await ZipRanges.index(file, {maxEntries: 700});
        extracted = Object.create(null);
        for (const member of archive.members) {
          if (filter(member)) extracted[member.name] = await archive.read(member);
        }
      } else {
        data = new Uint8Array(await file.arrayBuffer());
        extracted = globalThis.fflate.unzipSync(data, {filter});
      }
    } catch (error) {
      if (error.message.startsWith('El ')) throw error;
      throw new Error('El archivo .docx no se pudo leer. Probá abrirlo en Word y guardarlo como una copia nueva.');
    }
    if (payload) throw new Error('Este Word contiene gráficos, macros u objetos incrustados que pueden mostrar datos personales. Retiralos de una copia y volvé a abrirla.');
    if (unfamiliar || !extracted[mainPart] || !extracted['_rels/.rels'] || !extracted['[Content_Types].xml']) {
      throw new Error('Este Word tiene componentes internos no compatibles. Probá guardarlo como un .docx simple.');
    }
    return {extracted, discarded, media, archive, data};
  }

  function resolvedTarget(parent, target) {
    if (!target) return null;
    let path;
    try {
      path = decodeURIComponent(target);
    } catch {
      return null;
    }
    if (/[?#:\\\x00-\x1f]/.test(path)) return null;
    const segments = (path.startsWith('/') ? path.slice(1) : parent.slice(0, parent.lastIndexOf('/') + 1) + path).split('/');
    const result = [];
    for (const segment of segments) {
      if (segment === '..') {
        if (!result.length) return null;
        result.pop();
      } else if (segment && segment !== '.') result.push(segment);
    }
    return result.join('/');
  }

  function orderedTextPaths(parts) {
    return Array.from(parts.keys()).filter((path) => editablePart.test(path)).sort((a, b) => {
      if (a === mainPart) return -1;
      if (b === mainPart) return 1;
      return a.localeCompare(b, 'en', {numeric: true});
    });
  }

  function orderedImages(parts, media) {
    const found = new Set();
    for (const path of orderedTextPaths(parts)) {
      const split = path.lastIndexOf('/') + 1;
      const relPath = path.slice(0, split) + '_rels/' + path.slice(split) + '.rels';
      const rels = parts.get(relPath);
      if (!rels) continue;
      const links = new Map();
      for (const node of Array.from(rels.documentElement.children)) {
        if (!node.getAttribute('Type')?.endsWith('/image')) continue;
        const target = resolvedTarget(path, node.getAttribute('Target'));
        if (media.has(target)) links.set(node.getAttribute('Id'), target);
      }
      for (const node of elementList(parts.get(path))) {
        for (const attribute of Array.from(node.attributes)) {
          if (customNamespaces.has(attribute.namespaceURI) && links.has(attribute.value)) {
            found.add(links.get(attribute.value));
          }
        }
      }
    }
    const rasterName = /\.(?:jpe?g|jfif|png|gif|bmp|tiff?|webp|avif|heic|heif)$/i;
    return Array.from(found.size ? found : media).filter((path) => rasterName.test(path));
  }

  async function readImages(data, orderedNames, archive) {
    const selected = new Set(orderedNames);
    let expansion = 0;
    if (archive) {
      const files = new Map();
      for (const member of archive.members) {
        if (!selected.has(member.name)) continue;
        expansion = ZipRanges.membersTotal(expansion, member, 60 * 1024 * 1024);
        files.set(member.name, await archive.read(member));
      }
      return orderedNames.map((name) => new File([files.get(name)], name.slice(name.lastIndexOf('/') + 1)));
    }
    const extracted = globalThis.fflate.unzipSync(data, {filter({name, originalSize}) {
      if (!selected.has(name)) return false;
      expansion += originalSize;
      if (expansion > 60 * 1024 * 1024) throw new Error('Las imágenes incrustadas son demasiado grandes para leerlas juntas.');
      return true;
    }});
    return orderedNames.map((name) => new File([extracted[name]], name.slice(name.lastIndexOf('/') + 1)));
  }

  function sanitizePackage(parts, notices) {
    const contentTypes = parts.get('[Content_Types].xml').documentElement;
    let hasMainType = false;
    for (const entry of Array.from(contentTypes.children)) {
      if (entry.localName === 'Default' && !/^(?:xml|rels)$/i.test(entry.getAttribute('Extension') || '')) {
        entry.remove();
      }
      if (entry.localName !== 'Override') continue;
      const name = resolvedTarget('', entry.getAttribute('PartName'));
      if (name === mainPart) hasMainType = entry.getAttribute('ContentType') === wordMainContentType;
      if (!parts.has(name)) entry.remove();
    }
    if (contentTypes.localName !== 'Types' || !hasMainType) {
      throw new Error('El documento no tiene un formato Word .docx compatible.');
    }

    const keptIds = new Map();
    let mainLinked = false;
    let linksRemoved = false;
    for (const [path, document] of parts) {
      if (!path.endsWith('.rels')) continue;
      const source = fileOfRelationship(path);
      const ids = new Set();
      keptIds.set(source, ids);
      if (document.documentElement.localName !== 'Relationships') throw new Error('Los vínculos internos del Word están dañados.');
      for (const relation of Array.from(document.documentElement.children)) {
        const type = relation.getAttribute('Type') || '';
        const target = resolvedTarget(source, relation.getAttribute('Target'));
        const isMain = target === mainPart && type.endsWith('/officeDocument');
        if (type.endsWith('/hyperlink') || relation.getAttribute('TargetMode')?.toLowerCase() === 'external') {
          linksRemoved = true;
          relation.remove();
        } else if (!target || !parts.has(target) || (!source && !isMain)) {
          relation.remove();
        } else {
          ids.add(relation.getAttribute('Id'));
          if (!source && isMain) mainLinked = true;
        }
      }
    }
    if (!mainLinked) throw new Error('Falta el vínculo al documento principal de Word.');
    if (linksRemoved) notices.add('Se quitaron los destinos de los vínculos externos.');

    for (const [path, document] of parts) {
      if (!path.startsWith('word/') || path.endsWith('.rels')) continue;
      const kept = keptIds.get(path);
      for (const node of elementList(document)) {
        for (const attribute of Array.from(node.attributes)) {
          if (customNamespaces.has(attribute.namespaceURI) && !kept?.has(attribute.value)) {
            node.removeAttributeNode(attribute);
          }
          if (officeNamespaces.has(attribute.namespaceURI) && /^rsid/i.test(attribute.localName)) {
            node.removeAttributeNode(attribute);
          }
          if (wordExtensionNS.test(attribute.namespaceURI || '') && /^(?:paraId|textId|docId)$/i.test(attribute.localName)) {
            node.removeAttributeNode(attribute);
          }
        }
      }
    }
  }

  function unwrap(node, content = node) {
    const kept = node.ownerDocument.createDocumentFragment();
    while (content.firstChild) kept.appendChild(content.firstChild);
    node.replaceWith(kept);
  }

  function propertiesHidden(properties) {
    return ['vanish', 'webHidden', 'specVanish'].some((name) => wordChildren(properties, name).some(
      (element) => !/^(?:false|off|0)$/i.test(wordAttr(element, 'val') || 'true'),
    ));
  }

  function hiddenStyles(parts) {
    const styleDocs = [parts.get('word/styles.xml'), parts.get('word/stylesWithEffects.xml')].filter(Boolean);
    const definitions = new Map();
    let hiddenDefault = false;
    for (const document of styleDocs) {
      hiddenDefault ||= propertiesHidden(wordChild(wordChild(wordChild(document.documentElement, 'docDefaults'), 'rPrDefault'), 'rPr'));
      for (const style of wordChildren(document.documentElement, 'style')) {
        const base = wordChild(style, 'basedOn');
        const id = wordAttr(style, 'styleId');
        const current = definitions.get(id);
        definitions.set(id, {
          hide: current?.hide || propertiesHidden(wordChild(style, 'rPr')),
          parent: (base && wordAttr(base, 'val')) || current?.parent,
        });
        if (/^(?:true|on|1)$/i.test(wordAttr(style, 'default') || '')) hiddenDefault ||= definitions.get(id).hide;
        if (wordChildren(style, 'tblStylePr').some((condition) => propertiesHidden(wordChild(condition, 'rPr')))) {
          throw new Error('Este Word oculta texto con un estilo de tabla que el programa no puede revisar.');
        }
      }
    }
    const hidden = new Set();
    for (const key of definitions.keys()) {
      const checked = new Set();
      for (let id = key; id && !checked.has(id); id = definitions.get(id)?.parent) {
        if (definitions.get(id)?.hide) {
          hidden.add(key);
          break;
        }
        checked.add(id);
      }
    }
    if (hiddenDefault) throw new Error('Este Word oculta texto con su estilo predeterminado. Guardá una copia con el texto visible.');
    return hidden;
  }

  function cleanCustomStyles(parts) {
    const builtInIds = new Set();
    const candidates = [];
    for (const path of ['word/styles.xml', 'word/stylesWithEffects.xml']) {
      const document = parts.get(path);
      if (!document) continue;
      for (const style of wordChildren(document.documentElement, 'style')) {
        const id = wordAttr(style, 'styleId');
        if (!id) continue;
        if (/^(?:true|on|1)$/i.test(wordAttr(style, 'customStyle') || '')) {
          candidates.push(style);
        } else builtInIds.add(id);
      }
    }
    const definitions = candidates.filter((style) => {
      const link = wordChild(style, 'link');
      const name = wordChild(style, 'name');
      const linkedId = link && wordAttr(link, 'val');
      const id = wordAttr(style, 'styleId');
      const isBuiltInPair = builtInIds.has(linkedId) && id === linkedId + 'Char' &&
        name && wordAttr(name, 'val')?.replace(/\s/g, '') === id;
      if (isBuiltInPair) builtInIds.add(id);
      return !isBuiltInPair;
    });
    const customIds = new Set(definitions.map((style) => wordAttr(style, 'styleId')));
    const names = new Map();
    let count = 0;
    for (const oldID of customIds) {
      let id;
      do {
        id = 'PXCustomStyle' + ++count;
      } while (builtInIds.has(id));
      names.set(oldID, {id, label: 'Estilo personalizado ' + count});
    }
    let changed = false;
    for (const style of definitions) {
      const {id, label} = names.get(wordAttr(style, 'styleId'));
      const name = wordChild(style, 'name');
      if (wordAttr(style, 'styleId') !== id) {
        style.setAttributeNS(style.namespaceURI, (style.prefix || 'w') + ':styleId', id);
        changed = true;
      }
      if (name && wordAttr(name, 'val') !== label) {
        name.setAttributeNS(name.namespaceURI, (name.prefix || 'w') + ':val', label);
        changed = true;
      }
      for (const alias of wordChildren(style, 'aliases')) {
        alias.remove();
        changed = true;
      }
    }
    if (!changed) return false;
    const styleRefs = /^(?:pStyle|rStyle|tblStyle|basedOn|next|link|styleLink|numStyleLink)$/;
    for (const [path, document] of parts) {
      if (!editablePart.test(path) && !standardPart.test(path)) continue;
      for (const node of elementList(document)) {
        if (!officeNamespaces.has(node.namespaceURI) || !styleRefs.test(node.localName)) continue;
        const replacement = names.get(wordAttr(node, 'val'));
        if (replacement) node.setAttributeNS(node.namespaceURI, (node.prefix || 'w') + ':val', replacement.id);
      }
    }
    return true;
  }

  function paragraphOf(node) {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (isWord(parent, 'p')) return parent;
    }
    return null;
  }

  function safeField(instruction) {
    return /^\s*(?:PAGE|NUMPAGES|SECTION|SECTIONPAGES)(?:\s+\\\*\s+(?:MERGEFORMAT|Arabic|Roman|alphabetic))*\s*$/i.test(instruction);
  }

  function cleanFields(document) {
    const stack = [];
    let changed = false;
    for (const node of elementList(document)) {
      if (isWord(node, 'fldSimple')) {
        if (!safeField(wordAttr(node, 'instr') || '')) {
          unwrap(node);
          changed = true;
        }
      } else if (isWord(node, 'fldChar')) {
        const type = wordAttr(node, 'fldCharType');
        if (type === 'begin') stack.push({nodes: [node], instruction: ''});
        else if (stack.length && (type === 'separate' || type === 'end')) {
          const field = stack.at(-1);
          field.nodes.push(node);
          if (type === 'end') {
            stack.pop();
            if (!safeField(field.instruction)) {
              field.nodes.forEach((entry) => entry.remove());
              changed = true;
            }
          }
        } else {
          node.remove();
          changed = true;
        }
      } else if (isWord(node, 'instrText')) {
        const field = stack.at(-1);
        if (field) {
          field.nodes.push(node);
          field.instruction += node.textContent;
        } else {
          node.remove();
          changed = true;
        }
      }
    }
    for (const field of stack) {
      field.nodes.forEach((entry) => entry.remove());
      changed = true;
    }
    return changed;
  }

  const revisionRemove = new Set(['del', 'delText', 'delInstrText', 'moveFrom', 'moveFromRangeStart', 'moveFromRangeEnd',
    'moveToRangeStart', 'moveToRangeEnd', 'rPrChange', 'pPrChange', 'sectPrChange', 'tblGridChange',
    'tblPrChange', 'trPrChange', 'tcPrChange', 'tblPrExChange', 'numberingChange', 'cellDel', 'cellIns', 'cellMerge']);
  const hiddenRemove = new Set(['commentRangeStart', 'commentRangeEnd', 'commentReference', 'annotationRef',
    'bookmarkStart', 'bookmarkEnd', 'docVars', 'attachedTemplate', 'mailMerge', 'rsids', 'trackRevisions', 'fldData',
    'customXmlPr', 'smartTagPr', 'ffData', 'tblCaption', 'tblDescription', 'permStart', 'permEnd',
    'attachedSchema', 'smartTagType', 'lvlPicBulletId']);
  const visualRemove = new Set(['drawing', 'pict', 'background', 'numPicBullet']);
  const incompatibleMarkup = new Set(['object', 'altChunk', 'subDoc', 'control', 'contentPart']);

  function sanitizeWord(parts, notices) {
    const hidden = hiddenStyles(parts);
    let hiddenText = false;
    let revisions = false;
    let fields = false;
    let visuals = false;
    for (const [path, document] of parts) {
      if (!editablePart.test(path) && !standardPart.test(path)) continue;
      for (const node of elementList(document)) {
        if (wordExtensionNS.test(node.namespaceURI || '') && /^(?:docId|docVersion)$/i.test(node.localName)) node.remove();
        if (!officeNamespaces.has(node.namespaceURI) || !node.parentNode) continue;
        const name = node.localName;
        if (isWord(node, 'p')) {
          const textNodes = Array.from(node.getElementsByTagNameNS(node.namespaceURI, 't'));
          if (textNodes.map((run) => run.textContent).join('').trimStart().startsWith(guide)) node.remove();
        }
        if (!node.isConnected) continue;
        if (incompatibleMarkup.has(name)) {
          throw new Error('Este Word contiene imágenes, objetos o contenido vinculado que el programa no puede revisar. Retiralo de una copia y volvé a abrirla.');
        }
        if (visualRemove.has(name)) {
          node.remove();
          visuals = true;
        } else if (revisionRemove.has(name)) {
          node.remove();
          revisions = true;
        } else if (name === 'ins' || name === 'moveTo') {
          unwrap(node);
          revisions = true;
        } else if (hiddenRemove.has(name)) {
          node.remove();
        } else if (name === 'hyperlink' || name === 'smartTag' || name === 'customXml') {
          unwrap(node);
        } else if (name === 'sdt') {
          const content = wordChild(node, 'sdtContent');
          if (content) unwrap(node, content);
          else node.remove();
        } else if (name === 'r') {
          const runProps = wordChild(node, 'rPr');
          const paraProps = wordChild(paragraphOf(node), 'pPr');
          const runStyle = wordChild(runProps, 'rStyle');
          const paraStyle = wordChild(paraProps, 'pStyle');
          if (propertiesHidden(runProps) || (runStyle && hidden.has(wordAttr(runStyle, 'val'))) ||
              (paraStyle && hidden.has(wordAttr(paraStyle, 'val')))) {
            hiddenText = true;
            node.remove();
          }
        }
      }
      if (editablePart.test(path)) fields = cleanFields(document) || fields;
    }
    if (hiddenText) notices.add('Se quitó texto con formato oculto.');
    if (revisions) notices.add('Se conservó el texto vigente y se quitó el historial de cambios.');
    if (fields) notices.add('Los campos dinámicos se convirtieron en texto.');
    return visuals;
  }

  const breaksWordText = new Set(['tab', 'ptab', 'br', 'cr', 'sym', 'drawing', 'footnoteReference', 'endnoteReference', 'separator', 'continuationSeparator']);
  const mathNamespaces = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/math', 'http://purl.oclc.org/ooxml/officeDocument/math']);

  function collectBlocks(parts) {
    const blocks = [];
    for (const path of orderedTextPaths(parts)) {
      const document = parts.get(path);
      const ns = document.documentElement.namespaceURI;
      if (!officeNamespaces.has(ns)) throw new Error('El contenido del Word usa una estructura que no se puede editar.');
      for (const para of Array.from(document.getElementsByTagNameNS(ns, 'p'))) {
        let text = '';
        let fragments = [];
        const finish = () => {
          if (text.length) blocks.push({text, fragments, path});
          text = '';
          fragments = [];
        };
        for (const node of elementList(para)) {
          if (paragraphOf(node) !== para) continue;
          if (isWord(node, node.localName) && breaksWordText.has(node.localName)) {
            finish();
          } else if (isWord(node, 't') || (node.localName === 't' && mathNamespaces.has(node.namespaceURI))) {
            const value = node.textContent;
            if (value) {
              fragments.push({node, start: text.length, end: text.length + value.length});
              text += value;
            }
          } else if (isWord(node, 'softHyphen') || isWord(node, 'noBreakHyphen')) {
            fragments.push({node, start: text.length, end: text.length + 1, special: true});
            text += isWord(node, 'softHyphen') ? '\u00ad' : '\u2011';
          }
        }
        finish();
      }
    }
    return blocks;
  }

  function setRunText(node, value) {
    node.textContent = value;
    if (/^\s|\s$/u.test(value)) node.setAttributeNS(xmlNS, 'xml:space', 'preserve');
  }

  function editBlock(block, edits) {
    const {text, fragments} = block;
    let first = fragments.length - 1;
    const reversed = Array.from(validatedEdits(edits, text)).reverse();
    for (const {start, end, value} of reversed) {
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(value)) {
        throw new Error('Una sustitución incluye caracteres que el formato Word no admite.');
      }
      while (first > 0 && (start < fragments[first].start || (start === end && start === fragments[first].start))) first--;
      const matched = fragments[first];
      const anchor = matched.special && start !== end ? textNodeBefore(matched.node) : matched.node;
      if (matched.special && start === end) throw new Error('No se puede insertar texto en esta marca de Word.');
      const from = start - matched.start;
      if (matched.special) {
        setRunText(anchor, value);
        matched.node.remove();
      } else {
        const previous = anchor.textContent;
        const through = Math.min(end, matched.end) - matched.start;
        setRunText(anchor, previous.slice(0, from) + value + previous.slice(through));
      }
      for (let index = first + 1; index < fragments.length && fragments[index].start < end; index++) {
        const next = fragments[index];
        if (next.special) next.node.remove();
        else setRunText(next.node, next.node.textContent.slice(Math.min(end, next.end) - next.start));
      }
    }
  }

  function textNodeBefore(node) {
    const name = node.prefix ? node.prefix + ':t' : 't';
    const text = node.ownerDocument.createElementNS(node.namespaceURI, name);
    node.before(text);
    return text;
  }

  function appendGuide(document, instruction) {
    const root = document.documentElement;
    const body = wordChild(root, 'body');
    const prefix = root.prefix || 'w';
    const ns = root.namespaceURI;
    const add = (parent, name, attrs = {}) => {
      const node = document.createElementNS(ns, prefix + ':' + name);
      for (const [key, value] of Object.entries(attrs)) node.setAttributeNS(ns, prefix + ':' + key, value);
      parent.appendChild(node);
      return node;
    };
    const para = add(body, 'p');
    const props = add(para, 'pPr');
    add(props, 'spacing', {before: '0', after: '0', line: '1', lineRule: 'exact'});
    add(add(props, 'rPr'), 'vanish');
    const run = add(para, 'r');
    add(add(run, 'rPr'), 'vanish');
    setRunText(add(run, 't'), guide + instruction.replace(/[\r\n]+/g, ' '));
    const section = wordChild(body, 'sectPr');
    if (section) section.before(para);
  }

  async function openWord(file) {
    const {extracted, discarded, media, archive, data} = await unpack(file);
    const parts = new Map(Object.entries(extracted).map(([path, bytes]) => [path, parseXml(bytes)]));
    const imageNames = media.size ? orderedImages(parts, media) : [];
    const notices = new Set();
    if (discarded) notices.add('Se quitaron propiedades privadas y comentarios internos, si los había.');
    sanitizePackage(parts, notices);
    if (cleanCustomStyles(parts)) notices.add('Se quitaron los nombres de estilos personalizados y se conservó su formato.');
    const removedVisuals = sanitizeWord(parts, notices);
    if (removedVisuals || media.size) {
      notices.add('Se quitaron las imágenes y formas incrustadas. Pueden contener datos personales y su eliminación puede cambiar el espacio que ocupaban.');
    }
    const body = wordChild(parts.get(mainPart).documentElement, 'body');
    if (!body) throw new Error('Falta el cuerpo del documento de Word.');
    const initial = collectBlocks(parts);
    if (imageNames.length && !initial.some((block) => block.path === mainPart && block.text.trim())) {
      const images = await readImages(data, imageNames, archive);
      const error = new Error('Este Word contiene imágenes sin texto editable en el cuerpo. Puede leerse como imagen para exportar el texto.');
      error.code = 'DOCX_IMAGE_ONLY';
      error.extractImages = () => images;
      throw error;
    }
    return {
      ext: 'docx',
      blocks: initial.map(({text}) => text),
      notices: Array.from(notices),
      async save(edits, {instruction} = {}) {
        const copy = new Map(Array.from(parts, ([name, content]) => [name, content.cloneNode(true)]));
        const blocks = collectBlocks(copy);
        blocks.forEach((block, index) => editBlock(block, edits[index] || []));
        if (instruction) appendGuide(copy.get(mainPart), instruction);
        const serializer = new XMLSerializer();
        const encoded = Object.fromEntries(Array.from(copy, ([path, content]) => [path, utf8.encode(serializer.serializeToString(content))]));
        const zipped = globalThis.fflate.zipSync(encoded, {level: 5, mtime: new Date(2000, 0, 1)});
        return new Blob([zipped], {type: docxMediaType});
      },
    };
  }

  globalThis.DocFormats = {
    extensions,
    async open(file) {
      const ext = file.name.split('.').at(-1)?.toLowerCase();
      if (!extensions.includes(ext)) throw new Error('Elegí un archivo DOCX, TXT o MD.');
      if (file.size > maxFile) throw new Error('El archivo supera el límite de 25 MB.');
      if (ext === 'docx') return openWord(file);
      return openText(new Uint8Array(await file.arrayBuffer()), ext);
    },
  };
})();
