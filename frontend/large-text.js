(() => {
  'use strict';
  const limit = 10_000_000_000;
  const target = 1_048_576;
  const maxLine = 4_194_304;
  const fingerprintBlock = 4_194_304;
  const fingerprintVersion = 1;
  const fingerprintPercent = 10;
  const lookahead = 8_192;
  const blobFallbackLimit = 64_000_000;
  const restoreCharBudget = 8_388_608;
  const mime = 'text/plain;charset=utf-8';
  const utf8 = new TextEncoder();
  const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
  const tabular = new Set(['csv', 'tsv']);
  const markdownFormats = new Set(['md','markdown']);
  const supported = new Set(['txt', 'md', 'markdown', 'log', ...tabular]);
  const outputMime = ext => ext === 'csv' ? 'text/csv;charset=utf-8' : ext === 'tsv' ? 'text/tab-separated-values;charset=utf-8' : mime;
  const local = new Set();
  const blank = () => {};
  const pieceId = (job, kind, index) => job.id + '/' + kind + '/' + index;
  const mapPieceId = (job,index) => pieceId(job,job.largeMapScope || 'map',index);
  const toHex = bytes => Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
  const seenScope = (signature, receipt) => 'seen-' + signature + (receipt ? '-' + receipt : '');
  const safeId = id => typeof id === 'string' && /^[A-F0-9]{16}$/.test(id);
  const validCount = count => Number.isSafeInteger(count) && count >= 0 && count <= limit;
  const labels = 'DATO(?: PERSONAL)?|PERSONA|NOMBRE(?: COMPLETO)?|DIRECCI[ÓO]N|DOMICILIO|TEL[ÉE]FONO|CORREO(?: ELECTR[ÓO]NICO)?|EMAIL|DNI|CUIT|CUIL|PASAPORTE|DOCUMENTO|IDENTIFICACI[ÓO]N|EXPEDIENTE|FECHA(?: DE NACIMIENTO)?|NACIMIENTO|BANCO|BANCO(?: BANCARIO)?|DATO BANCARIO|CUENTA|CREDENCIAL|PERSON|NAME|ADDRESS|PHONE|BIRTH|BIRTH DATE|PASSPORT|BANK|CASE|ID|DATA';
  const standaloneReference = () => new RegExp('\\[(?:' + labels + ')[ \\t]+([A-Z]{2})([0-9]+)\\]|~([A-Z]{2})([0-9]+)~', 'giu');
  const referenceOpening = /[\[［【〔⟦〖⦗〚~～∼˜〜]/u;
  const placeholder = (tag,index,style) => style === 'tilde' ? '~' + tag + (index+1) + '~' : '[DATO ' + tag + (index+1) + ']';

  function* references(text) {
    if (typeof globalThis.JobEngine?.references === 'function') {
      yield* JobEngine.references(text);
      return;
    }
    for (const match of text.matchAll(standaloneReference())) {
      const raw = match[2] || match[4];
      yield {tag:(match[1] || match[3]).toUpperCase(), index:/^[1-9]\d*$/u.test(raw) ? Number(raw)-1 : -1,
        start:match.index,end:match.index+match[0].length};
    }
  }

  function abort(signal) {
    if (signal?.aborted) throw new DOMException('Proceso pausado. Podés continuar seleccionando el mismo archivo.', 'AbortError');
  }

  function checkpointError() {
    return new Error('El trabajo guardado está incompleto o dañado. Elegí un respaldo privado válido.');
  }

  function getCheckpoint(job, mode, signature, readerPolicy) {
    const existing = job.largeCheckpoint?.[mode];
    const current = existing?.fingerprintVersion === fingerprintVersion && (existing.readerPolicy || '') === readerPolicy;
    if (current && existing.signature === signature) return existing;
    if (mode === 'anonymize') {
      if (current) throw new Error('Elegí el mismo archivo original para continuar el trabajo.');
      if (job.largeResult?.anonymize || job.largeMaps) {
        throw new Error('El trabajo original ya está guardado. Abrilo desde el historial o creá un trabajo nuevo para analizar este archivo.');
      }
    }
    return {signature,fingerprintVersion,readerPolicy,offset:0,part:0,count:0,maps:[],outputSize:0,ready:false,markerStyle:'brackets',
      receipt:mode === 'restore' ? toHex(crypto.getRandomValues(new Uint8Array(8))) : null};
  }

  async function contentFingerprint(file, mode, extension, readerPolicy, onProgress, signal) {
    const metadata = utf8.encode('veilmark/stream/' + fingerprintVersion + '\0' + mode + '\0' + extension +
      '\0' + file.size + '\0' + fingerprintBlock + '\0' + readerPolicy);
    // The root binds both file size and the ordered SHA-256 hashes of all fixed-size blocks.
    const hashes = new Uint8Array(metadata.length + 32 * Math.ceil(file.size / fingerprintBlock));
    hashes.set(metadata);
    onProgress(0,'Verificando el contenido del archivo…');
    let cursor = metadata.length;
    for (let start = 0; start < file.size; start += fingerprintBlock) {
      abort(signal);
      const end = Math.min(file.size,start+fingerprintBlock);
      const block = await file.slice(start,end).arrayBuffer();
      abort(signal);
      hashes.set(new Uint8Array(await crypto.subtle.digest('SHA-256',block)),cursor);
      cursor += 32;
      onProgress(Math.floor(fingerprintPercent * end / file.size),'Verificando el contenido del archivo…');
    }
    abort(signal);
    const fingerprint = await crypto.subtle.digest('SHA-256',hashes);
    abort(signal);
    return toHex(new Uint8Array(fingerprint));
  }

  async function getTextChunk(file, offset, withContext) {
    let data = new Uint8Array(await file.slice(offset, offset + target + lookahead).arrayBuffer());
    let cut = data.length;
    if (offset + data.length < file.size) {
      cut = data.lastIndexOf(10, target - 1) + 1;
      if (!cut) {
        cut = data.indexOf(10, target) + 1;
        if (!cut) {
          data = new Uint8Array(await file.slice(offset, offset + maxLine + lookahead).arrayBuffer());
          cut = data.indexOf(10, target) + 1;
          if (!cut && offset + data.length === file.size) cut = data.length;
          if (!cut || cut > maxLine) throw new Error('Una línea supera los 4 MiB. Dividí esa línea para continuar con el archivo.');
        }
      }
    } else if (data.length > target) {
      cut = data.lastIndexOf(10, target - 1) + 1 || data.length;
    }
    const contextEnd = withContext === 'restore' ? Math.min(data.length,cut+lookahead) :
      withContext ? data.lastIndexOf(10,Math.min(data.length-1,cut+lookahead-1))+1 : cut;
    const end = Math.max(cut, contextEnd);
    try {
      const slice = withContext === 'restore' && end > cut && offset + end < file.size ?
        new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,end),{stream:true}) :
        decoder.decode(data.subarray(0,end));
      if (/\u0000/u.test(slice)) throw new Error();
      const primary = end === cut ? slice.length : decoder.decode(data.subarray(0, cut)).length;
      return {text: slice, primary, cut};
    } catch {
      throw new Error('El archivo grande debe ser texto UTF-8 válido. Guardá una copia UTF-8 y volvé a probar.');
    }
  }

  function visibleMarkdown(text, initialComment) {
    const parts = [];
    let inside = initialComment, start = 0;
    while (start < text.length) {
      if (inside) {
        const close = text.indexOf('-->',start);
        if (close < 0) break;
        start = close + 3;
        inside = false;
      } else {
        const open = text.indexOf('<!--',start);
        if (open < 0) {
          parts.push(text.slice(start));
          break;
        }
        parts.push(text.slice(start,open));
        start = open + 4;
        inside = true;
      }
    }
    return {visible:parts.join(''),inside};
  }

  async function markdownChunk(file, state, carry) {
    const raw = state.offset < file.size ? await getTextChunk(file,state.offset,false) : {text:'',cut:0};
    const {visible,inside} = visibleMarkdown(raw.text,state.markdownComment === true);
    const text = carry + visible;
    const atEnd = state.offset + raw.cut === file.size;
    const available = atEnd ? text.length : text.lastIndexOf('\n') + 1;
    let primary = atEnd ? available : available > lookahead ? text.lastIndexOf('\n',available-lookahead-1)+1 : 0;
    if (!primary && text.length > maxLine) {
      const line = text.indexOf('\n');
      if (line < 0 || utf8.encode(text.slice(0,line+1)).length > maxLine) {
        throw new Error('Una línea visible de Markdown supera los 4 MiB. Dividí esa línea para continuar.');
      }
      primary = line + 1;
    }
    return {chunk:{text:text.slice(0,available),primary,cut:utf8.encode(text.slice(0,primary)).length},text,rawCut:raw.cut,inside};
  }

  async function readMarkdownCarry(job,signature,state) {
    if (!state.markdownCarry) return '';
    const saved = await Vault.unseal(job,state.markdownCarry);
    if (saved?.signature!==signature || saved.offset!==state.offset || typeof saved.text!=='string' ||
        saved.text.length>maxLine+lookahead) throw checkpointError();
    return saved.text;
  }

  async function sealMarkdownCarry(job,signature,offset,text) {
    if (text.length>maxLine+lookahead) throw new Error('Una línea visible de Markdown supera los 4 MiB. Dividí esa línea para continuar.');
    return text ? Vault.seal(job,{signature,offset,text}) : undefined;
  }

  function splitAt(text, primary, ranges) {
    let end = primary;
    for (const range of ranges) {
      if (range.start >= end) break;
      if (range.end <= end) continue;
      const lineEnd = text.indexOf('\n', range.end);
      end = lineEnd < 0 ? text.length : lineEnd + 1;
    }
    return end;
  }

  function validRanges(matches, text) {
    if (!Array.isArray(matches)) throw new Error('La detección no devolvió posiciones válidas.');
    let last = 0;
    return [...matches].sort((a,b)=>a.start-b.start || b.end-a.end).filter(({start,end}) => {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < last || end <= start || end > text.length) return false;
      last = end;
      return true;
    });
  }

  const columnCues = new Map(Object.entries({
    nombre:'Nombre', nombres:'Nombres', apellido:'Apellido', apellidos:'Apellidos', 'nombre y apellido':'Nombre completo',
    'nombre completo':'Nombre completo', 'first name':'First name', 'last name':'Last name', 'full name':'Full name',
    dni:'DNI', 'numero de documento':'DNI', 'documento de identidad':'DNI', 'national id':'DNI',
    cuit:'CUIT', cuil:'CUIL', 'tax id':'CUIT', telefono:'Teléfono', celular:'Celular', phone:'Phone',
    'telefono personal':'Teléfono', 'phone number':'Phone', whatsapp:'WhatsApp',
    direccion:'Dirección', domicilio:'Domicilio', address:'Address', 'street address':'Address',
    pasaporte:'Pasaporte', passport:'Passport', 'passport number':'Passport',
    'fecha de nacimiento':'Fecha de nacimiento', 'birth date':'Birth date', 'date of birth':'Birth date', dob:'DOB',
    expediente:'Expediente', 'case id':'Case ID', legajo:'Legajo', 'employee id':'Employee ID',
    cbu:'CBU', cvu:'CVU', 'alias bancario':'Alias bancario', ssn:'SSN',
    contrasena:'Password', password:'Password', passwd:'Password', pwd:'Password', 'db password':'Password',
    'clave de acceso':'Password', 'api key':'API Key', 'x api key':'API Key', 'secret key':'Secret Key',
    'access token':'Access Token', 'auth token':'Auth Token', 'bearer token':'Bearer Token', 'refresh token':'Refresh Token',
    'client secret':'Client Secret', authorization:'Authorization', autorizacion:'Authorization',
    'private key':'Private Key', 'clave privada':'Private Key', 'connection string':'Connection String',
    'cadena de conexion':'Connection String', 'database url':'Database URL', pin:'PIN', cvv:'CVV', cvc:'CVC'
  }));
  const headerKey = value => value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim().replace(/[.:]/g,'').replace(/[_\s-]+/g,' ');
  const credentialCues = new Set(['Password','API Key','Secret Key','Access Token','Auth Token','Bearer Token','Refresh Token',
    'Client Secret','Authorization','Private Key','Connection String','Database URL','PIN','CVV','CVC']);
  const nullField = /^(?:n\/a|s\/d|sin datos?|no aplica|desconocid[oa]|unknown|none|null|-+)$/iu;
  const excelSeparator = /^\uFEFF?sep=([,;\t])(?:\r\n|\r|\n|$)/iu;

  function readDelimited(text, delimiter, {eof = false, first = false, sample = false} = {}) {
    const prefix = first ? excelSeparator.exec(text) : null;
    const separators = new RegExp(delimiter === '\t' ? '[\\t\\r\\n]' : '[' + delimiter + '\\r\\n]', 'g');
    const rows = [];
    let cursor = prefix?.[0].length || (first && text.startsWith('\ufeff') ? 1 : 0);
    let boundary = prefix ? cursor : eof && cursor === text.length ? cursor : 0, foundFields = 0;
    recordLoop: while (cursor < text.length) {
      const start = cursor, fields = [];
      let column = 0;
      while (true) {
        if (column >= 65536) throw new Error('Un registro tiene más de 65.536 campos.');
        const from = cursor;
        let contentStart = cursor, contentEnd, end, quoted = false;
        if (text[cursor] === '"') {
          quoted = true;
          contentStart++;
          contentEnd = text.indexOf('"', contentStart);
          while (contentEnd >= 0 && text[contentEnd + 1] === '"') contentEnd = text.indexOf('"', contentEnd + 2);
          if (contentEnd < 0 || (!eof && contentEnd + 1 >= text.length)) {
            if (eof) throw new Error('El archivo tiene una celda entre comillas sin cerrar.');
            break recordLoop;
          }
          end = contentEnd + 1;
          while (text[end] && text[end] !== delimiter && (text[end] === ' ' || text[end] === '\t')) end++;
          if (text[end] && text[end] !== delimiter && text[end] !== '\r' && text[end] !== '\n') {
            throw new Error('Hay caracteres después del cierre de una celda entre comillas.');
          }
        } else {
          separators.lastIndex = cursor;
          end = separators.exec(text)?.index ?? text.length;
          contentEnd = end;
        }
        if (!eof && (end === text.length || (text[end] === '\r' && end + 1 >= text.length))) break recordLoop;
        if (contentEnd > contentStart && !sample) fields.push({from, end, contentStart, contentEnd, column, quoted});
        column++;
        if (text[end] === delimiter) { cursor = end + 1; continue; }
        cursor = end;
        if (text[cursor] === '\r') cursor++;
        if (text[cursor] === '\n') cursor++;
        boundary = cursor;
        if (sample || fields.length) rows.push({start, end:cursor, fields, width:column});
        foundFields += fields.length;
        if (rows.length >= (sample ? 36 : 16384) || foundFields > 32768) break recordLoop;
        break;
      }
    }
    return {boundary,rows};
  }

  async function readWindow(file, offset, length) {
    const bytes = await file.slice(offset, offset + length).arrayBuffer();
    const eof = offset + bytes.byteLength === file.size;
    try {
      const windowDecoder = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
      const text = windowDecoder.decode(bytes, {stream:!eof});
      if (text.includes('\0')) throw new Error();
      return {text,eof};
    } catch { throw new Error('El archivo grande debe ser texto UTF-8 válido. Guardá una copia UTF-8 y volvé a probar.'); }
  }

  async function delimiterFor(file, ext) {
    if (ext === 'tsv') return '\t';
    const {text,eof} = await readWindow(file,0,262144);
    const declared = excelSeparator.exec(text);
    if (declared) return declared[1];
    let selected = ',', best = 0;
    for (const delimiter of [',',';']) {
      try {
        const {rows} = readDelimited(text,delimiter,{eof,first:true,sample:true});
        const widths = new Map();
        for (const row of rows) if (row.width > 1) widths.set(row.width,(widths.get(row.width)||0) + 1);
        const score = Math.max(0,...[...widths].map(([width,count])=>count / Math.max(rows.length,1) * 100 + Math.min(width,40) +
          (count>1 ? 20 : 0)));
        if (score > best) { best=score; selected=delimiter; }
      } catch {}
    }
    return selected;
  }

  async function getDelimitedChunk(file, offset, delimiter) {
    async function read(length) {
      const {text,eof} = await readWindow(file,offset,length);
      const {boundary,rows} = readDelimited(text,delimiter,{eof,first:offset===0});
      const selected = text.slice(0,boundary);
      return {text:selected,rows,cut:utf8.encode(selected).length,delimiter};
    }
    let result = await read(target + lookahead);
    if (!result.cut) result = await read(maxLine);
    if (!result.cut) throw new Error('Un registro CSV/TSV supera los 4 MiB sin terminar. Dividí ese registro para continuar.');
    return result;
  }

  function fieldValue(text, field) {
    const raw = text.slice(field.contentStart,field.contentEnd);
    return field.quoted ? raw.replace(/""/g,'"') : raw;
  }

  function encodedField(text, field, value, delimiter, preserveQuote = false) {
    if (!field.quoted && (preserveQuote || (!value.includes(delimiter) && !/["\r\n]/u.test(value)))) return value;
    const suffix = field.quoted ? text.slice(field.contentEnd + 1,field.end) : '';
    return '"' + value.replace(/"/g,'""') + '"' + suffix;
  }

  async function anonymizeDelimited(chunk, job, state, detect) {
    const {text,rows,delimiter} = chunk;
    const parts = [], fields = [], hints = [];
    const fence = '\n\f\n';
    let headings = state.headings;
    let lookup = new Map(headings);
    let length = 0;
    for (const row of rows) {
      let isHeader = false;
      if (!headings && row.fields.some(field => fieldValue(text,field).trim())) {
        headings = [];
        for (const field of row.fields) {
          const cue = columnCues.get(headerKey(fieldValue(text,field)));
          if (cue) headings.push([field.column,cue]);
        }
        isHeader = headings.length > 0;
        lookup = new Map(headings);
      }
      for (const field of row.fields) {
        const value = fieldValue(text,field);
        if (!value.trim()) continue;
        const cue = !isHeader && !nullField.test(value.trim()) ? lookup.get(field.column) : '';
        const credential = credentialCues.has(cue);
        const prefix = cue && !credential && !/^\s*=/u.test(value) ? cue+': ' : '';
        parts.push(prefix,value,fence);
        length += prefix.length;
        fields.push({...field,value,start:length,stop:length + value.length});
        if (credential && PiiDetection.credentialField(value,cue)) {
          const literal=value.trim(), from=length+value.indexOf(literal);
          hints.push({start:from,end:from+literal.length,type:'credential'});
        }
        length += value.length + fence.length;
      }
    }
    const joined = parts.join('');
    const detected = joined ? await detectWithReferences(joined,detect) : [];
    let hintIndex=0;
    const matches = validRanges([...hints,...detected.filter(match=>{
      while(hints[hintIndex]?.end<=match.start)hintIndex++;
      return !hints[hintIndex] || hints[hintIndex].start>=match.end;
    })],joined);
    const output = [], values = [];
    let cursor = 0, matchIndex = 0;
    for (const field of fields) {
      while (matches[matchIndex] && matches[matchIndex].start < field.start) matchIndex++;
      if (!matches[matchIndex] || matches[matchIndex].start >= field.stop) continue;
      const replacements = [];
      let consumed = 0;
      while (matches[matchIndex] && matches[matchIndex].start < field.stop) {
        const match = matches[matchIndex++];
        if (match.end > field.stop) continue;
        const start = match.start - field.start, end = match.end - field.start;
        values.push(field.value.slice(start,end));
        replacements.push(field.value.slice(consumed,start),placeholder(job.tag,state.count+values.length-1,state.markerStyle));
        consumed = end;
      }
      if (!replacements.length) continue;
      replacements.push(field.value.slice(consumed));
      output.push(text.slice(cursor,field.from),encodedField(text,field,replacements.join(''),delimiter,true));
      cursor = field.end;
    }
    output.push(text.slice(cursor));
    return {used:chunk.cut,output:output.join(''),values,headings};
  }

  async function detectWithReferences(text, detect) {
    const matches = await detect(text);
    if (!Array.isArray(matches)) throw new Error('La detección no devolvió posiciones válidas.');
    return validRanges([...matches,...references(text)],text);
  }

  function markerIndex(reference, job) {
    if (reference.tag !== job.tag || !Number.isSafeInteger(reference.index) || reference.index < 0 || reference.index >= job.count) {
      return -1;
    }
    return reference.index;
  }

  async function restoreDelimited(chunk, job, state, resolver, signal) {
    const {text,rows,delimiter} = chunk;
    const output = [];
    let cursor = 0, chars = 0, limit = text.length, count = 0;
    for (const row of rows) {
      abort(signal);
      let rowExpansion = 0;
      for (const field of row.fields) {
        const value = fieldValue(text,field);
        if (!referenceOpening.test(value)) continue;
        const replacements = [];
        let consumed = 0;
        for (const reference of references(value)) {
          const original = await resolver.get(markerIndex(reference,job));
          abort(signal);
          if (original === undefined) continue;
          rowExpansion += original.length;
          if (rowExpansion > restoreCharBudget) throw new Error('Un registro CSV/TSV contiene demasiado texto restaurado. Repartí sus campos en registros separados.');
          replacements.push(value.slice(consumed,reference.start),original);
          consumed = reference.end;
          count++;
        }
        if (!replacements.length) continue;
        replacements.push(value.slice(consumed));
        const restored = encodedField(text,field,replacements.join(''),delimiter);
        chars += (field.from - cursor) + restored.length;
        output.push(text.slice(cursor,field.from),restored);
        cursor = field.end;
      }
      if (chars + row.end - cursor >= restoreCharBudget && row.end < text.length) {
        limit = row.end;
        break;
      }
    }
    output.push(text.slice(cursor,limit));
    return {used:limit === text.length ? chunk.cut : utf8.encode(text.slice(0,limit)).length,output:output.join(''),count};
  }

  async function makeAnonymized(chunk, job, state, detect) {
    const ranges = await detectWithReferences(chunk.text,detect);
    const end = splitAt(chunk.text, chunk.primary, ranges);
    const text = chunk.text.slice(0, end);
    let position = 0;
    const values = [], output = [];
    for (const range of ranges) {
      if (range.start >= end) break;
      values.push(text.slice(range.start, range.end));
      output.push(text.slice(position,range.start),placeholder(job.tag,state.count+values.length-1,state.markerStyle));
      position = range.end;
    }
    output.push(text.slice(position));
    const used = end === chunk.primary ? chunk.cut : utf8.encode(text).length;
    return {used,consumed:end,output:output.join(''),values};
  }

  function isBitSet(bytes, index) { return Boolean(bytes[index >>> 3] & (1 << (index & 7))); }
  function setBit(bytes, index) { bytes[index >>> 3] |= 1 << (index & 7); }

  function pageIndex(maps, id) {
    let left = 0, right = maps.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (maps[middle].start <= id) left = middle + 1;
      else right = middle;
    }
    const index = left - 1;
    if (index < 0 || id >= maps[index].start + maps[index].count) throw checkpointError();
    return index;
  }

  function validatePage(payload, info, expectedTag) {
    if (payload?.start !== info.start || payload.tag !== expectedTag || !Array.isArray(payload.values) ||
        payload.values.length !== info.count || !payload.values.every(value => typeof value === 'string' && value.length > 0)) {
      throw checkpointError();
    }
    return payload.values;
  }

  function recoveryMaps(job) {
    if (!validCount(job.count)) throw checkpointError();
    const maps = job.large ? job.largeMaps : [{start: 0, count: job.count}];
    if (!Array.isArray(maps) || (job.count && maps.length < 1)) throw checkpointError();
    let ending = 0;
    for (const map of maps) {
      if (!map || map.start !== ending || !validCount(map.count)) throw checkpointError();
      ending += map.count;
    }
    if (ending !== job.count) throw checkpointError();
    return maps;
  }

  async function recoveryValues(job, maps, index) {
    if (job.large) {
      const record = await Vault.get('pieces',mapPieceId(job,index));
      if (!record?.envelope) throw checkpointError();
      return validatePage(await Vault.unseal(job,record.envelope),maps[index],job.tag);
    }
    const payload = await Vault.unseal(job,job.envelope);
    if (!Array.isArray(payload.values) || payload.values.length !== job.count) throw checkpointError();
    return payload.values;
  }

  async function nativeMap(job) {
    const maxValues = 250_000, maxCharacters = 16_000_000;
    const error = () => new Error('El mapa original es demasiado grande para reconstruirlo junto con este formato. Devolvé la traducción como TXT, Markdown, LOG, CSV o TSV para restaurarla por bloques.');
    if (job.count > maxValues) throw error();
    const maps = recoveryMaps(job);
    const values = [];
    let characters = 0;
    for (const [index,map] of maps.entries()) {
      if (map.bytes > maxCharacters*4) throw error();
      for (const value of await recoveryValues(job,maps,index)) {
        characters += value.length;
        if (characters > maxCharacters) throw error();
        values.push(value);
      }
    }
    return job.largeMarkerStyle === 'brackets' ? {values,markerLabels:Array(values.length).fill('DATO')} : {values};
  }

  function restoreSource(job, state) {
    const maps = recoveryMaps(job);
    const cached = new Map(), decisions = new Map();
    const scope = seenScope(state.signature,state.receipt);
    return {
      async get(id) {
        if (id<0) return undefined;
        const index = pageIndex(maps, id);
        const width = Math.ceil(maps[index].count/8);
        if (!decisions.has(index)) {
          const page = await Vault.get('pieces',pieceId(job,scope,index));
          if (!(page?.after instanceof Uint8Array) || page.after.length!==width*2 || page.version>=state.plan.part) throw checkpointError();
          decisions.set(index,page.after);
          if (decisions.size>8) decisions.delete(decisions.keys().next().value);
        }
        const within=id-maps[index].start, bits=decisions.get(index);
        if (!isBitSet(bits,within)) throw checkpointError();
        if (isBitSet(bits.subarray(width),within)) return undefined;
        if (!cached.has(index)) {
          cached.set(index, await recoveryValues(job,maps,index));
          if (cached.size > 5) cached.delete(cached.keys().next().value);
        }
        return cached.get(index)[within];
      }
    };
  }

  async function makeRestored(chunk, job, state, resolver, signal) {
    let cursor = 0, count = 0, restoredChars = 0, done = true;
    let end = chunk.primary;
    const output = [];
    for (const reference of references(chunk.text)) {
      if (reference.start >= end) break;
      end = Math.max(end,reference.end);
      const value = await resolver.get(markerIndex(reference,job));
      abort(signal);
      if (value === undefined) continue;
      output.push(chunk.text.slice(cursor,reference.start),value);
      restoredChars += (reference.start-cursor)+value.length;
      cursor = reference.end;
      count++;
      if (restoredChars >= restoreCharBudget && cursor < end) {
        done = false;
        break;
      }
    }
    if (done) output.push(chunk.text.slice(cursor,end));
    const consumed = done ? end : cursor;
    return {used:consumed===chunk.primary ? chunk.cut : utf8.encode(chunk.text.slice(0,consumed)).length,
      consumed,output:output.join(''),count};
  }

  async function scanRestorePlan(file,job,state,{table,markdown,onProgress,signal,save}) {
    const maps = recoveryMaps(job), scope = seenScope(state.signature,state.receipt);
    const plan = state.plan || {offset:0,part:0,unknown:0,duplicates:0,issues:[]};
    let carry = await readMarkdownCarry(job,state.signature,plan);
    if (plan.offset) onProgress(10+Math.floor(35*plan.offset/file.size),'Continuando la revisión de referencias…');
    for (;plan.offset<file.size || carry;) {
      abort(signal);
      const frame = markdown ? await markdownChunk(file,plan,carry) : null;
      const chunk = frame ? frame.chunk : table ? await getDelimitedChunk(file,plan.offset,state.delimiter) :
        await getTextChunk(file,plan.offset,'restore');
      const touched = new Map();
      const report = (type,reference,source) => {
        plan[type]++;
        if (plan.issues.length<80) plan.issues.push((type==='unknown'?'Desconocida ':'Repetida ')+source.slice(reference.start,reference.end));
      };
      async function inspect(reference,source) {
        const id = markerIndex(reference,job);
        if (id<0) {report('unknown',reference,source);return;}
        const index = pageIndex(maps,id), page = maps[index], width = Math.ceil(page.count/8);
        if (!touched.has(index)) {
          const saved=await Vault.get('pieces',pieceId(job,scope,index));
          const previous=saved && (saved.version>=plan.part?saved.before:saved.after);
          if (previous && (!(previous instanceof Uint8Array)||previous.length!==width*2)) throw checkpointError();
          const before=previous || new Uint8Array(width*2);
          touched.set(index,{before,after:before.slice()});
        }
        const bits=touched.get(index).after, within=id-page.start;
        if (isBitSet(bits,within)) {
          const conflicts=bits.subarray(width);
          if (!isBitSet(conflicts,within)) {setBit(conflicts,within);report('duplicates',reference,source);}
        } else setBit(bits,within);
      }
      let consumed=chunk.primary;
      if (table) {
        for (const row of chunk.rows) {
          abort(signal);
          for (const field of row.fields) {
            const text=fieldValue(chunk.text,field);
            if (!referenceOpening.test(text)) continue;
            for (const reference of references(text)){abort(signal);await inspect(reference,text);}
          }
        }
      } else if (consumed) {
        for (const reference of references(chunk.text)) {
          if(reference.start>=consumed)break;
          abort(signal);
          consumed=Math.max(consumed,reference.end);
          await inspect(reference,chunk.text);
        }
      }
      for (const [index,bits] of touched) {
        abort(signal);
        await Vault.put('pieces',{id:pieceId(job,scope,index),version:plan.part,...bits});
      }
      plan.offset+=frame?frame.rawCut:table||consumed===chunk.primary?chunk.cut:utf8.encode(chunk.text.slice(0,consumed)).length;
      plan.part++;
      if (frame) {
        if(!frame.rawCut&&!consumed)throw checkpointError();
        carry=frame.text.slice(consumed);
        plan.markdownComment=frame.inside;
        plan.markdownCarry=await sealMarkdownCarry(job,state.signature,plan.offset,carry);
      }
      abort(signal);
      const progress=10+Math.floor(35*plan.offset/file.size);
      await save({...plan},progress);
      onProgress(progress,'Revisando referencias antes de restituir datos…');
    }
    await save({...plan,done:true},45);
  }

  async function jobDirectory(id) {
    if (!safeId(id) || !navigator.storage?.getDirectory) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const parent = await root.getDirectoryHandle('anonymizer-stream');
      return await parent.getDirectoryHandle(id);
    } catch { return null; }
  }

  async function cleanupLegacyCaches(id) {
    const directory = await jobDirectory(id);
    if (!directory) return 0;
    const generated = /^(?:anonymize|restore)-[a-f0-9]{64}\.(?:txt|md|markdown|log|csv|tsv)$/u;
    let removed = 0;
    for await (const [name,entry] of directory.entries()) {
      if (entry.kind !== 'file' || (!generated.test(name) && name !== 'respaldo.zip')) continue;
      try { await directory.removeEntry(name); removed++; }
      catch (error) { if (error.name !== 'NotFoundError') throw error; }
    }
    return removed;
  }

  function outputRecord(job, mode, signature) {
    return 'output-' + mode + '-' + signature;
  }

  async function* plaintextParts(job, mode, signature, partCount, signal, ext = job.ext) {
    const group = outputRecord(job, mode, signature);
    for (let index = 0; index < partCount; index++) {
      abort(signal);
      const record = await Vault.get('pieces', pieceId(job, group, index));
      if (!record?.envelope) throw checkpointError();
      const opened = await Vault.unseal(job, record.envelope);
      abort(signal);
      if (opened?.part !== index || opened.signature !== signature || opened.mode !== mode || typeof opened.output !== 'string') throw checkpointError();
      yield new Blob([opened.output], {type: outputMime(ext)});
    }
  }

  async function finalize(job, mode, signature, partCount, totalSize, onProgress, signal, ext = job.ext) {
    if (totalSize > blobFallbackLimit) return null;
    const buffers = [];
    let index = 0;
    let bytes = 0;
    for await (const data of plaintextParts(job,mode,signature,partCount,signal,ext)) {
      buffers.push(data);
      bytes += data.size;
      if (bytes > totalSize) throw checkpointError();
      if (++index % 8 === 0) onProgress(94 + Math.round(5 * index / Math.max(partCount, 1)), 'Armando el archivo para descargar…');
    }
    if (bytes !== totalSize) throw checkpointError();
    return new Blob(buffers,{type:outputMime(ext)});
  }

  async function output(job, mode = 'anonymize', {onProgress = blank, signal} = {}) {
    await cleanupLegacyCaches(job.id);
    abort(signal);
    const result = job.largeResult?.[mode];
    if (!result) return null;
    return finalize(job,mode,result.signature,result.part,result.size,onProgress,signal,result.ext || job.ext);
  }

  async function missingEntries(job, {cursor = 0, limit: requested = 50, mode = 'restore'} = {}) {
    const result = mode === 'restore' ? job?.largeResult?.restore : null;
    const missing = result?.missing || 0;
    if (!missing || !Number.isSafeInteger(cursor) || cursor < 0 || cursor >= job.count) {
      return {entries:[],nextCursor:null,missing};
    }
    const capacity = Number.isSafeInteger(requested) ? Math.min(200,Math.max(1,requested)) : 50;
    const style = job.largeMarkerStyle || (job.large ? 'tilde' : 'brackets');
    const maps = recoveryMaps(job);
    const entries = [];
    for (let index = pageIndex(maps,cursor); index < maps.length; index++) {
      const map = maps[index];
      const saved = await Vault.get('pieces',pieceId(job,seenScope(result.signature,result.receipt),index));
      const bits = saved && (saved.version < (result.scanParts || result.part) ? saved.after : saved.before);
      const conflicts = result.scanParts && bits?.subarray(Math.ceil(map.count/8));
      let values;
      for (let i = Math.max(0,cursor-map.start); i < map.count; i++) {
        const conflict = conflicts && isBitSet(conflicts,i);
        if ((i&7)===0 && bits?.[i>>>3]===255 && !conflicts?.[i>>>3]) { i+=7;continue; }
        if (bits && isBitSet(bits,i) && !conflict) continue;
        const indexInJob = map.start + i;
        if (entries.length >= capacity) return {entries,nextCursor:indexInJob,missing};
        if (!values) values = await recoveryValues(job,maps,index);
        entries.push({id:indexInJob+1,token:placeholder(job.tag,indexInJob,style),value:values[i],reason:conflict?'ambiguous':'absent'});
        if (cursor === 0 && entries.length === missing) return {entries,nextCursor:null,missing};
      }
    }
    return {entries,nextCursor:null,missing};
  }

  async function saveOutput(job, mode = 'anonymize', {handle, onProgress = blank, signal} = {}) {
    const result = job.largeResult?.[mode];
    if (!result || !handle?.createWritable) throw new Error('Elegí dónde guardar el archivo terminado.');
    await cleanupLegacyCaches(job.id);
    abort(signal);
    const writer = await handle.createWritable();
    let written = 0;
    try {
      for await (const data of plaintextParts(job,mode,result.signature,result.part,signal,result.ext || job.ext)) {
        await writer.write(data);
        written += data.size;
        onProgress(Math.min(99,Math.floor(100 * written / Math.max(1,result.size))), 'Guardando el archivo…');
      }
      if (written !== result.size) throw checkpointError();
      abort(signal);
      await writer.close();
      onProgress(100, 'Archivo guardado.');
      return written;
    } catch (error) {
      try { await writer.abort(); } catch {}
      throw error;
    }
  }

  async function process(file, {job, mode = 'anonymize', onProgress = blank, detect = PiiDetection.detect, signal} = {}) {
    if (!job || !safeId(job.id) || !/^[A-Z]{2}$/.test(job.tag) || !['anonymize','restore'].includes(mode)) {
      throw new Error('No se pudo identificar el trabajo de texto.');
    }
    const extension = file.name?.split('.').pop().toLowerCase() || job.ext;
    if (!supported.has(extension) || (mode === 'anonymize' && extension !== job.ext)) {
      throw new Error('El modo de archivos grandes admite TXT, Markdown, LOG, CSV y TSV.');
    }
    const table = tabular.has(extension);
    const markdown = markdownFormats.has(extension);
    const readerPolicy = (markdown?'markdown-visible-1':'') + (mode==='restore'?'/safe-partial-1':'/credential-hints-1');
    if (file.size > limit) throw new Error('El modo de texto admite archivos de hasta 10 GB.');
    if (file.size < 1) throw new Error('El archivo de texto está vacío.');
    abort(signal);
    const signature = await contentFingerprint(file,mode,extension,readerPolicy,onProgress,signal);
    await cleanupLegacyCaches(job.id);
    const prior = await Vault.get('jobs', job.id);
    abort(signal);
    let active = {...job, ...prior};
    const previous = active.largeResult?.[mode];
    if (previous?.fingerprintVersion === fingerprintVersion && previous.signature === signature) {
      onProgress(94,'Armando el archivo para descargar…');
      const blob = await output(active,mode,{onProgress,signal});
      abort(signal);
      onProgress(100, 'Listo para descargar.');
      return {blob,count:previous.count,missing:previous.missing||0,issues:previous.issues||[],
        issueCounts:previous.issueCounts||{unknown:0,duplicates:0}};
    }
    let state = getCheckpoint(active,mode,signature,readerPolicy);
    if (table && !state.delimiter) state.delimiter = await delimiterFor(file,extension);
    let carry = markdown ? await readMarkdownCarry(active,signature,state) : '';
    const startPercent = mode==='restore'?45:fingerprintPercent;
    const progressAt = offset => startPercent + Math.floor((93-startPercent)*offset/file.size);
    async function saveCheckpoint(progress, finished = false) {
      active = {...active, largeCheckpoint: {...active.largeCheckpoint, [mode]: state},
        state: finished || mode === 'restore' ? (active.state === 'imported' && mode === 'restore' ? 'imported' : 'ready') : 'processing',
        progress};
      await Vault.put('jobs', active);
    }
    if (mode==='restore' && !state.plan?.done) {
      await scanRestorePlan(file,active,state,{table,markdown,onProgress,signal,save:async(plan,progress)=>{
        state={...state,plan};
        await saveCheckpoint(progress);
      }});
    }
    const resolver = mode==='restore'?restoreSource(active,state):null;
    await saveCheckpoint(progressAt(state.offset));
    if (state.offset > 0) onProgress(progressAt(state.offset),'Continuando desde el punto guardado…');
    for (; state.offset < file.size || carry;) {
      abort(signal);
      const frame = markdown ? await markdownChunk(file,state,carry) : null;
      const chunk = frame ? frame.chunk : table ? await getDelimitedChunk(file,state.offset,state.delimiter) :
        await getTextChunk(file,state.offset,mode === 'anonymize' ? true : 'restore');
      const result = frame && !chunk.primary ? {used:0,consumed:0,output:'',values:[],count:0} : mode === 'anonymize' ?
        await (table ? anonymizeDelimited(chunk,active,state,detect) : makeAnonymized(chunk,active,state,detect)) :
        await (table ? restoreDelimited(chunk,active,state,resolver,signal) : makeRestored(chunk,active,state,resolver,signal));
      abort(signal);
      const offset = state.offset + (frame ? frame.rawCut : result.used);
      if (frame) {
        if (!frame.rawCut && !result.consumed) throw checkpointError();
        carry = frame.text.slice(result.consumed);
      }
      if (mode === 'anonymize' && result.values.length) {
        const envelope = await Vault.seal(active, {start: state.count, tag: active.tag, values: result.values});
        await Vault.put('pieces', {id: pieceId(active, 'map', state.maps.length), envelope});
        state.maps.push({start: state.count, count: result.values.length, bytes: envelope.length});
      }
      const envelope = await Vault.seal(active, {part: state.part, signature, mode, output: result.output});
      await Vault.put('pieces', {id: pieceId(active, outputRecord(active, mode, signature), state.part), envelope});
      state = {...state,offset,part:state.part+1,
        count: state.count + (mode === 'anonymize' ? result.values.length : result.count),
        outputSize: state.outputSize + utf8.encode(result.output).length};
      if (frame) {
        state.markdownComment = frame.inside;
        state.markdownCarry = await sealMarkdownCarry(active,signature,offset,carry);
      }
      if (result.headings !== undefined) state.headings = result.headings;
      const progress = progressAt(state.offset);
      abort(signal);
      await saveCheckpoint(progress);
      onProgress(progress, mode === 'anonymize' ? 'Detectando y protegiendo datos…' : 'Verificando y restaurando marcadores…');
    }
    const missing = mode === 'restore' ? active.count-state.count : 0;
    if (missing < 0) throw checkpointError();
    abort(signal);
    onProgress(94, 'Armando el archivo para descargar…');
    const blob = await finalize(active,mode,signature,state.part,state.outputSize,onProgress,signal,extension);
    abort(signal);
    state = {...state, ready: true};
    const issues = state.plan?.issues || [];
    const issueCounts = {unknown:state.plan?.unknown||0,duplicates:state.plan?.duplicates||0};
    const result = {signature,fingerprintVersion,receipt:state.receipt,part:state.part,size:state.outputSize,path:null,
      ext:extension,count:state.count,missing,scanParts:state.plan?.part,issues,issueCounts};
    active.largeResult = {...active.largeResult, [mode]:result};
    if (mode === 'anonymize') {
      active.large = true;
      active.largeMaps = state.maps;
      active.largeMarkerStyle = state.markerStyle;
      active.count = state.count;
    }
    await saveCheckpoint(100, true);
    onProgress(100, 'Listo para descargar.');
    return {blob,count:state.count,missing,issues,issueCounts};
  }

  async function withJobLock(key, operation) {
    if (local.has(key)) throw new Error('Este trabajo ya se está procesando.');
    const execute = async () => {
      local.add(key);
      try { return await operation(); }
      finally { local.delete(key); }
    };
    if (navigator.locks?.request && safeId(key)) {
      return navigator.locks.request('anonymizer-stream-' + key, {ifAvailable: true}, lock => {
        if (!lock) throw new Error('Este trabajo ya se está procesando en otra pestaña.');
        return execute();
      });
    }
    return execute();
  }

  function run(file,options) {
    return withJobLock(options?.job?.id,()=>process(file,options));
  }

  async function cleanup(id) {
    if (!safeId(id) || !navigator.storage?.getDirectory) return;
    try {
      const base = await navigator.storage.getDirectory();
      const directory = await base.getDirectoryHandle('anonymizer-stream');
      await directory.removeEntry(id, {recursive: true});
    } catch {}
  }

  const crcTable = Uint32Array.from({length:256}, (_, n) => {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const longZip = 0xffffffff;
  const header = size => {
    const bytes = new Uint8Array(size);
    return {bytes, view: new DataView(bytes.buffer)};
  };

  function checksum(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function zipRecord(filename, data, offset) {
    const name = utf8.encode(filename);
    const crc = checksum(data);
    const use64 = offset >= longZip;
    const {bytes:localHeader, view:l} = header(30 + name.length);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x0800, true);
    l.setUint16(12, 33, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, name.length, true);
    localHeader.set(name, 30);
    const {bytes:central, view:c} = header(46 + name.length + (use64 ? 12 : 0));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, use64 ? 45 : 20, true);
    c.setUint16(6, use64 ? 45 : 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(14, 33, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, use64 ? 12 : 0, true);
    c.setUint32(42, use64 ? longZip : offset, true);
    central.set(name, 46);
    if (use64) {
      c.setUint16(46 + name.length, 1, true);
      c.setUint16(48 + name.length, 8, true);
      c.setBigUint64(50 + name.length, BigInt(offset), true);
    }
    return {localHeader, central};
  }

  function zipEnd(records, offset, size) {
    const total = records.length;
    const use64 = total >= 65535 || offset >= longZip || size >= longZip;
    const {bytes:end, view} = header(22 + (use64 ? 76 : 0));
    const i = use64 ? 76 : 0;
    if (use64) {
      view.setUint32(0, 0x06064b50, true);
      view.setBigUint64(4, 44n, true);
      view.setUint16(12, 45, true);
      view.setUint16(14, 45, true);
      view.setBigUint64(24, BigInt(total), true);
      view.setBigUint64(32, BigInt(total), true);
      view.setBigUint64(40, BigInt(size), true);
      view.setBigUint64(48, BigInt(offset), true);
      view.setUint32(56, 0x07064b50, true);
      view.setBigUint64(64, BigInt(offset + size), true);
      view.setUint32(72, 1, true);
    }
    view.setUint32(i, 0x06054b50, true);
    view.setUint16(i + 8, Math.min(65535, total), true);
    view.setUint16(i + 10, Math.min(65535, total), true);
    view.setUint32(i + 12, Math.min(longZip, size), true);
    view.setUint32(i + 16, Math.min(longZip, offset), true);
    return end;
  }

  async function backup(job, info, {handle, onProgress = blank, signal} = {}) {
    if (!safeId(job.id) || !Array.isArray(job.largeMaps) || !validCount(job.count)) throw checkpointError();
    await cleanupLegacyCaches(job.id);
    abort(signal);
    const writer = handle ? await handle.createWritable() : null;
    if (!writer) {
      let estimate = 4096;
      for (const [i, item] of job.largeMaps.entries()) {
        estimate += 200 + (item.bytes ?? (await Vault.get('pieces',mapPieceId(job,i)))?.envelope?.length ?? 0);
        if (estimate > blobFallbackLimit) return null;
      }
    }
    const pieces = [], records = [];
    let offset = 0;
    async function append(bytes) {
      abort(signal);
      if (writer) await writer.write(bytes);
      else pieces.push(new Blob([bytes]));
      offset += bytes.length;
    }
    async function add(name, value) {
      const bytes = utf8.encode(value);
      const {localHeader, central} = zipRecord(name, bytes, offset);
      records.push(central);
      await append(localHeader);
      await append(bytes);
    }
    try {
      const mapCount = job.largeMaps.length;
      await add('metadata.json', JSON.stringify({...info,count:job.count,large:true,mapCount,markerStyle:job.largeMarkerStyle || 'tilde'}));
      for (let i = 0; i < mapCount; i++) {
        const record = await Vault.get('pieces',mapPieceId(job,i));
        if (!record?.envelope) throw checkpointError();
        await add('map/' + i + '.sealed', record.envelope);
        if (writer && i % 32 === 0) onProgress(Math.floor(95 * (i + 1) / Math.max(mapCount, 1)), 'Guardando el respaldo…');
      }
      const centralOffset = offset;
      for (const record of records) await append(record);
      await append(zipEnd(records, centralOffset, offset - centralOffset));
      if (writer) {
        await writer.close();
        onProgress(100, 'Respaldo guardado.');
        return offset;
      }
      return new Blob(pieces, {type:'application/zip'});
    } catch (error) {
      try { if (writer) await writer.abort(); } catch {}
      throw error;
    }
  }

  function saveBackup(job, options = {}) {
    if (!options.handle?.createWritable) throw new Error('Elegí dónde guardar el respaldo.');
    const info = {format:'Anonymizer/private',v:2,id:job.id,key:job.key,tag:job.tag,ext:job.ext,count:job.count,large:true};
    return backup(job, info, options);
  }

  async function importBackup(file) {
    let offset = 0;
    const central = [];
    async function read(expected,maxSize,record = true) {
      const localOffset = offset;
      const bytes = new Uint8Array(await file.slice(offset, offset + 30).arrayBuffer());
      if (bytes.length !== 30) throw checkpointError();
      const view = new DataView(bytes.buffer), flags = view.getUint16(6, true);
      const size = view.getUint32(18, true), length = view.getUint16(26, true), extra = view.getUint16(28, true);
      if (view.getUint32(0, true) !== 0x04034b50 || (flags & ~0x0800) || view.getUint16(8, true) ||
          size !== view.getUint32(22, true) || !size || size > maxSize || extra || length !== expected.length ||
          offset + 30 + length + size > file.size) throw checkpointError();
      const body = new Uint8Array(await file.slice(offset + 30, offset + 30 + length + size).arrayBuffer());
      if (decoder.decode(body.subarray(0, length)) !== expected || checksum(body.subarray(length)) !== view.getUint32(14, true)) {
        throw checkpointError();
      }
      offset += 30 + length + size;
      if (record) central.push(zipRecord(expected,body.subarray(length),localOffset).central);
      return decoder.decode(body.subarray(length));
    }
    let info;
    try { info = JSON.parse(await read('metadata.json', 4096)); }
    catch { throw new Error('Elegí un respaldo ZIP privado de Anonymizer.'); }
    if (!info || info.format !== 'Anonymizer/private' || info.v !== 2 || info.large !== true ||
        !safeId(info.id) || !/^[A-Za-z0-9_-]{43}$/.test(info.key) || !/^[A-Z]{2}$/.test(info.tag) ||
        !supported.has(info.ext) || (info.markerStyle !== undefined && !['tilde','brackets'].includes(info.markerStyle)) ||
        !validCount(info.count) || !validCount(info.mapCount) || info.mapCount > 65000 ||
        info.mapCount > info.count) throw checkpointError();
    const mapOffset = offset;
    return withJobLock(info.id,async()=>{
      const existing=await Vault.get('jobs',info.id);
      const conflict=()=>new Error('Ya existe un trabajo distinto con el mismo identificador.');
      if (existing && (existing.key!==info.key || existing.envelope ||
          existing.largeMaps && (existing.ext!==info.ext || existing.tag!==info.tag || existing.count!==info.count ||
            existing.largeMaps.length!==info.mapCount || (existing.largeMarkerStyle||'tilde')!==(info.markerStyle||'tilde')))) throw conflict();
      const maps=[];
      let start=0;
      for (let i=0;i<info.mapCount;i++) {
        const envelope=await read('map/'+i+'.sealed',60_000_000);
        const payload=await Vault.unseal(info,envelope);
        const entry={start,count:payload?.values?.length,bytes:envelope.length};
        if (!entry.count || !validCount(entry.count) || start+entry.count>info.count) throw checkpointError();
        const values=validatePage(payload,entry,info.tag);
        if (existing?.largeMaps) {
          if (existing.largeMaps[i].start!==start || existing.largeMaps[i].count!==entry.count) throw conflict();
          const old=await Vault.get('pieces',mapPieceId(existing,i));
          if (old?.envelope!==envelope) {
            const known=await recoveryValues(existing,existing.largeMaps,i);
            if (known.some((value,j)=>value!==values[j])) throw conflict();
          }
        }
        maps.push(entry);
        start+=entry.count;
      }
      if (start!==info.count) throw checkpointError();
      const centralSize=central.reduce((sum,array)=>sum+array.length,0);
      const footer=zipEnd(central,offset,centralSize);
      if (file.size!==offset+centralSize+footer.length) throw checkpointError();
      for (const bytes of [...central,footer]) {
        const actual=new Uint8Array(await file.slice(offset,offset+bytes.length).arrayBuffer());
        if (actual.length!==bytes.length || !actual.every((byte,index)=>byte===bytes[index])) throw checkpointError();
        offset+=bytes.length;
      }
      if (existing?.largeMaps) return existing;
      // The validated archive remains invisible until every separately staged encrypted page is written.
      const saved={...existing,id:info.id,key:info.key,tag:info.tag,ext:info.ext,count:info.count,large:true,largeMaps:maps,
        largeMapScope:'map-import',largeMarkerStyle:info.markerStyle||'tilde',name:existing?.name||'Respaldo importado',
        created:existing?.created||Date.now(),progress:100,state:'imported'};
      offset=mapOffset;
      for (let i=0;i<maps.length;i++) {
        const envelope=await read('map/'+i+'.sealed',60_000_000,false);
        validatePage(await Vault.unseal(info,envelope),maps[i],info.tag);
        await Vault.put('pieces',{id:mapPieceId(saved,i),envelope});
      }
      await Vault.put('jobs',saved);
      return saved;
    });
  }

  globalThis.LargeText = Object.freeze({run, output, saveOutput, missingEntries, nativeMap, cleanup, cleanupLegacyCaches, backup, saveBackup, importBackup});
})();
