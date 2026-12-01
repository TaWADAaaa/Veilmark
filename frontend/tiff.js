(() => {
  'use strict';

  const sizeLimit = 32 * 1024 * 1024;
  const pageLimit = 32;
  const maxPagePixels = 16_000_000;
  const maxTotalPixels = 100_000_000;
  const maxSide = 14000;
  const compatibleCompression = new Set([1, 3, 4, 5, 7, 8, 32946, 32773, 32809]);
  const neededTags = new Set([254, 256, 257, 258, 259, 262, 266, 273, 274, 277, 278, 279, 284, 317, 320, 322, 323, 324, 325, 338, 339, 347]);
  const jpegFrameMarkers = new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);

  function malformed() {
    return new Error('La estructura interna del TIFF está dañada.');
  }

  function readDirectories(data) {
    const bytes = new Uint8Array(data);
    const view = new DataView(data);
    if (bytes.length < 8 || !((bytes[0] === 73 && bytes[1] === 73) || (bytes[0] === 77 && bytes[1] === 77))) {
      throw new Error('El archivo no tiene un encabezado TIFF válido.');
    }
    const little = bytes[0] === 73;
    const u16 = (offset) => view.getUint16(offset, little);
    const u32 = (offset) => view.getUint32(offset, little);
    if (u16(2) === 43) throw new Error('Este archivo usa BigTIFF. Exportalo como TIFF convencional o PNG.');
    if (u16(2) !== 42) throw malformed();
    const seen = new Set();
    const pages = [];
    let firstImage;
    for (let offset = u32(4); offset > 0;) {
      if (seen.size >= pageLimit) throw new Error('El TIFF contiene más de 32 páginas.');
      if (seen.has(offset) || offset < 8 || offset + 2 > bytes.length) throw malformed();
      seen.add(offset);
      const entries = u16(offset);
      const end = offset + 2 + entries * 12;
      if (entries > 1024 || end + 4 > bytes.length) throw malformed();
      const page = {};
      for (let pos = offset + 2; pos < end; pos += 12) {
        const tag = u16(pos);
        if (!neededTags.has(tag)) continue;
        const type = u16(pos + 2);
        const count = u32(pos + 4);
        const size = {1: 1, 3: 2, 4: 4, 7: 1}[type];
        const maxCount = tag === 347 ? 1_000_000 : 24_000;
        if (!size || !count || count > maxCount || page['t' + tag]) throw malformed();
        const length = size * count;
        const start = length <= 4 ? pos + 8 : u32(pos + 8);
        if (start < 8 || start + length > bytes.length) throw malformed();
        page['t' + tag] = type === 1 || type === 7 ? bytes.subarray(start, start + length) :
          Array.from({length: count}, (_, index) => size === 2 ? u16(start + index * size) : u32(start + index * size));
      }
      if (page.t256 || page.t257) {
        firstImage ||= page;
        const imageRole = page.t254?.[0] || 0;
        if (!(imageRole & 5)) pages.push(page);
      }
      offset = u32(end);
    }
    if (!pages.length && firstImage) pages.push(firstImage);
    if (!pages.length) throw new Error('El TIFF no contiene páginas de imagen.');
    return {bytes, pages};
  }

  function validateJpeg(bytes, offset, length, width, height, tables = false) {
    const end = offset + length;
    let hasFrame = false;
    for (let i = offset; i < end - 1; i++) {
      if (bytes[i] !== 255) continue;
      const marker = bytes[i + 1];
      if (marker === 255) continue;
      if (marker === 0 || marker === 216 || marker === 1 || (marker >= 208 && marker <= 215)) {
        i++;
        continue;
      }
      if (marker === 217) break;
      const size = (bytes[i + 2] << 8) | bytes[i + 3];
      if (size < 2 || i + 2 + size > end || (tables && marker === 218)) throw malformed();
      if (jpegFrameMarkers.has(marker)) {
        if (tables || hasFrame || size < 8) throw malformed();
        hasFrame = true;
        const h = (bytes[i + 5] << 8) | bytes[i + 6];
        const w = (bytes[i + 7] << 8) | bytes[i + 8];
        const channels = bytes[i + 9];
        if (!w || !h || w > Math.ceil(width / 16) * 16 || h > Math.ceil(height / 16) * 16 ||
            w * h > maxPagePixels || channels < 1 || channels > 4 || size < 8 + 3 * channels) throw malformed();
        let blocks = 0;
        for (let component = 0; component < channels; component++) {
          const sampling = bytes[i + 11 + component * 3];
          const horizontal = sampling >>> 4;
          const vertical = sampling & 15;
          if (horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4) throw malformed();
          blocks += horizontal * vertical;
        }
        if (blocks > 10) throw malformed();
      }
      i += size + 1;
    }
    if (!tables && !hasFrame) throw malformed();
  }

  function validatePage(page, bytes) {
    const width = page.t256?.[0];
    const height = page.t257?.[0];
    if (!width || !height || width > maxSide || height > maxSide || width * height > maxPagePixels) {
      throw new Error('Una página TIFF es demasiado grande o tiene dimensiones no válidas.');
    }
    const compression = page.t259?.[0] ?? 1;
    const samples = page.t277?.[0] ?? 1;
    const depths = page.t258 ?? [1];
    const depth = depths[0];
    const photometry = page.t262?.[0] ?? (samples === 1 ? 1 : 2);
    const fillOrder = page.t266?.[0] ?? 1;
    const compatibleColor =
      (photometry === 0 && samples === 1 && [1, 4, 8].includes(depth)) ||
      (photometry === 1 && samples === 1 && [1, 2, 8, 16].includes(depth)) ||
      (photometry === 2 && [3, 4].includes(samples) && [8, 16].includes(depth)) ||
      (photometry === 3 && samples === 1 && depth === 8 && page.t320?.length === 768) ||
      (photometry === 5 && [4, 5].includes(samples) && depth === 8) ||
      (photometry === 6 && compression === 7 && samples === 3 && depth === 8);
    const orientation = page.t274?.[0] ?? 1;
    const predictor = page.t317?.[0] ?? 1;
    if (!compatibleCompression.has(compression) || !compatibleColor || depths.length !== samples ||
        Array.from(depths).some((value) => value !== depth) || orientation < 1 || orientation > 8 ||
        (page.t284?.[0] ?? 1) !== 1 || ![1, 2].includes(predictor) ||
        !(page.t339 == null || Array.from(page.t339).every((sampleFormat) => sampleFormat === 1)) ||
        (fillOrder !== 1 && (fillOrder !== 2 || ![3, 4].includes(compression))) ||
        ([3, 4].includes(compression) && (samples !== 1 || depth !== 1))) {
      throw new Error('Una página usa compresión o colores TIFF no compatibles. Exportala como PNG o como TIFF RGB o en escala de grises.');
    }
    page.t262 = [photometry];
    const tiled = Boolean(page.t322);
    const tileWidth = page.t322?.[0];
    const tileHeight = page.t323?.[0];
    const rows = Math.min(page.t278?.[0] ?? height, height);
    if (!rows || (tiled && (!tileWidth || !tileHeight || tileWidth > maxSide || tileHeight > maxSide ||
        tileWidth * tileHeight > maxPagePixels || page.t273 || page.t279))) throw malformed();
    page.t278 = [rows];
    const offsets = tiled ? page.t324 : page.t273;
    const lengths = tiled ? page.t325 : page.t279;
    const blockCount = tiled ? Math.ceil(width / tileWidth) * Math.ceil(height / tileHeight) : Math.ceil(height / rows);
    if (!offsets || !lengths || offsets.length !== blockCount || lengths.length !== blockCount ||
        (tiled && blockCount * tileWidth * tileHeight > maxPagePixels * 2)) throw malformed();
    if (compression === 7 && page.t347) validateJpeg(page.t347, 0, page.t347.length, 1, 1, true);
    let inputWork = compression === 7 ? (page.t347?.length || 0) * blockCount : 0;
    for (let i = 0; i < blockCount; i++) {
      const start = offsets[i];
      const length = lengths[i];
      if (start < 8 || !length || start + length > bytes.length) throw malformed();
      inputWork += length;
      if (inputWork > sizeLimit * 2) throw new Error('Una página TIFF excede el límite de procesamiento.');
      const blockWidth = tiled ? tileWidth : width;
      const blockHeight = tiled ? tileHeight : Math.min(rows, height - i * rows);
      if (compression === 7) validateJpeg(bytes, start, length, blockWidth, blockHeight);
      if (compression === 1) {
        const expected = Math.ceil(blockWidth * samples * depth / 8) * blockHeight;
        if (length < expected) throw malformed();
        lengths[i] = expected;
      }
    }
    return {pixels: width * height, inputWork};
  }

  function asPng(page, index) {
    const {width, height} = page;
    const rgba = UTIF.toRGBA8(page);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
    const orientation = page.t274?.[0] || 1;
    let oriented = canvas;
    if (orientation !== 1) {
      oriented = document.createElement('canvas');
      oriented.width = orientation >= 5 ? height : width;
      oriented.height = orientation >= 5 ? width : height;
      const matrix = [null, null, [-1, 0, 0, 1, width, 0], [-1, 0, 0, -1, width, height],
        [1, 0, 0, -1, 0, height], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, height, 0],
        [0, -1, -1, 0, height, width], [0, -1, 1, 0, 0, width]];
      const context = oriented.getContext('2d');
      context.setTransform(...matrix[orientation]);
      context.drawImage(canvas, 0, 0);
      canvas.width = canvas.height = 0;
    }
    return new Promise((resolve, reject) => oriented.toBlob((blob) => {
      oriented.width = oriented.height = 0;
      if (blob) resolve(new File([blob], 'pagina-' + (index + 1) + '.png', {type: 'image/png'}));
      else reject(new Error('El navegador no pudo preparar una página TIFF.'));
    }, 'image/png'));
  }

  async function* decodeFrames(file) {
    if (file.size > sizeLimit) throw new Error('El TIFF supera el límite de 32 MB.');
    const data = await file.arrayBuffer();
    const {bytes, pages} = readDirectories(data);
    let pixels = 0;
    let inputWork = 0;
    for (const page of pages) {
      const work = validatePage(page, bytes);
      pixels += work.pixels;
      inputWork += work.inputWork;
      if (pixels > maxTotalPixels || inputWork > sizeLimit * 2) throw new Error('El TIFF excede el límite de procesamiento.');
    }
    for (const [index, page] of pages.entries()) {
      let png;
      try {
        UTIF.decode._decodeG3.allow2D = null;
        UTIF.decodeImage(data, page, pages);
        png = await asPng(page, index);
      } catch {
        throw new Error('No se pudo decodificar la página ' + (index + 1) + ' del TIFF.');
      } finally {
        delete page.data;
      }
      yield {png, index, total: pages.length};
    }
  }

  globalThis.TiffRaster = {decodeFrames};
  globalThis.openTiff = async function openTiff(file, progress = () => {}) {
    const recognizedPages = [];
    let pages = 0;
    for await (const {png, index, total} of decodeFrames(file)) {
      const label = 'TIFF · página ' + (index + 1) + ' de ' + total;
      progress(label + '…');
      pages = total;
      try {
        const result = await VisualFormats.fromImage(png, (detail) => progress(label + ' · ' + detail));
        recognizedPages.push(result.blocks.join('\n').trim());
      } catch (error) {
        if (!error.message?.startsWith('No se encontró texto legible')) throw error;
        recognizedPages.push('');
      }
    }
    return VisualFormats.extracted(recognizedPages.join('\n\n\f\n\n'),
      'TIFF → TXT. Se leyeron ' + pages + (pages === 1 ? ' página' : ' páginas') + ' por OCR. Revisá el texto reconocido.');
  };
})();
