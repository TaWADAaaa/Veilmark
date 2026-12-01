(() => {
  'use strict';

  const extensions = ['rtf', 'xls', 'eml', 'doc', 'ppt'];
  const destinations = new Set(('annotation atnauthor atndate atnicn atnid atnparent atnref atntime atnx ' +
    'background colortbl colorschememapping comment datafield datastore documentvariables filetbl fldinst ' +
    'fonttbl footertext formfield generator htmltag list listoverride listoverridetable listtable latentstyles ' +
    'info nonshppict object objdata operator pict printim private protusertbl revtbl rsidtbl shp shppict stylesheet ' +
    'themedata title userprops xmlnstbl xmlopen xmlclose').split(' '));
  const controlText = new Map(Object.entries({
    par: '\n', line: '\n', tab: '\t', cell: '\t', nestcell: '\t', row: '\n', nestrow: '\n',
    page: '\n\f\n', sect: '\n', emdash: '—', endash: '–', emspace: ' ', enspace: ' ',
    qmspace: ' ', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”'
  }));
  const codePages = new Map([
    [65001, 'utf-8'], [932, 'shift_jis'], [936, 'gbk'], [949, 'euc-kr'], [950, 'big5'],
    [874, 'windows-874'], [10000, 'macintosh']
  ]);
  for (let code = 1250; code <= 1258; code++) codePages.set(code, 'windows-' + code);

  function rawBytes(bytes) {
    const parts = [];
    for (let index = 0; index < bytes.length; index += 8192) {
      parts.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
    }
    return parts.join('');
  }

  function rtfText(bytes, decodedSource) {
    const raw = (decodedSource ?? rawBytes(bytes)).replace(/^\xEF\xBB\xBF/, '').trimStart();
    if (!/^\{\\rtf\d+(?=[\\{}\s])/.test(raw)) throw new Error('El archivo RTF no es válido.');

    const stack = [];
    const output = [];
    const decoders = new Map();
    let pending = [];
    let fallback = 0;
    let cursor = 0;
    let state = {skip: false, hidden: false, deleted: false, uc: 1, code: 'windows-1252', upr: false, recover: false};
    const control = /([a-z]+)(-?\d+)? ?/iy;
    const hex = /[a-f0-9]{2}/iy;
    const visible = () => !state.skip && !state.hidden && !state.deleted;

    function flush() {
      if (!pending.length) return;
      if (!decoders.has(state.code)) decoders.set(state.code, new TextDecoder(state.code));
      output.push(decoders.get(state.code).decode(Uint8Array.from(pending)));
      pending = [];
    }

    function addByte(value) {
      if (fallback) fallback--;
      else if (visible()) pending.push(value);
    }

    function addText(value) {
      flush();
      if (visible()) output.push(value);
    }

    while (cursor < raw.length) {
      const char = raw[cursor++];
      if (char === '{') {
        flush();
        fallback = 0;
        if (stack.length >= 512) throw new Error('El archivo RTF tiene demasiados niveles anidados.');
        stack.push(state);
        state = {...state, upr: false, recover: state.upr && !state.skip, skip: state.skip || state.upr};
      } else if (char === '}') {
        flush();
        fallback = 0;
        if (!stack.length) throw new Error('La estructura del archivo RTF está dañada.');
        state = stack.pop();
        if (!stack.length) break;
      } else if (char === '\\') {
        control.lastIndex = cursor;
        const word = control.exec(raw);
        if (!word) {
          const symbol = raw[cursor++];
          if (symbol === "'") {
            hex.lastIndex = cursor;
            const byte = hex.exec(raw);
            if (!byte) throw new Error('Hay un carácter codificado inválido en el archivo RTF.');
            addByte(parseInt(byte[0], 16));
            cursor = hex.lastIndex;
          } else if (symbol === '\\' || symbol === '{' || symbol === '}') {
            addByte(symbol.charCodeAt(0));
          } else if (fallback) {
            fallback--;
          } else if (symbol === '*') {
            flush();
            state.skip = true;
          } else if (symbol === '~') {
            addText('\u00a0');
          } else if (symbol === '_' || symbol === '-') {
            addText(symbol === '_' ? '\u2011' : '\u00ad');
          }
          continue;
        }

        cursor = control.lastIndex;
        const name = word[1].toLowerCase();
        const number = word[2] === undefined ? undefined : Number(word[2]);
        if (name === 'bin') {
          if (!Number.isSafeInteger(number) || number < 0 || cursor + number > raw.length) {
            throw new Error('Hay datos binarios incompletos en el archivo RTF.');
          }
          cursor += number;
          if (fallback) fallback--;
        } else if (fallback) {
          fallback--;
        } else if (name === 'u' && Number.isSafeInteger(number)) {
          addText(String.fromCharCode(number & 0xffff));
          fallback = state.uc;
        } else if (name === 'uc' && Number.isSafeInteger(number)) {
          state.uc = Math.min(Math.max(number, 0), 32);
        } else if (name === 'ansicpg' && !state.skip) {
          if (!codePages.has(number)) throw new Error('La codificación del RTF no es compatible. Guardalo como DOCX o TXT UTF-8 en tu editor.');
          flush();
          state.code = codePages.get(number);
        } else if (name === 'mac') {
          flush();
          state.code = 'macintosh';
        } else if (name === 'upr') {
          state.upr = true;
        } else if (name === 'ud' && state.recover) {
          state.skip = false;
        } else if (destinations.has(name)) {
          flush();
          state.skip = true;
        } else if (name === 'v' || name === 'deleted' || name === 'plain') {
          flush();
          if (name === 'v' || name === 'plain') state.hidden = name === 'v' && number !== 0;
          if (name === 'deleted') state.deleted = number !== 0;
        } else if (controlText.has(name)) {
          addText(controlText.get(name));
        }
      } else if (char !== '\r' && char !== '\n') {
        const code = char.charCodeAt(0);
        if (decodedSource && code > 0x7f) {
          if (fallback) fallback--;
          else addText(char);
        } else {
          addByte(code);
        }
      }
    }

    if (stack.length || raw.slice(cursor).trim()) throw new Error('La estructura del archivo RTF está dañada.');
    return output.join('').replace(/[ \t]+\n/g, '\n').trim();
  }

  function workbookText(bytes) {
    const cfb = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((value, index) => bytes[index] === value);
    const rawBiff = bytes[0] === 9 && [0, 2, 4, 8].includes(bytes[1]);
    if (!cfb && !rawBiff) throw new Error('El archivo no tiene el formato de una planilla XLS.');

    let workbook;
    try {
      workbook = XLSX.read(bytes, {type: 'array', dense: true, cellText: true, cellHTML: false, cellStyles: true, cellFormula: false});
    } catch {
      throw new Error('La planilla XLS no se pudo leer. Si tiene contraseña, exportala a XLSX o CSV en tu editor.');
    }
    const sections = [];
    for (const [index, name] of workbook.SheetNames.entries()) {
      if (workbook.Workbook?.Sheets?.[index]?.Hidden) continue;
      const sheet = workbook.Sheets[name];
      const data = sheet?.['!data'] || [];
      const lines = [];
      for (const rowIndex of Object.keys(data)) {
        if (sheet['!rows']?.[rowIndex]?.hidden) continue;
        const row = data[rowIndex];
        const values = [];
        for (const columnIndex of Object.keys(row)) {
          if (sheet['!cols']?.[columnIndex]?.hidden) continue;
          const cell = row[columnIndex];
          if (!cell || cell.v == null) continue;
          values[Number(columnIndex)] = XLSX.utils.format_cell(cell).replace(/\r?\n/g, ' ');
        }
        if (values.length) lines.push(values.join('\t'));
      }
      if (lines.length) sections.push([name, ...lines].join('\n'));
    }
    return sections.join('\n\n');
  }

  function passiveHtml(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    template.content.querySelectorAll('head,script,style,noscript,iframe,object,template,svg,[hidden],[aria-hidden="true"]').forEach(node => node.remove());
    template.content.querySelectorAll('[style]').forEach(node => {
      if (/display\s*:\s*none\b|visibility\s*:\s*hidden\b/i.test(node.getAttribute('style'))) node.remove();
    });
    if (globalThis.extractVisibleHtml) return globalThis.extractVisibleHtml(template.innerHTML);
    template.content.querySelectorAll('br,p,div,blockquote,tr,li').forEach(node => node.append('\n'));
    return template.content.textContent.split('\n').map(line => line.replace(/[ \t]+/g, ' ').trim()).join('\n').trim();
  }

  function addresses(value) {
    return (Array.isArray(value) ? value : [value]).filter(Boolean).flatMap(person => {
      if (person.group) return addresses(person.group);
      if (person.name && person.address) return [person.name + ' <' + person.address + '>'];
      return person.name || person.address ? [person.name || person.address] : [];
    });
  }

  async function mailText(bytes) {
    let mail;
    try {
      mail = await LegacyPostal.default.parse(bytes, {maxNestingDepth: 24, maxHeadersSize: 256 * 1024});
    } catch {
      throw new Error('No se pudo leer la estructura del mensaje EML.');
    }
    const headers = [
      ['De', addresses(mail.from)],
      ['Para', addresses(mail.to)],
      ['CC', addresses(mail.cc)],
      ['CCO', addresses(mail.bcc)],
      ['Responder a', addresses(mail.replyTo)],
      ['Asunto', [mail.subject].filter(Boolean)]
    ];
    const headerText = headers.filter(([, values]) => values.length).map(([label, values]) => label + ': ' + values.join(', ')).join('\n');
    const body = mail.html ? passiveHtml(mail.html) : (mail.text || '').trim();
    return [headerText, body].filter(Boolean).join('\n\n');
  }

  function legacyOfficeText(bytes, ext) {
    const isUtf16 = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    let decoder = new TextDecoder(isUtf16 && bytes[0] === 0xff ? 'utf-16le' : isUtf16 ? 'utf-16be' : 'utf-8');
    let head = decoder.decode(bytes.subarray(0, 1024)).trimStart();
    const label = ext.toUpperCase() + ' → TXT. Se exporta el texto. Las imágenes y los objetos incrustados se omiten.';
    if (/^\{\\rtf\d+(?=[\\{}\s])/.test(head)) {
      return VisualFormats.extracted(rtfText(bytes, isUtf16 ? decoder.decode(bytes) : undefined), label);
    }
    head = head.replace(/^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/i, '');
    if (/^<!doctype\s+html[\s>]|^<html[\s>]/i.test(head)) {
      const encoding = /<meta\s+[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
      if (!isUtf16 && encoding) {
        try { decoder = new TextDecoder(encoding); } catch { /* The UTF-8 default is safe here. */ }
      }
      return VisualFormats.extracted(passiveHtml(decoder.decode(bytes)), label);
    }
    throw new Error(ext === 'doc'
      ? 'Este archivo DOC usa el formato binario antiguo. Abrilo en tu editor y guardalo como DOCX para cargarlo.'
      : 'Este archivo PPT usa el formato binario antiguo. Abrilo en tu editor y guardalo como PPTX para cargarlo.');
  }

  async function open(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!extensions.includes(ext)) throw new Error('Elegí un archivo RTF, XLS, EML, DOC o PPT.');
    if (file.size > 16 * 1024 * 1024) throw new Error('El archivo ' + ext.toUpperCase() + ' supera los 16 MB.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (ext === 'rtf') {
      return VisualFormats.extracted(rtfText(bytes), 'RTF → TXT. Se exporta el texto. Las imágenes y los objetos incrustados se omiten.');
    }
    if (ext === 'xls') {
      return VisualFormats.extracted(workbookText(bytes), 'XLS → TXT. Se exportan los valores guardados de las hojas visibles. Las imágenes y las macros se omiten.');
    }
    if (ext === 'doc' || ext === 'ppt') return legacyOfficeText(bytes, ext);
    return VisualFormats.extracted(await mailText(bytes), 'EML → TXT. Se exportan los encabezados de envío y el cuerpo. Los adjuntos se omiten.');
  }

  globalThis.LegacyFormats = {extensions, open};
})();
