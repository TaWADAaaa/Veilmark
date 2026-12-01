(() => {
  'use strict';
  const idPattern = /^[A-F0-9]{16}$/;
  const envelopePattern = /^[A-Za-z0-9_-]{1,750000}$/;
  const guidePrefix = 'PX_TRANSLATION_GUIDE_V1 ';
  const empty = [1, 0, 0, 1, 0, 0];
  const black = [0, 0, 0];
  const placeholder = /^(?:~[A-Z]{1,2}[1-9]\d*~|\[[\p{Lu}/]+ [A-Z]{1,2}[1-9]\d*\])$/u;
  const limit = (value, min, max) => Math.max(min, Math.min(max, value));
  const namePrefix = 'ANONYMIZER1:';
  const pdfType = 'application/pdf';
  const rangeChunkSize = 256 * 1024;
  const singleRangeLimit = 48 * 1024 * 1024;
  const activeRangeLimit = 192 * 1024 * 1024;
  const rasterCreator = 'Veilmark PDF raster layout 1';
  const rasterBytesLimit = 96 * 1024 * 1024;
  const textPaintOps=types=>new Set([types.showText,types.showSpacedText,types.nextLineShowText,types.nextLineSetSpacingShowText].filter(Number.isInteger));

  function jobDetails(info) {
    const keywords = typeof info?.Keywords === 'string' ? info.Keywords : '';
    if (keywords.length > 800000) return {};
    const match = keywords.match(/(?:^|[\s,;])ANONYMIZER1:([A-F0-9]{16})(?::([A-Za-z0-9_-]{1,750000}))?(?=$|[\s,;])/);
    return match ? {jobId: match[1], envelope: match[2]} : {};
  }

  function color(args) {
    const values = typeof args?.[0] === 'string' ? args[0].match(/^#([0-9a-f]{6})$/i)
      : (args?.length === 1 && typeof args[0] === 'object' ? args[0] : args);
    if (typeof args?.[0] === 'string') {
      if (!values) return black;
      return [0, 2, 4].map((i) => parseInt(values[1].slice(i, i + 2), 16) / 255);
    }
    if (!values?.length) return black;
    if (values.length === 1) return [values[0], values[0], values[0]].map((v) => limit(v, 0, 1));
    const scale = values.some((value) => value > 1) ? 255 : 1;
    return Array.from(values).slice(0, 3).map((value) => limit(value / scale, 0, 1));
  }

  const cleanGlyphs = (text) => text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');

  function styleFrom(font, style = {}) {
    const name = [font?.name, font?.fallbackName, font?.cssFontInfo?.fontFamily, style.fontFamily].filter(Boolean).join(' ');
    const mono = /courier|consolas|monospace|menlo|liberation mono/i.test(name);
    const serif = !mono && (/times|garamond|cambria|roman|georgia|bookman|minion|\bserif\b/i.test(name) &&
      !/arial|helvetica|calibri|sans-serif/i.test(name));
    return {
      family: mono ? 'Courier' : serif ? 'Times' : 'Helvetica',
      bold: Boolean(font?.bold || font?.black || /bold|heavy|black|demi|semibold/i.test(name) || Number(font?.cssFontInfo?.fontWeight) >= 600),
      italic: Boolean(font?.italic || font?.cssFontInfo?.italicAngle || /italic|oblique/i.test(name)),
    };
  }

  function fontMetadata(page, fontName) {
    try { return page.commonObjs.has(fontName) ? page.commonObjs.get(fontName) : null; }
    catch { return null; }
  }

  function rectanglePath(packed, matrix, lineWidth) {
    if ((!Array.isArray(packed) && !ArrayBuffer.isView(packed)) || packed.length > 26) return null;
    const points = [];
    let closed = false;
    for (let index = 0; index < packed.length;) {
      const command = packed[index++];
      if (command === 4) {
        if (index !== packed.length) return null;
        closed = true;
      } else if ((command === 0 && points.length === 0) || command === 1) {
        const x = packed[index++];
        const y = packed[index++];
        points.push([matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]);
      } else return null;
    }
    if (points.length < 2 || points.some((point) => !point.every(Number.isFinite))) return null;
    const same = (a, b) => Math.abs(a - b) < 0.15;
    if (points.length === 5 && same(points[0][0], points[4][0]) && same(points[0][1], points[4][1])) {
      closed = true;
      points.pop();
    }
    const vertical = same(points[0][0], points[1][0]);
    const horizontal = same(points[0][1], points[1][1]);
    if (points.length === 2 && (vertical !== horizontal) && lineWidth > 0) {
      return {
        left: Math.min(points[0][0], points[1][0]) - (vertical ? lineWidth / 2 : 0),
        top: Math.min(points[0][1], points[1][1]) - (horizontal ? lineWidth / 2 : 0),
        right: Math.max(points[0][0], points[1][0]) + (vertical ? lineWidth / 2 : 0),
        bottom: Math.max(points[0][1], points[1][1]) + (horizontal ? lineWidth / 2 : 0),
        stroked: true,
      };
    }
    if (points.length !== 4 || !closed) return null;
    for (let i = 0; i < points.length; i++) {
      const next = points[(i + 1) % points.length];
      const edges = [same(points[i][0], next[0]), same(points[i][1], next[1])];
      if (edges[0] === edges[1] || edges[0] !== (i % 2 === (vertical ? 0 : 1))) return null;
    }
    return {
      left: Math.min(...points.map((point) => point[0])),
      top: Math.min(...points.map((point) => point[1])),
      right: Math.max(...points.map((point) => point[0])),
      bottom: Math.max(...points.map((point) => point[1])),
      stroked: false,
    };
  }

  function inspectOperators(pdfjs, operators, viewport) {
    const types = pdfjs.OPS;
    const cache = [];
    const rectangles = [];
    const intervals = [];
    const glyphChunks = [];
    const paintText=textPaintOps(types);
    let searchLength = 0;
    let imageCount=0;
    let lastImageOrder=-1;
    let otherPaint=false;
    let complex = false;
    let possibleHidden = false;
    let state = {fill: black, stroke: black, matrix: empty, fillOpacity: 1, strokeOpacity: 1, mode: 0, lineWidth: 1};
    for (let i = 0; i < operators.fnArray.length; i++) {
      const operation = operators.fnArray[i];
      const args = operators.argsArray[i];
      if (operation === types.save || operation === types.paintFormXObjectBegin) {
        cache.push({...state});
        if (operation === types.paintFormXObjectBegin && args?.[0]?.length === 6) {
          state.matrix = pdfjs.Util.transform(state.matrix, args[0]);
        }
      } else if (operation === types.restore || operation === types.paintFormXObjectEnd) {
        state = cache.pop() || state;
      } else if (operation === types.transform && args?.length === 6) {
        state.matrix = pdfjs.Util.transform(state.matrix, args);
      } else if (operation === types.setFillRGBColor || operation === types.setFillGray) {
        state.fill = color(args);
      } else if (operation === types.setStrokeRGBColor || operation === types.setStrokeGray) {
        state.stroke = color(args);
      } else if (operation === types.setLineWidth) {
        state.lineWidth = Math.abs(args?.[0]) || 1;
      } else if (operation === types.setTextRenderingMode) {
        state.mode = args?.[0] ?? 0;
      } else if (operation === types.setGState) {
        for (const [key, value] of args?.[0] || []) {
          if (key === 'ca') state.fillOpacity = value;
          else if (key === 'CA') state.strokeOpacity = value;
        }
      } else if (paintText.has(operation)) {
        const glyphs = args?.[0];
        if (!Array.isArray(glyphs)) continue;
        const value = cleanGlyphs(glyphs.map((glyph) => glyph?.unicode || '').join(''));
        if (!value) continue;
        const strokeOnly = (state.mode & 3) === 1;
        const invisible=(state.mode & 3) === 3 || (strokeOnly ? state.strokeOpacity <= 0.015 : state.fillOpacity <= 0.015);
        if (invisible) possibleHidden = true;
        intervals.push({start: searchLength, order: i, color: strokeOnly ? state.stroke : state.fill, invisible});
        glyphChunks.push(value);
        searchLength += value.length;
      } else if (operation === types.constructPath && rectangles.length < 2400) {
        const [paint, paths] = args || [];
        const filled = paint === types.fill || paint === types.eoFill || paint === types.fillStroke || paint === types.eoFillStroke;
        const stroked = paint === types.stroke || paint === types.closeStroke || paint === types.fillStroke || paint === types.eoFillStroke;
        if (!filled && !stroked) continue;
        otherPaint=true;
        const matrix = pdfjs.Util.transform(viewport.transform, state.matrix);
        const lineWidth = state.lineWidth * Math.min(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3]));
        const candidate = rectanglePath(paths?.[0], matrix, Math.min(3, lineWidth));
        if (candidate && (filled ? state.fillOpacity > 0.05 : state.strokeOpacity > 0.05)) {
          rectangles.push({...candidate, order: i, color: filled ? state.fill : state.stroke,
            opacity: limit(filled ? state.fillOpacity : state.strokeOpacity, 0, 1),
            lineWidth: !filled && !candidate.stroked ? Math.min(3, lineWidth) : 0});
        } else if (!candidate) complex = true;
      } else if ([types.paintImageXObject, types.paintInlineImageXObject, types.paintImageXObjectRepeat,
        types.paintInlineImageXObjectGroup, types.paintImageMaskXObject, types.paintImageMaskXObjectGroup,
        types.paintImageMaskXObjectRepeat].includes(operation)) {
        imageCount++;
        lastImageOrder=i;
      } else if ([types.shadingFill,types.paintSolidColorImageMask,types.fill,types.eoFill,types.stroke,
        types.fillStroke,types.eoFillStroke,types.closeStroke,types.closeFillStroke,types.closeEOFillStroke].includes(operation)) {
        otherPaint=true;
      } else if (operation === types.beginMarkedContentProps && args?.[0] === 'OC') {
        possibleHidden = true;
      }
    }
    let position = 0;
    let interval = 0;
    const searchable = glyphChunks.join('');
    return {
      rectangles,images:imageCount>0,imageCount,lastImageOrder,otherPaint,complex,possibleHidden,
      match(text) {
        const value = cleanGlyphs(text);
        if (!value) return null;
        const found = searchable.indexOf(value, position);
        if (found < 0 || found - position > 96) return null;
        position = found + value.length;
        while (interval + 1 < intervals.length && intervals[interval + 1].start <= found) interval++;
        let through=interval;
        while (through+1<intervals.length&&intervals[through+1].start<position) through++;
        const part=intervals.slice(interval,through+1);
        return {...part[0], orders:part.map(item=>item.order), invisible:part.some(item=>item.invisible)};
      },
    };
  }

  function readItems(pdfjs, page, viewport, content, operators) {
    let guideRemoved = false;
    let spaceBefore = false;
    const runs = [];
    for (const item of content.items) {
      if (typeof item.str !== 'string' || !item.str.length) continue;
      if (!item.str.trim()) {
        spaceBefore = true;
        continue;
      }
      if (item.str.trimStart().startsWith(guidePrefix)) {
        guideRemoved = true;
        continue;
      }
      const match = operators.match(item.str);
      const matrix = pdfjs.Util.transform(viewport.transform, item.transform);
      const style = content.styles[item.fontName];
      const vertical=!!style?.vertical;
      const axisX=Math.hypot(matrix[0],matrix[1]), axisY=Math.hypot(matrix[2],matrix[3]);
      const size=(vertical?axisX:axisY)||Math.abs(item.height)||10;
      const width=Math.abs(vertical?item.height:item.width)*(viewport.scale||1);
      if (!matrix.every(Number.isFinite) || !Number.isFinite(width) || size > 2000) continue;
      const x = matrix[4];
      const y = viewport.height - matrix[5];
      // Out-of-view text would expose previously clipped material.
      if (x < -2 || y < -2 || x > viewport.width + 2 || y > viewport.height + 2) continue;
      const sourceAspect=(vertical?axisY:axisX)/size;
      const aspect=sourceAspect>=0.70&&sourceAspect<=1.42?sourceAspect:1;
      const angle=vertical?Math.atan2(matrix[3],-matrix[2]):Math.atan2(-matrix[1],matrix[0]);
      runs.push({text:item.str,x,y,width,size,angle,aspect,vertical,
        spaceBefore, font: styleFrom(fontMetadata(page, item.fontName), style),
        color:match?.color||black,order:match?.order??Infinity,orders:match?.orders||[],invisible:!!match?.invisible});
      spaceBefore = false;
    }
    return {runs, guideRemoved};
  }

  function intersectsCoveredText(rectangles, runs, height) {
    const opaque = rectangles.filter((shape) => !shape.lineWidth && shape.opacity > 0.85 &&
      shape.bottom - shape.top > 5 && shape.right - shape.left > 8);
    return opaque.some((shape) => runs.some((run) => {
      if (run.order >= shape.order || Math.abs(run.angle) > 0.08 || !run.text.trim()) return false;
      const l = Math.max(shape.left, run.x);
      const r = Math.min(shape.right, run.x + run.width);
      const t = Math.max(shape.top, height - run.y - run.size * 0.75);
      const b = Math.min(shape.bottom, height - run.y - run.size * 0.03);
      return (r - l) > 3 && (b - t) > run.size * 0.45;
    }));
  }

  function safeGraphics(rectangles, width, height) {
    const inBounds = rectangles.filter((shape) => shape.left >= -2 && shape.top >= -2 &&
      shape.right <= width + 2 && shape.bottom <= height + 2);
    const horizontal = inBounds.filter((r) => r.right - r.left >= 18 && r.bottom - r.top <= 4 && !r.lineWidth);
    const vertical = inBounds.filter((r) => r.bottom - r.top >= 12 && r.right - r.left <= 4 && !r.lineWidth);
    const touches = (v, h) => v.left >= h.left - 2 && v.right <= h.right + 2 &&
      (Math.abs(v.top - h.top) <= 2 || Math.abs(v.bottom - h.bottom) <= 2 ||
        (v.top <= h.top + 2 && v.bottom >= h.bottom - 2));
    const tableVertical = vertical.filter((v) => horizontal.some((h) => touches(v, h)) ||
      (v.bottom - v.top >= 45 && v.right - v.left <= 3.2 && inBounds.some((r) =>
        r.right - r.left >= width * 0.25 && Math.abs(r.left - v.left) <= 2 &&
        Math.abs(r.top - v.top) <= 2 && Math.abs(r.bottom - v.bottom) <= 2)));
    const tableHorizontal = horizontal.filter((h) => h.right - h.left >= width * 0.28 ||
      tableVertical.some((v) => touches(v, h)));
    const panels = inBounds.filter((r) => r.right - r.left >= 28 && r.bottom - r.top >= 13 &&
      (r.right - r.left) * (r.bottom - r.top) < width * height * 0.86 &&
      (r.color.some((component) => component < 0.99) || r.lineWidth > 0));
    return inBounds.filter((shape) => tableVertical.includes(shape) || tableHorizontal.includes(shape) || panels.includes(shape));
  }

  function sameLine(first, second) {
    if (Math.abs(first.angle - second.angle) > 0.035) return false;
    const cross = -(second.x - first.x) * Math.sin(first.angle) + (second.y - first.y) * Math.cos(first.angle);
    return Math.abs(cross) <= Math.max(1.8, Math.min(first.size, second.size) * 0.30);
  }

  function project(origin, point) {
    return (point.x - origin.x) * Math.cos(origin.angle) + (point.y - origin.y) * Math.sin(origin.angle);
  }

  function verticalRules(graphics) {
    return graphics.filter((shape) => !shape.lineWidth && shape.right - shape.left <= 4 &&
      shape.bottom - shape.top >= 12);
  }

  function flow(runs, graphics, height) {
    const rules = verticalRules(graphics);
    let text = '';
    let last;
    let group = 0;
    for (const run of runs) {
      if (last) {
        const distance = project(last, run);
        const spacing = distance - last.width;
        const y = height - run.y - run.size * 0.3;
        const columnRule = Math.abs(run.angle) < 0.035 && rules.some((rule) =>
          y >= rule.top - 1 && y <= rule.bottom + 1 && rule.left >= last.x + last.width - 0.6 && rule.right <= run.x + 0.6);
        if (!sameLine(last, run) || distance < -2) {
          text += '\n';
          group++;
        } else if (spacing > Math.max(11, last.size * 1.18) || columnRule) {
          text += '\t';
          group++;
        } else if ((run.spaceBefore || spacing > Math.max(0.75, last.size * 0.13)) &&
            !/\s$/.test(text) && !/^\s/.test(run.text)) text += ' ';
      }
      run.start = text.length;
      text += run.text;
      run.end = text.length;
      run.group = group;
      last = run;
    }
    return text;
  }

  async function pageCanvas(page, view, pdfjs) {
    const scale = Math.min(2.5, Math.sqrt(8_500_000 / (view.width * view.height)));
    const viewport = page.getViewport({scale});
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({canvas,canvasContext:canvas.getContext('2d',{alpha:false}),viewport,
      annotationMode:pdfjs.AnnotationMode.ENABLE,recordOperations:true}).promise;
    return {canvas,scale};
  }

  function boxForRun(run, view, recorded) {
    const sin=Math.sin(run.angle), cos=Math.cos(run.angle);
    const advance=Math.max(run.width,run.size*0.56);
    const corners=[[-0.3,-0.39],[-0.3,1.03],[advance/run.size+0.15,-0.39],[advance/run.size+0.15,1.03]]
      .map(([x,y])=>[run.x+run.size*(x*cos-y*sin),view.height-run.y-run.size*(x*sin+y*cos)]);
    const approximate={left:Math.min(...corners.map(p=>p[0])),top:Math.min(...corners.map(p=>p[1])),
      right:Math.max(...corners.map(p=>p[0])),bottom:Math.max(...corners.map(p=>p[1]))};
    // Overlapping glyphs, stroked outlines and unusual transforms can extend outside the estimated font box.
    if (recorded&&run.orders?.length) {
      const measured={left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
      for (const i of run.orders) {
        if (i>=recorded.length||recorded.isEmpty(i)) continue;
        measured.left=Math.min(measured.left,recorded.minX(i)*view.width);
        measured.top=Math.min(measured.top,recorded.minY(i)*view.height);
        measured.right=Math.max(measured.right,recorded.maxX(i)*view.width);
        measured.bottom=Math.max(measured.bottom,recorded.maxY(i)*view.height);
      }
      if (Number.isFinite(measured.left)&&intersect(measured,approximate)>0) return measured;
    }
    return approximate;
  }

  function intersect(a,b) {
    return Math.max(0,Math.min(a.right,b.right)-Math.max(a.left,b.left))*
      Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top));
  }

  async function rasterVisibleRuns(page,raster,runs,graphics,operatorList,pdfjs) {
    const candidates=runs.filter(run=>!run.invisible&&run.orders?.length&&run.order>graphics.lastImageOrder);
    if (!candidates.length) return [];
    const {canvas,scale}=raster;
    const backdrop=document.createElement('canvas');
    backdrop.width=canvas.width;backdrop.height=canvas.height;
    const paint=backdrop.getContext('2d',{alpha:false,willReadFrequently:true});
    const current=canvas.getContext('2d');
    const textOps=textPaintOps(pdfjs.OPS);
    try {
      await page.render({canvas:backdrop,canvasContext:paint,viewport:page.getViewport({scale}),
        annotationMode:pdfjs.AnnotationMode.ENABLE,
        operationsFilter:order=>!textOps.has(operatorList.fnArray[order])}).promise;
      return candidates.filter(run=>{
        const {left,top,right,bottom}=run.box;
        const x0=limit(Math.floor(left*scale),0,canvas.width),y0=limit(Math.floor(top*scale),0,canvas.height);
        const width=limit(Math.ceil(right*scale),0,canvas.width)-x0;
        const height=limit(Math.ceil(bottom*scale),0,canvas.height)-y0;
        if(width<=0||height<=0)return false;
        const area=(right-left)*(bottom-top);
        // An unrelated ink run in the same spot cannot verify this run's visibility.
        if(candidates.some(other=>other!==run&&intersect(run.box,other.box)>area*0.45))return false;
        const a=current.getImageData(x0,y0,width,height).data;
        const b=paint.getImageData(x0,y0,width,height).data;
        let visible=0;
        const minimum=Math.max(2,Math.ceil(width*height*0.008));
        for(let i=0;i<a.length;i+=4){
          if(Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+1]-b[i+1]),Math.abs(a[i+2]-b[i+2]))>26&&++visible>=minimum)return true;
        }
        return false;
      });
    } finally {
      backdrop.width=backdrop.height=0;
    }
  }

  async function ocrPage(raster, view, worker, native = []) {
    const {canvas,scale}=raster;
    const {data}=await worker.recognize(canvas,{}, {text:true,blocks:true});
    const lines=(data.blocks||[]).flatMap(block=>(block.paragraphs||[]).flatMap(paragraph=>paragraph.lines||[]));
    const font={family:'Helvetica',bold:false,italic:false};
    const fromBox=box=>({left:box.x0/scale,top:box.y0/scale,right:box.x1/scale,bottom:box.y1/scale});
    function item(text,box) {
      const height=box.bottom-box.top;
      return {text,x:box.left,y:view.height-box.bottom+height*0.08,width:box.right-box.left,
        size:limit(height*1.08,4,48),angle:0,aspect:1,font,color:black,box};
    }
    function nativeCovers(box) {
      const area=(box.right-box.left)*(box.bottom-box.top);
      return native.some(run=>intersect(box,run.box)>=area*0.55);
    }
    if (lines.length) return lines.flatMap(({text,bbox,words})=>{
      if (!bbox||!text?.trim()) return [];
      if (!native.length) return [item(text.trim(),fromBox(bbox))];
      if (!words?.length) return nativeCovers(fromBox(bbox))?[]:[item(text.trim(),fromBox(bbox))];
      const out=[];
      let chunk=[];
      function close() {
        if (!chunk.length) return;
        out.push(item(chunk.map(row=>row.text).join(' '),{
          left:Math.min(...chunk.map(row=>row.box.left)),top:Math.min(...chunk.map(row=>row.box.top)),
          right:Math.max(...chunk.map(row=>row.box.right)),bottom:Math.max(...chunk.map(row=>row.box.bottom))
        }));
        chunk=[];
      }
      for (const word of words) {
        if (!word.bbox||!word.text?.trim()) continue;
        const box=fromBox(word.bbox);
        if (nativeCovers(box)) close();
        else chunk.push({text:word.text.trim(),box});
      }
      close();
      return out;
    });
    if (native.length) return [];
    const plain=(data.text||'').trim().split(/\r?\n/).filter(Boolean);
    const size=Math.min(11,(view.height-40)/Math.max(plain.length,4)/1.4);
    return plain.map((text,index)=>({text,x:24,y:view.height-24-index*size*1.4,size,
      width:Math.min(view.width-48,text.length*size/2),angle:0,aspect:1,font,color:black}));
  }

  function fontName(style) {
    const {family, bold, italic} = style;
    if (family === 'Times') return 'Times-' + (bold && italic ? 'BoldItalic' : bold ? 'Bold' : italic ? 'Italic' : 'Roman');
    return family + (bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : '');
  }

  function missingGlyph(text, characters) {
    for (const glyph of text) {
      const code = glyph.codePointAt(0);
      if (!characters.has(code)) return code;
    }
    return undefined;
  }

  function fontAsset(name) {
    const source = document.getElementById('asset-' + name);
    if (!source) return null;
    const bytes = Uint8Array.from(atob(source.textContent.trim()), (char) => char.charCodeAt(0));
    return source.dataset.gz === '1' ? fflate.gunzipSync(bytes) : bytes;
  }

  let fontkitLoad;
  async function embedUnicodeFont(pdf) {
    if (!globalThis.fontkit && !fontkitLoad) {
      const source = fontAsset('native-pdf-fontkit');
      if (source) {
        const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        fontkitLoad = import(url).finally(() => URL.revokeObjectURL(url));
      }
    }
    if (fontkitLoad) await fontkitLoad;
    const fontBytes = fontAsset('native-pdf-unicode');
    if (!fontBytes || typeof globalThis.fontkit?.create !== 'function') {
      throw new Error('El PDF requiere una fuente Unicode que esta copia del programa no incluye.');
    }
    pdf.registerFontkit(globalThis.fontkit);
    const font = await pdf.embedFont(fontBytes, {subset: true});
    return {font, characters: new Set(font.getCharacterSet())};
  }

  function checkedEdits(edits, text) {
    let end = 0;
    for (const edit of edits) {
      if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end) || edit.start < end ||
          edit.start === edit.end || edit.end > text.length || edit.end < edit.start || typeof edit.value !== 'string') {
        throw new Error('Una sustitución no coincide con el texto del PDF.');
      }
      end = edit.end;
    }
  }

  function measuredPageAdvance(page,origin) {
    const x=Math.cos(origin.angle),y=Math.sin(origin.angle);
    const along=(value,component,maximum)=>component>0.001?(maximum-value)/component:component<-.001?-value/component:Infinity;
    return Math.max(1,Math.min(along(origin.x,x,page.width),along(origin.y,y,page.height)));
  }

  function groupSpace(original, advance) {
    const groups = new Map();
    const rules = verticalRules(original.graphics);
    let rightmost = 0;
    for (const run of original.runs) {
      if (!groups.has(run.group)) groups.set(run.group, {first: run, shift: 0, items: [], end: 0, originalEnd: 0});
      const group = groups.get(run.group);
      group.originalEnd = Math.max(group.originalEnd, project(group.first, run) + advance(run));
      if (Math.abs(run.angle) < 0.035) rightmost = Math.max(rightmost, run.x + advance(run));
    }
    const ordered = Array.from(groups.values());
    for (const [index, group] of ordered.entries()) {
      const {first, originalEnd} = group;
      const available=measuredPageAdvance(original,first);
      if (Math.abs(first.angle) > 0.035) {
        group.limit = Math.max(1,Math.min(available,originalEnd));
        continue;
      }
      const baseline = original.height - first.y - first.size * 0.3;
      const sourceRight = first.x + originalEnd;
      let boundary = Math.min(original.width - 10, Math.max(rightmost + 4, sourceRight));
      for (const rule of rules) {
        if (rule.left >= sourceRight - 1 && rule.left > first.x + 3 &&
            baseline >= rule.top - 1 && baseline <= rule.bottom + 1) boundary = Math.min(boundary, rule.left - 2);
      }
      const next = ordered[index + 1]?.first;
      if (next && sameLine(first, next) && next.x >= sourceRight - 1) boundary = Math.min(boundary, next.x - 3);
      group.limit = Math.max(1,Math.min(available,Math.max(originalEnd,boundary-first.x)));
    }
    return groups;
  }

  async function captureRaster(raster) {
    const blob=await new Promise(resolve=>raster.canvas.toBlob(resolve,'image/png'));
    if (!blob) throw new Error('No se pudo copiar la apariencia de una página PDF.');
    const data=new Uint8Array(await blob.arrayBuffer());
    const parts=[];
    for (let at=0;at<data.length;at+=8192) parts.push(String.fromCharCode(...data.subarray(at,at+8192)));
    return {png:btoa(parts.join('')),size:data.length,scale:raster.scale,width:raster.canvas.width,height:raster.canvas.height};
  }

  const unpackRaster=base64=>Uint8Array.from(atob(base64),char=>char.charCodeAt(0));
  function sampledColor(context, x0, y0, x1, y1, width, height) {
    const samples=[];
    const pick=(x,y)=>{
      if (x<0||y<0||x>=width||y>=height) return;
      const data=context.getImageData(x,y,1,1).data;
      samples.push([data[0],data[1],data[2]]);
    };
    for (const part of [0.10,0.28,0.5,0.72,0.90]) {
      const x=Math.floor(x0+(x1-x0)*part);
      const y=Math.floor(y0+(y1-y0)*part);
      pick(x,y0-2);pick(x,y1+1);pick(x0-2,y);pick(x1+1,y);
    }
    if (!samples.length) return '#fff';
    const colors=[0,1,2].map(index=>samples.map(color=>color[index]).sort((a,b)=>a-b)[Math.floor(samples.length/2)]);
    return 'rgb('+colors.join(',')+')';
  }

  async function sanitizedRaster(model, redraw) {
    const raw=model.raster, source=unpackRaster(raw.png);
    if (!redraw.size) return source;
    const bitmap=await createImageBitmap(new Blob([source],{type:'image/png'}));
    const canvas=document.createElement('canvas');
    canvas.width=raw.width;canvas.height=raw.height;
    const context=canvas.getContext('2d',{alpha:false,willReadFrequently:true});
    try {
      context.drawImage(bitmap,0,0);
      const boxes=[];
      for (const run of model.runs) {
        if(!redraw.has(run.group)) continue;
        const box=run.box, pad=0.9;
        const x0=limit(Math.floor((box.left-pad)*raw.scale),0,canvas.width);
        const y0=limit(Math.floor((box.top-pad)*raw.scale),0,canvas.height);
        const x1=limit(Math.ceil((box.right+pad)*raw.scale),0,canvas.width);
        const y1=limit(Math.ceil((box.bottom+pad)*raw.scale),0,canvas.height);
        if (x1<=x0||y1<=y0) continue;
        boxes.push({x0,y0,x1,y1,color:sampledColor(context,x0,y0,x1,y1,canvas.width,canvas.height)});
      }
      if (!boxes.length) throw new Error('No se pudo ubicar en la página el texto que hay que proteger.');
      // Remove the actual pixels before encoding. The original page image is never written into the exported PDF.
      for (const {x0,y0,x1,y1,color} of boxes) {
        context.fillStyle=color;
        context.fillRect(x0,y0,x1-x0,y1-y0);
      }
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
      if(!blob)throw new Error('No se pudo guardar una página PDF protegida.');
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      bitmap.close();
      canvas.width=canvas.height=0;
    }
  }

  async function buildPdf(pages, edits, {jobId, envelope, instruction} = {}) {
    const {PDFDocument, rgb, pushGraphicsState, popGraphicsState, concatTransformationMatrix} = globalThis.PDFLib;
    const document = await PDFDocument.create({updateMetadata: false});
    document.setProducer('Anonymizer');
    if (pages.some(page=>page.raster)) document.setCreator(rasterCreator);
    if (idPattern.test(jobId || '')) {
      const embeddedEnvelope = envelopePattern.test(envelope || '') ? ':' + envelope : '';
      document.setKeywords([namePrefix + jobId + embeddedEnvelope]);
    }
    if (instruction) document.setSubject(guidePrefix + instruction.replace(/[\r\n]+/g, ' ').slice(0, 4000));
    const cache = new Map();
    const getStandard = (key) => {
      if (!cache.has(key)) cache.set(key, document.embedStandardFont(key));
      return cache.get(key);
    };
    const standardCharacters = new Set(getStandard('Helvetica').getCharacterSet());
    // PDF lines are positioned geometrically. Interpret extracted line/table separators as layout.
    const inlineValue = (value) => value.replace(/[\r\n\t\f]+/g, ' ');
    const needsUnicode = (value) => missingGlyph(inlineValue(value), standardCharacters) !== undefined;
    const unicode = pages.some((page) => page.runs.some((run) => needsUnicode(run.text))) ||
      edits.some((page) => page?.some((edit) => typeof edit.value === 'string' && needsUnicode(edit.value)))
      ? await embedUnicodeFont(document) : null;
    const getFont = (run, text, forMeasurement = false) => {
      const unsupported = missingGlyph(text, standardCharacters);
      if (unsupported === undefined) return getStandard(fontName(run.font));
      const code = unicode ? missingGlyph(text, unicode.characters) : unsupported;
      if (code === undefined) return unicode.font;
      if (forMeasurement) return null;
      const character = code.toString(16).toUpperCase().padStart(4, '0');
      throw new Error('La fuente disponible no admite un carácter del PDF (U+' + character + '). Guardalo en un formato de texto para conservarlo.');
    };
    const metrics=new WeakMap();
    const geometry=run=>{
      if (metrics.has(run))return metrics.get(run);
      const font = getFont(run, run.text, true);
      const whole=font?.widthOfTextAtSize(run.text,run.size)||Math.max(1,run.text.length*run.size*0.51);
      const ratio=run.width/whole;
      const aspect=run.aspect||1;
      const scale=ratio>=0.70&&ratio<=1.42&&Math.abs(ratio-aspect)<=0.26?ratio:aspect;
      const info={font,advance:whole*scale,scale};
      metrics.set(run,info);return info;
    };
    const leading = (run, relativeEnd) => {
      if (relativeEnd === 0) return 0;
      const {font,advance,scale}=geometry(run);
      if (relativeEnd >= run.text.length) return advance;
      return font?font.widthOfTextAtSize(run.text.slice(0,relativeEnd),run.size)*scale:
        advance*relativeEnd/run.text.length;
    };
    for (const [index, original] of pages.entries()) {
      const page = document.addPage([original.width, original.height]);
      const changes = edits[index] || [];
      checkedEdits(changes, original.text);
      const redraw=new Set();
      let activeEdit=0;
      for (const run of original.runs) {
        while(activeEdit<changes.length&&changes[activeEdit].end<=run.start)activeEdit++;
        if(changes[activeEdit]?.start<run.end)redraw.add(run.group);
      }
      const raster=original.raster&&original.runs.every(run=>run.box);
      if (raster) {
        const resource=await document.embedPng(await sanitizedRaster(original,redraw));
        page.drawImage(resource,{x:0,y:original.height-original.raster.height/original.raster.scale,
          width:original.raster.width/original.raster.scale,height:original.raster.height/original.raster.scale});
      }
      for (const shape of raster?[]:original.graphics) {
        const tone = rgb(...shape.color);
        const style = shape.lineWidth > 0 ? {borderWidth: shape.lineWidth, borderColor: tone, borderOpacity: shape.opacity}
          : {color: tone, opacity: shape.opacity};
        page.drawRectangle({x: shape.left, y: original.height - shape.bottom, width: shape.right - shape.left,
          height: shape.bottom - shape.top, ...style});
      }
      const groups = groupSpace(original,run=>geometry(run).advance);
      const alreadyPlaced = new Set();
      const shifted = new Set();
      const schedule = (run, text, offset, width) => {
        if (!text.trim()) return;
        const group = groups.get(run.group);
        const moved = offset + group.shift;
        group.items.push({run, text, offset: moved, width});
        group.end = Math.max(group.end, project(group.first, run) + moved + width);
      };
      let firstEdit = 0;
      for (const [runIndex, run] of original.runs.entries()) {
        let cursor = run.start;
        while (firstEdit < changes.length && changes[firstEdit].end <= run.start) firstEdit++;
        const unchanged = (from, through) => {
          if (through <= from) return;
          const offset = leading(run, from - run.start);
          schedule(run, run.text.slice(from - run.start, through - run.start), offset, leading(run, through - run.start) - offset);
        };
        for (let i = firstEdit; i < changes.length && changes[i].start < run.end; i++) {
          const {start, end} = changes[i];
          const value = inlineValue(changes[i].value);
          const from = Math.max(start, run.start);
          unchanged(cursor, from);
          const segment = i + '/' + run.group;
          if (!shifted.has(segment)) {
            shifted.add(segment);
            const offset = leading(run, from - run.start);
            let last = run;
            for (let n = runIndex + 1; n < original.runs.length && original.runs[n].start < end && original.runs[n].group === run.group; n++) {
              last = original.runs[n];
            }
            const reserved = Math.max(0, project(run, last) + leading(last, Math.min(end, last.end) - last.start) - offset);
            const natural = alreadyPlaced.has(i) ? 0 : getFont(run, value).widthOfTextAtSize(value, run.size);
            const width = alreadyPlaced.has(i) ? 0 : placeholder.test(value) ? natural * 0.98 : natural;
            if(!alreadyPlaced.has(i))schedule(run, value, offset, width);
            groups.get(run.group).shift += width - reserved;
            alreadyPlaced.add(i);
          }
          cursor = Math.min(end, run.end);
        }
        unchanged(cursor, run.end);
      }
      if (alreadyPlaced.size !== changes.length) throw new Error('Una selección del PDF abarca solo espacios entre elementos.');
      for (const [groupId,group] of groups) {
        const fit=group.end>group.limit&&group.limit>0?group.limit/group.end:1;
        const visible=!raster||redraw.has(groupId);
        for (const {run, text, offset, width} of group.items) {
          const font=getFont(run,text,!visible);
          if (!font) continue;
          const measured = font.widthOfTextAtSize(text, run.size);
          if (!measured) continue;
          const aspect=width>0.08?limit(width/measured,0.70,1.42):1;
          const scale=aspect*fit;
          const along = project(group.first, run) + offset;
          const moved = offset + along * (fit - 1);
          const cos = Math.cos(run.angle);
          const sin = Math.sin(run.angle);
          page.pushOperators(pushGraphicsState(), concatTransformationMatrix(scale*cos,scale*sin,-fit*sin,fit*cos,
            run.x + cos * moved, run.y + sin * moved));
          page.drawText(text,{font,x:0,y:0,size:run.size,color:rgb(...run.color),opacity:visible?1:0});
          page.pushOperators(popGraphicsState());
        }
      }
    }
    const bytes = await document.save({useObjectStreams: false});
    return new Blob([bytes], {type: pdfType});
  }

  async function inputTransport(pdfjs, file, fail) {
    if (file.size <= 32 * 1024 * 1024) return {data: new Uint8Array(await file.arrayBuffer())};
    const initial = new Uint8Array(await file.slice(0, rangeChunkSize).arrayBuffer());
    class FileRanges extends pdfjs.PDFDataRangeTransport {
      #stopped = false;
      #ranges = new Set([0]);
      #working = initial.length;
      requestDataRange(begin, end) {
        if (this.#stopped) return;
        if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end > file.size ||
            end <= begin || end - begin > singleRangeLimit) {
          fail(new Error('El PDF requiere leer un objeto individual mayor a 48 MB o un intervalo inválido.'));
          return;
        }
        for (let offset = begin; offset < end; offset += rangeChunkSize) {
          if (this.#ranges.has(offset)) continue;
          this.#ranges.add(offset);
          this.#working += Math.min(rangeChunkSize, end - offset);
        }
        if (this.#working > activeRangeLimit) {
          fail(new Error('El PDF supera el límite de 192 MB de contenido activo.'));
          return;
        }
        file.slice(begin, end).arrayBuffer().then((chunk) => {
          if (!this.#stopped) this.onDataRange(begin, new Uint8Array(chunk));
        }).catch(() => {
          if (!this.#stopped) fail(new Error('No se pudo leer una parte del archivo PDF.'));
        });
      }
      abort() { this.#stopped = true; }
    }
    return {range: new FileRanges(file.size, initial, true), rangeChunkSize, disableAutoFetch: true, disableStream: true};
  }

  globalThis.openNativePdf = async function openNativePdf(file, progress = () => {}, checkpoint) {
    if (file.size > 10_000_000_000) throw new Error('El PDF supera el límite de 10 GB.');
    const api = globalThis.VisualFormats;
    const pdfjs = await api.pdfEngine();
    const failure = Promise.withResolvers();
    const input = await inputTransport(pdfjs, file, failure.reject);
    const guard = input.range ? (operation) => Promise.race([operation, failure.promise]) : (operation) => operation;
    const task = pdfjs.getDocument({...input, isEvalSupported: false,
      useSystemFonts: true, useWasm: false, useWorkerFetch: false, enableXfa: false, maxImageSize: 24000000});
    let worker;
    try {
      const source = await guard(task.promise);
      const cachePrefix=checkpoint?.job.id+'/pdf3/'+source.fingerprints.join('-')+'/'+file.size+'-'+file.lastModified+'/';
      const metadata = await guard(source.getMetadata().catch(() => ({})));
      const job = jobDetails(metadata.info);
      const possibleLocalLayout=!checkpoint&&metadata.info?.Creator===rasterCreator&&job.jobId&&job.envelope&&globalThis.Vault;
      const localLayout=possibleLocalLayout?await Vault.get('jobs',job.jobId).catch(()=>null):null;
      const trustedLayer=Boolean(localLayout?.envelope&&localLayout.envelope===job.envelope);
      const pages = [];
      let ocrPages = 0;
      let textOnlyPages = 0;
      let positionedRuns = 0;
      let rasterBytes=0;
      for (let index = 1; index <= source.numPages; index++) {
        if(checkpoint?.signal?.aborted)throw new DOMException('Proceso interrumpido.','AbortError');
        progress('Leyendo página ' + index + ' de ' + source.numPages + '…',(index-1)/source.numPages);
        if(checkpoint){
          const entry=await Vault.get('pieces',cachePrefix+index);
          if(entry){
            const saved=await Vault.unseal(checkpoint.job,entry.envelope);pages.push(saved.page);
            positionedRuns+=saved.page.runs.length+saved.page.graphics.length+25;
            if(positionedRuns>220000)throw new Error('El PDF supera la memoria disponible para reconstruir las páginas.');
            rasterBytes+=saved.page.raster?.size||0;
            if(rasterBytes>rasterBytesLimit)throw new Error('Las páginas del PDF superan la memoria disponible para conservar su apariencia.');
            if(!saved.page.raster)textOnlyPages++;
            if(saved.ocr)ocrPages++;
            continue;
          }
        }
        const previousOcr=ocrPages;
        const page = await guard(source.getPage(index));
        const view = page.getViewport({scale: 1});
        if (view.width < 1 || view.height < 1 || view.width > 16000 || view.height > 16000) {
          throw new Error('Una página del PDF tiene dimensiones fuera del intervalo admitido.');
        }
        const [content, operatorList, annotations] = await guard(Promise.all([page.getTextContent(), page.getOperatorList(),
          page.getAnnotations({intent: 'display'}).catch(() => [])]));
        if (content.items.length > 18000 || operatorList.fnArray.length > 280000) {
          throw new Error('Una página del PDF supera el límite de elementos que se pueden reconstruir.');
        }
        const graphics = inspectOperators(pdfjs, operatorList, view);
        let {runs}=readItems(pdfjs,page,view,content,graphics);
        const layouts=safeGraphics(graphics.rectangles,view.width,view.height);
        const raster=await guard(pageCanvas(page,view,pdfjs));
        let image;
        try {
          for (const run of runs) run.box=boxForRun(run,view,page.recordedBBoxes);
          const covered=!trustedLayer&&(intersectsCoveredText(graphics.rectangles,runs,view.height)||
            annotations.some(annotation=>annotation.subtype==='Redact'));
          const onlyVisibleImage=!trustedLayer&&(covered||graphics.possibleHidden);
          if (onlyVisibleImage || (!trustedLayer&&(graphics.images||graphics.complex||annotations.length))) {
            if (!worker) worker = await api.ocrEngine(progress);
            const composite=onlyVisibleImage&&!covered&&metadata.info?.Creator===rasterCreator&&graphics.imageCount===1&&
              !graphics.otherPaint&&!annotations.length;
            // The creator string limits this optimization. Every retained native run must also visibly modify the raster.
            const seed=onlyVisibleImage?(composite?await guard(rasterVisibleRuns(page,raster,runs,graphics,operatorList,pdfjs)):[]):runs;
            const additional=await guard(ocrPage(raster,view,worker,seed));
            runs=additional.length?[...seed,...additional].sort((a,b)=>b.y-a.y||a.x-b.x):seed;
            ocrPages++;
          }
          if (runs.every(run=>run.box)) {
            image=await guard(captureRaster(raster));
            rasterBytes+=image.size;
            if(rasterBytes>rasterBytesLimit)throw new Error('Las páginas del PDF superan la memoria disponible para conservar su apariencia.');
          } else textOnlyPages++;
        } finally {
          raster.canvas.width=raster.canvas.height=0;
        }
        positionedRuns += runs.length + layouts.length + 25;
        if (positionedRuns > 220000) throw new Error('El PDF supera la memoria disponible para reconstruir las páginas.');
        const model={width:view.width,height:view.height,runs,graphics:layouts,raster:image,text:flow(runs,layouts,view.height)};
        pages.push(model);
        if(checkpoint)await Vault.put('pieces',{id:cachePrefix+index,envelope:await Vault.seal(checkpoint.job,{page:model,ocr:ocrPages>previousOcr})});
        page.cleanup();
      }
      if (!pages.some((page) => page.text.trim())) throw new Error('No se encontró texto legible en el PDF.');
      const notices=['Se conservan el tamaño de página, los gráficos y los sellos visibles fuera de las zonas protegidas. El PDF incluye una capa de texto seleccionable.'];
      if (textOnlyPages) notices.push('En '+textOnlyPages+' páginas sin ubicación precisa, se reconstruyó el texto sin copiar la imagen.');
      if (ocrPages) notices.push('Se usó OCR en '+ocrPages+(ocrPages===1?' página.':' páginas.')+' Revisá también el texto dentro de imágenes y sellos.');
      return {ext: 'pdf', blocks: pages.map((page) => page.text), notices, ...job,
        async save(edits, options) { return buildPdf(pages, edits, options); }};
    } catch (error) {
      if (error.name === 'PasswordException') throw new Error('Este PDF tiene contraseña. Abrí una copia desbloqueada.');
      throw error;
    } finally {
      if (worker) await worker.terminate();
      await task.destroy();
    }
  };
})();
