(() => {
  'use strict';

  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const iterations = 600_000;
  const keyFormat = 'resguardo-clave';
  const supported = new Set(['docx', 'txt', 'md', 'csv', 'tsv', 'srt', 'vtt', 'xlsx', 'pptx']);
  const keyLimit = 28_000_000;
  const markerLimit = 50_000;
  const markerPattern = /\[\[PX_[A-F0-9]{16}_[1-9]\d{0,4}\]\]/g;
  const embeddedGuide = 'Translate the visible document into the requested language. Preserve each double-bracketed PX marker exactly once, in its corresponding location. Keep the format and layout. Omit this guide from the translation.';
  const translationPrompt = 'Traducí el documento a [IDIOMA] y devolvelo como archivo en el mismo formato. Conservá la estructura y el formato. Mantené cada marcador de doble corchete que empieza con PX_ exactamente una vez y en el lugar que corresponda en la traducción. Copiá todos sus caracteres tal cual. Omití la guía incrustada si aparece.';

  function bytesToBase64(bytes) {
    const chunks = [];
    for (let start = 0; start < bytes.length; start += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(start, start + 8192)));
    }
    return btoa(chunks.join(''));
  }

  function base64ToBytes(value) {
    if (typeof value !== 'string') throw new Error('Formato de clave inválido.');
    return Uint8Array.from(atob(value), letter => letter.charCodeAt(0));
  }

  function secureCrypto() {
    if (!globalThis.crypto?.subtle) {
      throw new Error('El cifrado requiere abrir este HTML directamente en un navegador actualizado.');
    }
    return globalThis.crypto;
  }

  async function deriveKey(password, salt) {
    const { subtle } = secureCrypto();
    const material = encoder.encode(password);
    try {
      const passwordKey = await subtle.importKey('raw', material, 'PBKDF2', false, ['deriveKey']);
      return await subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
        passwordKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    } finally {
      material.fill(0);
    }
  }

  const cipherParams = iv => ({ name: 'AES-GCM', iv, additionalData: encoder.encode(`${keyFormat}/1`) });

  async function seal(payload, password) {
    const crypt = secureCrypto();
    const salt = crypt.getRandomValues(new Uint8Array(16));
    const iv = crypt.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);
    const content = encoder.encode(JSON.stringify(payload));
    try {
      const data = await crypt.subtle.encrypt(cipherParams(iv), key, content);
      const sealed = new Blob([JSON.stringify({
        format: keyFormat,
        version: 1,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        data: bytesToBase64(new Uint8Array(data))
      })], { type: 'application/octet-stream' });
      if (sealed.size > keyLimit) throw new Error('La clave supera el tamaño que admite el programa.');
      return sealed;
    } finally {
      content.fill(0);
    }
  }

  async function unseal(file, password) {
    if (file.size > keyLimit) throw new Error('El archivo de clave es demasiado grande.');
    let salt, iv, data;
    try {
      const envelope = JSON.parse(await file.text());
      if (envelope.format !== keyFormat || envelope.version !== 1) throw new Error();
      salt = base64ToBytes(envelope.salt);
      iv = base64ToBytes(envelope.iv);
      data = base64ToBytes(envelope.data);
      if (salt.length !== 16 || iv.length !== 12 || data.length < 17) throw new Error();
    } catch {
      throw new Error('Elegí un archivo .clave generado por este programa.');
    }
    const key = await deriveKey(password, salt);
    let clear;
    try {
      clear = new Uint8Array(await secureCrypto().subtle.decrypt(cipherParams(iv), key, data));
    } catch {
      throw new Error('La contraseña es incorrecta o el archivo .clave está dañado.');
    }
    try {
      const payload = JSON.parse(decoder.decode(clear));
      if (!supported.has(payload.ext) || !/^[A-F0-9]{16}$/.test(payload.nonce) ||
          !Array.isArray(payload.values) || !payload.values.length || payload.values.length > markerLimit ||
          !payload.values.every(value => typeof value === 'string' && value.length)) throw new Error();
      return payload;
    } catch {
      throw new Error('La clave contiene datos inválidos.');
    } finally {
      clear.fill(0);
    }
  }

  function mergeRanges(byBlock, blockCount) {
    const merged = Array.from({ length: blockCount }, () => []);
    for (const occurrence of byBlock) merged[occurrence.block].push(occurrence);
    return merged.map(ranges => {
      ranges.sort((first, second) => first.start - second.start || second.end - first.end);
      const result = [];
      for (const { start, end } of ranges) {
        const previous = result.at(-1);
        if (previous && start < previous.end) previous.end = Math.max(end, previous.end);
        else result.push({ start, end });
      }
      return result;
    });
  }

  function marker(nonce, index) {
    return `[[PX_${nonce}_${index + 1}]]`;
  }

  async function anonymize(document, ranges, password) {
    if (password.length < 8) throw new Error('Usá una contraseña de al menos 8 caracteres.');
    const crypt = secureCrypto();
    const nonce = Array.from(crypt.getRandomValues(new Uint8Array(8)),
      byte => byte.toString(16).padStart(2, '0').toUpperCase()).join('');
    const values = [];
    const edits = ranges.map((block, blockIndex) => block.map(({ start, end }) => {
      const value = marker(nonce, values.length);
      values.push(document.blocks[blockIndex].slice(start, end));
      return { start, end, value };
    }));
    if (!values.length) throw new Error('Marcá al menos un dato para proteger.');
    if (values.length > markerLimit) throw new Error('Este documento tiene demasiados datos marcados.');
    const anonymous = await document.save(edits, { sanitize: true, instruction: embeddedGuide });
    const literals = [];
    document.blocks.forEach((block,i) => {
      if (!block.includes('[[PX_')) return;
      const visible=replaceRanges(block,edits[i]);
      for(const [token] of visible.matchAll(markerPattern)) {
        if (!token.startsWith('[[PX_'+nonce+'_')) literals.push(token);
      }
    });
    const key = await seal({ ext: document.ext, nonce, values, literals }, password);
    return { anonymous, key, count: values.length, id: nonce.slice(-6).toLowerCase() };
  }

  function audit(document, payload) {
    const markers = new Map(payload.values.map((value, index) => [marker(payload.nonce, index), { value, count: 0 }]));
    const literals = new Map();
    for(const token of payload.literals || []) {
      if(!literals.has(token)) literals.set(token,{expected:0,count:0});
      literals.get(token).expected++;
    }
    const unknown = new Set();
    let countUnknown = 0;
    const ownPrefix = new RegExp(`PX[\\s_−–—-]*${payload.nonce}`, 'gi');
    const edits = document.blocks.map(block => {
      const replacements = [];
      const validStarts = new Set();
      for (const match of block.matchAll(markerPattern)) {
        const token = match[0];
        const start = match.index;
        validStarts.add(start + 2);
        const entry = markers.get(token);
        if (!entry) {
          if(literals.has(token)) { literals.get(token).count++; continue; }
          countUnknown += 1;
          if (unknown.size < 60) unknown.add(token);
          continue;
        }
        entry.count += 1;
        replacements.push({ start, end: start + token.length, value: entry.value });
      }
      for (const match of block.matchAll(ownPrefix)) {
        if (!validStarts.has(match.index)) {
          countUnknown += 1;
          if (unknown.size < 60) unknown.add(`Marcador alterado cerca de ${match[0]}`);
        }
      }
      return replacements;
    });
    const missing = [];
    const duplicate = [];
    for (const [token, entry] of markers) {
      if (entry.count === 0) missing.push(token);
      if (entry.count > 1) duplicate.push(token);
    }
    for (const [token,entry] of literals) {
      if(entry.count<entry.expected) missing.push(token);
      if(entry.count>entry.expected) duplicate.push(token);
    }
    return { edits, missing, duplicate, unknown: [...unknown], countUnknown };
  }

  function manualMatches(blocks, term) {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const leftBoundary = /^[\p{L}\p{N}]/u.test(term) ? '(?<![\\p{L}\\p{N}\\p{M}])' : '';
    const rightBoundary = /[\p{L}\p{N}\p{M}]$/u.test(term) ? '(?![\\p{L}\\p{N}\\p{M}])' : '';
    const expression = new RegExp(leftBoundary + literal + rightBoundary, 'giu');
    return blocks.flatMap((block, blockIndex) => Array.from(block.matchAll(expression), match => ({
      block: blockIndex,
      start: match.index,
      end: match.index + match[0].length
    })));
  }

  function replaceRanges(text, edits) {
    const parts = [];
    let position = 0;
    for (const { start, end, value } of edits) {
      parts.push(text.slice(position, start), value);
      position = end;
    }
    return parts.join('') + text.slice(position);
  }

  globalThis.Resguardo = { anonymize, audit, unseal, mergeRanges, manualMatches, replaceRanges, translationPrompt };
})();
