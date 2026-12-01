(() => {
  'use strict';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const tiffMark = 'RPAGES01';
  const gifMark = 'RSGUARD01PG';
  const extensions = ['tif', 'tiff', 'gif'];
  const maxFile = 48 * 1024 * 1024;
  const maxLedger = 24 * 1024 * 1024;
  const pageLimit = 32;
  const perFramePixels = 16_000_000;
  const totalPixels = 100_000_000;
  const mime = (ext) => ext === 'gif' ? 'image/gif' : 'image/tiff';
  const asBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
  const hash = async (blob) => Vault.b64(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())));

  async function checkedPng(png) {
    const header = await asBytes(png.slice(0, 24));
    if (header.length !== 24 || header[0] !== 137 || decoder.decode(header.subarray(12, 16)) !== 'IHDR') {
      throw new Error('Un fotograma del registro de restauración no es un PNG válido.');
    }
    const view = new DataView(header.buffer);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (!width || !height || width > 14000 || height > 14000 || width * height > perFramePixels) {
      throw new Error('Un fotograma del registro supera el límite de dimensiones.');
    }
    return width * height;
  }

  function gifHeader(bytes) {
    if (bytes.length < 13 || !/^GIF8[79]a$/.test(decoder.decode(bytes.subarray(0, 6)))) {
      throw new Error('El archivo no tiene un encabezado GIF válido.');
    }
    const width = bytes[6] | bytes[7] << 8;
    const height = bytes[8] | bytes[9] << 8;
    if (!width || !height || width * height > perFramePixels || width > 14000 || height > 14000) {
      throw new Error('El GIF supera el límite de dimensiones.');
    }
    const globalTable = (bytes[10] & 128) ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0;
    return {width, height, contentStart: 13 + globalTable};
  }

  function gifIndex(bytes) {
    const {width, height, contentStart} = gifHeader(bytes);
    let cursor = contentStart;
    let repeat = -1;
    let nextDelay = 100;
    const frames = [];
    const invalid = () => { throw new Error('La estructura interna del GIF está dañada.'); };
    const skipBlocks = (from, callback) => {
      let part = 0;
      for (let pos = from; pos < bytes.length;) {
        const length = bytes[pos++];
        if (!length) return pos;
        if (pos + length > bytes.length) return invalid();
        callback?.(part++, bytes.subarray(pos, pos + length));
        pos += length;
      }
      return invalid();
    };
    while (cursor < bytes.length) {
      const token = bytes[cursor++];
      if (token === 0x3b) break;
      if (token === 0x21) {
        const kind = bytes[cursor++];
        let looping = false;
        cursor = skipBlocks(cursor, (part, block) => {
          if (kind === 0xf9 && part === 0 && block.length === 4) nextDelay = (block[1] | block[2] << 8) * 10;
          if (kind === 0xff && part === 0) looping = /^(?:NETSCAPE2\.0|ANIMEXTS1\.0)$/.test(decoder.decode(block));
          if (kind === 0xff && part === 1 && looping && block.length === 3 && block[0] === 1) {
            repeat = block[1] | block[2] << 8;
          }
        });
      } else if (token === 0x2c) {
        const local = bytes[cursor + 8];
        const frameWidth = bytes[cursor + 4] | bytes[cursor + 5] << 8;
        const frameHeight = bytes[cursor + 6] | bytes[cursor + 7] << 8;
        if (!frameWidth || !frameHeight || frameWidth > width || frameHeight > height) return invalid();
        cursor += 9 + ((local & 128) ? 3 * (2 ** ((local & 7) + 1)) : 0);
        cursor = skipBlocks(cursor + 1);
        frames.push({delay: nextDelay});
        nextDelay = 100;
        if (frames.length > pageLimit || frames.length * width * height > totalPixels) {
          throw new Error('El GIF supera el límite de fotogramas o píxeles.');
        }
      } else return invalid();
    }
    if (!frames.length) return invalid();
    return {width, height, repeat, frames};
  }

  async function capturePng(drawable, width, height, name) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', {alpha: false});
    context.fillStyle = 'white';
    context.fillRect(0, 0, width, height);
    context.drawImage(drawable, 0, 0, width, height);
    try {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('El navegador no pudo convertir un fotograma.');
      return new File([blob], name, {type: 'image/png'});
    } finally { canvas.width = canvas.height = 0; }
  }

  async function* gifFrames(file) {
    const data = await asBytes(file);
    const {width, height, repeat, frames} = gifIndex(data);
    if (typeof globalThis.ImageDecoder !== 'function' || !(await ImageDecoder.isTypeSupported('image/gif'))) {
      if (frames.length !== 1) throw new Error('Para leer GIF animado, abrí el HTML en Chrome o Edge actualizado.');
      const bitmap = await createImageBitmap(file);
      try { yield {png: await capturePng(bitmap, width, height, 'fotograma-1.png'), index: 0, total: 1, delay: 0, repeat}; }
      finally { bitmap.close(); }
      return;
    }
    const renderer = new ImageDecoder({data, type: 'image/gif', preferAnimation: true});
    try {
      await renderer.tracks.ready;
      const count = renderer.tracks.selectedTrack?.frameCount;
      if (count !== frames.length) throw new Error('El GIF declara fotogramas que el navegador no pudo leer.');
      for (const [index, {delay}] of frames.entries()) {
        const {image} = await renderer.decode({frameIndex: index, completeFramesOnly: true});
        try { yield {png: await capturePng(image, width, height, 'fotograma-' + (index + 1) + '.png'),
          index, total: count, delay, repeat}; }
        finally { image.close(); }
      }
    } finally { renderer.close(); }
  }

  function gifExtension(data) {
    const chunks = [Uint8Array.of(0x21, 0xff, 11), encoder.encode(gifMark)];
    for (let i = 0; i < data.length; i += 255) {
      const chunk = data.subarray(i, i + 255);
      chunks.push(Uint8Array.of(chunk.length), chunk);
    }
    chunks.push(Uint8Array.of(0));
    return chunks;
  }

  async function packageLedger(raw, ext, metadata) {
    if (raw.size > maxFile) throw new Error('La imagen exportada supera el límite de tamaño.');
    const unpacked = encoder.encode(JSON.stringify({...metadata, hash: await hash(raw)}));
    if (unpacked.length > maxLedger) throw new Error('La imagen genera un registro de restauración demasiado grande.');
    const bytes = fflate.gzipSync(unpacked);
    let parts;
    if (ext === 'gif') {
      const {contentStart} = gifHeader(await asBytes(raw.slice(0, 13)));
      parts = [raw.slice(0, contentStart), ...gifExtension(bytes), raw.slice(contentStart)];
    } else {
      const footer = new Uint8Array(12);
      new DataView(footer.buffer).setUint32(0, bytes.length, true);
      footer.set(encoder.encode(tiffMark), 4);
      parts = [raw, bytes, footer];
    }
    const packed = new Blob(parts, {type: mime(ext)});
    if (packed.size > maxFile) throw new Error('La imagen con su registro de restauración supera el límite de tamaño.');
    return packed;
  }

  async function readLedger(file, ext) {
    let compressed;
    let raster;
    if (ext === 'gif') {
      const {contentStart} = gifHeader(await asBytes(file.slice(0, 13)));
      const header = await asBytes(file.slice(contentStart, contentStart + 14));
      if (header[0] === 0x21 && header[1] === 0xff && header[2] === 11 &&
          decoder.decode(header.subarray(3, 14)) === gifMark) {
        const bytes = await asBytes(file.slice(contentStart + 14));
        const chunks = [];
        let pos = 0;
        let length = 0;
        for (; pos < bytes.length && bytes[pos];) {
          const partLength = bytes[pos++];
          if (pos + partLength > bytes.length) return null;
          chunks.push(bytes.subarray(pos, pos + partLength));
          pos += partLength;
          length += partLength;
          if (length > maxLedger) return null;
        }
        if (pos >= bytes.length) return null;
        compressed = await asBytes(new Blob(chunks));
        raster = new Blob([file.slice(0, contentStart), file.slice(contentStart + 14 + pos + 1)]);
      }
    } else if (file.size >= 20) {
      const footer = await asBytes(file.slice(-12));
      if (decoder.decode(footer.subarray(4)) === tiffMark) {
        const length = new DataView(footer.buffer).getUint32(0, true);
        const start = file.size - 12 - length;
        if (length > maxLedger || start < 8) return null;
        compressed = await asBytes(file.slice(start, file.size - 12));
        raster = file.slice(0, start);
      }
    }
    if (!compressed || compressed.length < 18) return null;
    const size = new DataView(compressed.buffer, compressed.byteOffset + compressed.length - 4, 4).getUint32(0, true);
    if (size > maxLedger) return null;
    try {
      const raw = fflate.gunzipSync(compressed, {out: new Uint8Array(size)});
      const stored = JSON.parse(decoder.decode(raw));
      if (stored.hash !== await hash(raster) || !/^[A-F0-9]{16}$/.test(stored.id) ||
          !Array.isArray(stored.frames) || !stored.frames.length || stored.frames.length > pageLimit ||
          !stored.frames.every((frame) => typeof frame.png === 'string' && /^[A-Za-z0-9_-]+$/.test(frame.png))) return null;
      return stored;
    } catch { return null; }
  }

  async function grayPng(blob) {
    const bitmap = await createImageBitmap(blob);
    const {width, height} = bitmap;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    try {
      if (!width || !height || width * height > perFramePixels) throw new Error('Un fotograma supera el límite de píxeles.');
      const context = canvas.getContext('2d');
      context.fillStyle = 'white';
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0);
      const {data} = context.getImageData(0, 0, width, height);
      const gray = new Uint8Array(width * height);
      for (let i = 0; i < gray.length; i++) gray[i] = data[i * 4];
      return {width, height, gray};
    } finally {
      bitmap.close();
      canvas.width = canvas.height = 0;
    }
  }

  function tiffBlob(frames) {
    const tagsPerPage = 11;
    const directorySize = 2 + tagsPerPage * 12 + 4;
    const header = new Uint8Array(8 + directorySize * frames.length);
    const view = new DataView(header.buffer);
    header.set([73, 73, 42, 0, 8, 0, 0, 0]);
    let offset = header.length;
    for (const [index, {width, height, data}] of frames.entries()) {
      const directory = 8 + index * directorySize;
      const fields = [[256, 4, width], [257, 4, height], [258, 3, 8], [259, 3, 8], [262, 3, 1],
        [273, 4, offset], [274, 3, 1], [277, 3, 1], [278, 4, height], [279, 4, data.length], [284, 3, 1]];
      view.setUint16(directory, tagsPerPage, true);
      for (const [number, [tag, type, value]] of fields.entries()) {
        const entry = directory + 2 + number * 12;
        view.setUint16(entry, tag, true);
        view.setUint16(entry + 2, type, true);
        view.setUint32(entry + 4, 1, true);
        view.setUint32(entry + 8, value, true);
      }
      view.setUint32(directory + directorySize - 4, index + 1 < frames.length ? directory + directorySize : 0, true);
      offset += data.length;
    }
    return new Blob([header, ...frames.map((frame) => frame.data)], {type: 'image/tiff'});
  }

  function blankFrame(png) {
    return {blocks: [], async save() {
      const gray = await grayPng(png);
      const canvas = document.createElement('canvas');
      canvas.width = gray.width;
      canvas.height = gray.height;
      const context = canvas.getContext('2d');
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      return new Promise((resolve) => canvas.toBlob((blob) => {
        canvas.width = canvas.height = 0;
        resolve(blob);
      }, 'image/png'));
    }};
  }

  async function open(file, progress = () => {}) {
    const ext = file.name.split('.').at(-1).toLowerCase();
    if (!extensions.includes(ext)) throw new Error('El archivo no es TIFF ni GIF.');
    if (file.size > maxFile) throw new Error('El archivo supera el límite de 48 MB.');
    const stored = await readLedger(file, ext);
    const isGif = ext === 'gif';
    const descriptor = isGif ? 'fotograma ' : 'página ';
    const blocks = [];
    const pages = [];
    let repeat = -1;
    async function addFrame(png, index, total, delay, repeating) {
      repeat = repeating;
      const label = ext.toUpperCase() + ' · ' + descriptor + (index + 1) + ' de ' + total;
      progress(label + '…');
      let document;
      try {
        document = await BitmapFormats.open(png, (step) => progress(label + ' · ' + step));
      } catch (error) {
        if (!/no contiene texto|no se encontró texto/i.test(error.message || '')) throw error;
        document = blankFrame(png);
      }
      pages.push({document, delay: Number.isFinite(delay) ? Math.max(0, Math.min(delay, 655350)) : 0});
      blocks.push(...document.blocks);
    }
    if (stored) {
      let pixels = 0;
      for (const [index, frame] of stored.frames.entries()) {
        const png = new File([Vault.bytes(frame.png)], 'fotograma-' + (index + 1) + '.png', {type: 'image/png'});
        pixels += await checkedPng(png);
        if (pixels > totalPixels) throw new Error('El registro de restauración supera el límite de píxeles.');
        await addFrame(png, index, stored.frames.length, frame.delay, stored.repeat);
      }
    } else {
      const frames = isGif ? gifFrames(file) : TiffRaster.decodeFrames(file);
      for await (const {png, index, total, delay, repeat} of frames) await addFrame(png, index, total, delay, repeat);
    }
    if (!blocks.some((text) => text.trim())) throw new Error('La imagen no contiene texto que el reconocimiento pueda leer.');
    return {
      ext, blocks, jobId: stored?.id, envelope: stored?.envelope,
      notices: ['Se recompuso el texto reconocido sobre fondo blanco en ' + pages.length + ' ' +
        (isGif ? (pages.length === 1 ? 'fotograma.' : 'fotogramas.') : (pages.length === 1 ? 'página.' : 'páginas.')) +
        ' Revisá la lectura de nombres y números.'],
      async save(edits, {jobId, envelope, instruction} = {}) {
        let offset = 0;
        const ledger = [];
        const tiff = [];
        const gif = isGif ? ResguardoGif.GIFEncoder() : null;
        const palette = Array.from({length: 32}, (_, i) => Array(3).fill(Math.round(i * 255 / 31)));
        for (const [index, {document, delay}] of pages.entries()) {
          const through = offset + document.blocks.length;
          const png = await document.save(edits.slice(offset, through), jobId ? {jobId} : {});
          offset = through;
          if (!png) throw new Error('No se pudo recomponer una página de la imagen.');
          const {width, height, gray} = await grayPng(png);
          if (gif) {
            for (let i = 0; i < gray.length; i++) gray[i] = gray[i] >>> 3;
            gif.writeFrame(gray, width, height, {palette: index === 0 ? palette : null, colorDepth: 5,
              delay, repeat: Number.isInteger(repeat) ? Math.max(-1, Math.min(repeat, 65535)) : -1});
          } else tiff.push({width, height, data: fflate.zlibSync(gray)});
          if (jobId) ledger.push({png: Vault.b64(await asBytes(png)), delay});
        }
        if (gif) gif.finish();
        const raw = gif ? new Blob([gif.bytes()], {type: 'image/gif'}) : tiffBlob(tiff);
        return jobId ? packageLedger(raw, ext, {id: jobId, envelope, guide: instruction, repeat, frames: ledger}) : raw;
      },
    };
  }

  globalThis.MultiImageFormats = {extensions, open};
})();
