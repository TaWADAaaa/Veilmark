(() => {
  'use strict';
  const imageTypes = ['jpg','jpeg','png','webp','bmp','gif','avif','jfif','svg','tif','tiff','heic','heif'];
  const decodeAsset = id => Uint8Array.from(atob(document.getElementById('asset-' + id).textContent.trim()), c => c.charCodeAt(0));
  const assetUrl = id => URL.createObjectURL(new Blob([fflate.gunzipSync(decodeAsset(id))], {type:'text/javascript'}));
  let pdfLibrary;
  async function pdfEngine() {
    if (!pdfLibrary) {
      const url = assetUrl('pdf');
      try {
        pdfLibrary = await import(url);
        pdfLibrary.GlobalWorkerOptions.workerSrc = assetUrl('pdfworker');
      } finally { URL.revokeObjectURL(url); }
    }
    return pdfLibrary;
  }
  async function ocrEngine(progress) {
    const url = assetUrl('ocrworker');
    try {
      const languages = ['spa','eng'].map(code => ({code,data:decodeAsset(code)}));
      return await new Promise((resolve,reject)=>Tesseract.createWorker(languages, 1, {
        workerPath:url, workerBlobURL:false, cacheMethod:'none',
        errorHandler() { reject(new Error('El navegador no pudo iniciar el reconocimiento de texto. Probá con Chrome o Edge actualizado.')); },
        logger(event) {
          if (event.status === 'recognizing text') progress('Leyendo texto de la imagen · ' + Math.round(event.progress*100) + ' %');
        }
      }).then(resolve,reject));
    } finally { URL.revokeObjectURL(url); }
  }
  function extracted(text, note) {
    if (!text.trim()) throw new Error('No se encontró texto legible. Probá con una imagen más nítida o un documento con texto seleccionable.');
    return {ext:'txt',blocks:[text],notices:[note],async save(edits) {
      return new Blob([Resguardo.replaceRanges(text, edits[0])], {type:'text/plain;charset=utf-8'});
    }};
  }
  async function fromImage(file, progress) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    try {
      img.src = url;
      try { await img.decode(); } catch { throw new Error('Este navegador no puede leer la imagen. Exportala como PNG o JPEG.'); }
      const scale = Math.min(1, Math.sqrt(12_000_000 / (img.naturalWidth*img.naturalHeight)));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1,Math.round(img.naturalWidth*scale));
      canvas.height = Math.max(1,Math.round(img.naturalHeight*scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const worker = await ocrEngine(progress);
      try {
        const result = await worker.recognize(canvas);
        return extracted(result.data.text,'Imagen → TXT. Revisá el texto reconocido antes de traducir. Se exporta el texto de la imagen visible.');
      } finally { await worker.terminate(); }
    } finally { URL.revokeObjectURL(url); }
  }
  async function fromPdf(file, progress) {
    const pdfjs = await pdfEngine();
    const task = pdfjs.getDocument({ data:new Uint8Array(await file.arrayBuffer()), isEvalSupported:false, useSystemFonts:true, useWasm:false, useWorkerFetch:false });
    let worker;
    try {
      const pdf = await task.promise;
      const pages = [];
      let ocrPages = 0;
      for (let i = 1; i <= pdf.numPages; i++) {
        progress('Leyendo página ' + i + ' de ' + pdf.numPages + '…');
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const lines = [];
        let last;
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          if (last && !last.hasEOL && Math.abs(last.transform[5]-item.transform[5]) > Math.max(2,item.height*0.55)) lines.push('\n');
          else if (last && !last.hasEOL && !/\s$/.test(last.str) && item.transform[4] > last.transform[4]+last.width+0.6) lines.push(' ');
          lines.push(item.str);
          if (item.hasEOL) lines.push('\n');
          last = item;
        }
        let text = lines.join('').trim();
        if (!text || (text.length < 100 && (await page.getOperatorList()).fnArray.some(op =>
            op === pdfjs.OPS.paintImageXObject || op === pdfjs.OPS.paintInlineImageXObject))) {
          const base = page.getViewport({scale:1});
          const scale = Math.min(2.5, Math.sqrt(9_000_000/(base.width*base.height)));
          const viewport = page.getViewport({scale});
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          await page.render({canvas,canvasContext:canvas.getContext('2d'),viewport}).promise;
          if (!worker) worker = await ocrEngine(progress);
          const recognized = (await worker.recognize(canvas)).data.text.trim();
          if (recognized) text = recognized;
          canvas.width = canvas.height = 0;
          ocrPages++;
        }
        pages.push(text);
        page.cleanup();
      }
      return extracted(pages.join('\n\n\f\n\n'), 'PDF → TXT. Revisá el orden de lectura y el texto extraído.' + (ocrPages ? ' Se usó reconocimiento óptico en ' + ocrPages + (ocrPages === 1 ? ' página.' : ' páginas.') : ' Se exporta la capa de texto.'));
    } catch (error) {
      if (error.name === 'PasswordException') throw new Error('Este PDF tiene contraseña. Abrí una copia desbloqueada.');
      throw error;
    } finally { if (worker) await worker.terminate(); await task.destroy(); }
  }
  globalThis.VisualFormats = {imageTypes,fromImage,fromPdf,extracted,assetUrl,pdfEngine,ocrEngine};
})();
