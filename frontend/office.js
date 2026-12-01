(() => {
  'use strict';
  const base = 'http://schemas.openxmlformats.org';
  const packageRels = base + '/package/2006/relationships';
  const officeRels = base + '/officeDocument/2006/relationships';
  const spreadsheet = base + '/spreadsheetml/2006/main';
  const contentTypes = base + '/package/2006/content-types';
  const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const guideName = '_PX_Guia';
  const nativeTypeName = /^_VM_XLSX_(N|P|PCT|DATE|TIME|DATETIME|B|D|E)_([A-Z]{1,2}[1-9]\d{0,12})$/;
  const nativeTypes = new Set(['N','P','PCT','DATE','TIME','DATETIME','B','D','E']);
  const zip = () => globalThis.fflate;
  const each = (element, tag) => Array.from(element?.getElementsByTagNameNS('*', tag) || []);
  const children = (element, tag) => Array.from(element?.children || []).filter(child => child.localName === tag);
  const child = (element, tag) => children(element, tag)[0];
  const attr = (element, name) => element?.getAttribute(name) || '';
  const trueValue = value => ['1', 'true', 'on'].includes(value.toLowerCase());
  const text = (element, name) => child(element, name)?.textContent || '';
  const xmlText = value => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;');

  function openPackage(data, accept) {
    let size = 0, count = 0;
    return zip().unzipSync(data, { filter(entry) {
      if (++count > 25000) throw new Error('El archivo contiene demasiados componentes.');
      if (!accept(entry.name)) return false;
      size += entry.originalSize;
      if (size > 70_000_000) throw new Error('El archivo descomprimido es demasiado grande.');
      return true;
    }});
  }

  function xml(files, name) {
    const bytes = files[name];
    if (!bytes) return null;
    const source = zip().strFromU8(bytes);
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('El archivo contiene declaraciones XML incompatibles.');
    const result = new DOMParser().parseFromString(source, 'application/xml');
    if (result.documentElement.localName === 'parsererror' || each(result, 'parsererror').length) {
      throw new Error('El archivo contiene XML ilegible.');
    }
    return result.documentElement;
  }

  function paths(files, rels, source) {
    const result = new Map();
    for (const rel of children(xml(files, rels), 'Relationship')) {
      if (attr(rel, 'TargetMode').toLowerCase() === 'external') continue;
      const target = attr(rel, 'Target');
      if (!target || /[\\?#]/u.test(target)) continue;
      const location = new URL(target, 'https://package.invalid/' + source);
      if (location.origin !== 'https://package.invalid') continue;
      result.set(attr(rel, 'Id'), decodeURIComponent(location.pathname.slice(1)));
    }
    return result;
  }

  function relId(element) {
    return element.getAttributeNS(officeRels, 'id') ||
      element.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id');
  }

  function buildBlob(parts, type) {
    const encoded = Object.fromEntries(Object.entries(parts).map(([path, value]) => [path, zip().strToU8(declaration + value)]));
    return new Blob([zip().zipSync(encoded, {level: 5, mtime: new Date(2000, 0, 1)})], {type});
  }

  function patch(original, edits = []) {
    let position = 0;
    const result = [];
    for (const {start, end, value} of [...edits].sort((a, b) => a.start - b.start)) {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < position || end <= start || end > original.length) {
        throw new Error('La selección no coincide con el documento abierto.');
      }
      result.push(original.slice(position, start), value);
      position = end;
    }
    return result.join('') + original.slice(position);
  }

  function rels(entries) {
    return `<Relationships xmlns="${packageRels}">${entries.map(([type, target, id], index) =>
      `<Relationship Id="${id || 'rId' + (index + 1)}" Type="${officeRels}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
  }

  function content(entries) {
    return `<Types xmlns="${contentTypes}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${entries.map(([path, type]) =>
      `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('')}</Types>`;
  }

  function colNumber(letters) {
    return [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
  }

  function colName(number) {
    let value = '';
    for (let remaining = number; remaining > 0; remaining = Math.floor((remaining - 1) / 26)) {
      value = String.fromCharCode(65 + (remaining - 1) % 26) + value;
    }
    return value;
  }

  function readReference(value) {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
    if (!match) return null;
    const col = colNumber(match[1]), row = Number(match[2]);
    return col <= 16384 && row <= 1048576 ? {col, row} : null;
  }

  function xlsxString(element) {
    const decoded = children(element, 't').map(node => node.textContent).concat(
      children(element, 'r').map(run => text(run, 't'))
    ).join('');
    return decoded.replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  const xlsxText = value => xmlText(value.replace(/_x[\da-f]{4}_/gi, match => '_x005F_' + match.slice(1)));
  const numberPattern = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;
  const builtInDates = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  const timeFormats = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47, 55, 56]);
  const formatPattern = format => format.replace(/"[^"]*"|\\.|\[(?![hms]+\])[^\]]+\]/gi, '');

  function readDate(value, date1904, showDate, showTime) {
    const serial = Number(value);
    if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return value;
    const day = Math.floor(serial);
    const sinceEpoch = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31);
    const time = new Date(sinceEpoch + (day - (!date1904 && day > 59 ? 1 : 0)) * 86400000);
    const dateString = !date1904 && day === 60 ? '1900-02-29' : time.toISOString().slice(0, 10);
    const clock = new Date(Math.round((serial - day) * 86400) % 86400 * 1000).toISOString().slice(11, 19);
    return [showDate && dateString, showTime && clock].filter(Boolean).join(' ');
  }

  function readCell(cell, strings, format, date1904) {
    const type = attr(cell, 't'), value = text(cell, 'v');
    if (type === 's') return {text: /^\d+$/u.test(value) ? strings[Number(value)] || '' : ''};
    if (type === 'inlineStr') return {text: xlsxString(child(cell, 'is'))};
    if (type === 'b' && /^[01]$/.test(value)) return {text: value === '1' ? 'TRUE' : 'FALSE', raw: value, type: 'b'};
    if (type === 'd' && restoredCell(value,'D',date1904)) return {text:value,raw:value,type:'d'};
    if (type === 'e' && /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA)$/u.test(value)) return {text:value,raw:value,type:'e'};
    if (type !== 'n' && type !== '') return {text: value};
    if (!numberPattern.test(value)) return {text: value};
    const pattern = formatPattern(format?.code || '').split(';')[0];
    if (builtInDates.has(format?.id) || /[yd]|h+|s+/i.test(pattern)) {
      const showTime = timeFormats.has(format?.id) || format?.id === 22 || /[hs]/i.test(pattern);
      const showDate = (builtInDates.has(format?.id) && !timeFormats.has(format?.id)) || /[yd]/i.test(pattern);
      return {text: readDate(value, date1904, showDate, showTime), raw:value, type:'n',
        codec:showDate&&showTime?'DATETIME':showDate?'DATE':showTime?'TIME':'N'};
    }
    if (/^0{2,20}$/.test(pattern) && /^\d+$/.test(value)) return {text: value.padStart(pattern.length, '0'),raw:value,type:'n',codec:'P'};
    if (format?.id === 9 || format?.id === 10 || pattern.includes('%')) {
      const decimal = pattern.match(/\.([0#]+)/)?.[1].length ?? (format?.id === 10 ? 2 : 0);
      const number = Number(value) * 100;
      if (Number.isFinite(number)) return {text: number.toFixed(Math.min(decimal, 8)) + '%',raw:value,type:'n',codec:'PCT'};
    }
    return {text: value, raw: value, type: 'n'};
  }

  function inlineCell(reference, value, style = '') {
    if (value.length > 32767) throw new Error('Una celda supera el límite de 32.767 caracteres de Excel.');
    return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${xlsxText(value)}</t></is></c>`;
  }

  function refCodes(value) {
    return (globalThis.JobEngine?.references(value)||[]).map(match=>match.tag+(match.index+1));
  }

  function restoredCell(value, type, date1904) {
    if (type === 'N' && numberPattern.test(value) && Number.isFinite(Number(value)) && !/^[-+]?0\d/u.test(value)) return ['n',value];
    if (type === 'P' && /^\d{1,25}$/u.test(value)) return ['n',String(Number(value))];
    if (type === 'PCT' && value.endsWith('%') && numberPattern.test(value.slice(0,-1))) return ['n',String(Number(value.slice(0,-1))/100)];
    if (type === 'B' && /^(TRUE|FALSE)$/u.test(value)) return ['b',value==='TRUE'?'1':'0'];
    if (type === 'D' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)?$/u.test(value)) return ['d',value];
    if (!['DATE','TIME','DATETIME'].includes(type)) return null;
    const date=type==='TIME'?'':value.slice(0,10),time=type==='DATE'?'':value.slice(type==='TIME'?0:11);
    if(date&&!/^\d{4}-\d\d-\d\d$/u.test(date))return null;
    if(time&&!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/u.test(time))return null;
    if((type!=='TIME'&&!date)||(type!=='DATE'&&!time))return null;
    let whole=0;
    if(date){
      if(date==='1900-02-29'&&!date1904)whole=60;
      else{
        const timestamp=Date.parse(date+'T00:00:00Z');
        if(!Number.isFinite(timestamp)||new Date(timestamp).toISOString().slice(0,10)!==date)return null;
        whole=(timestamp-Date.UTC(date1904?1904:1899,date1904?0:11,date1904?1:31))/86400000;
        if(!date1904&&whole>=60)whole++;
        if(whole<0)return null;
      }
    }
    const [hours,minutes,seconds]=(time||'00:00:00').split(':').map(Number);
    return ['n',String(whole+(hours*3600+minutes*60+seconds)/86400)];
  }

  const safeSheetName = value => typeof value==='string'&&value.length>0&&value.length<=31&&
    !/[:\\/?*\[\]\u0000-\u001f]/u.test(value)&&!/^'|'$/u.test(value);
  function protectedSheetName(original, edits, i, used) {
    let name=patch(original,edits);
    if(edits?.length){
      name=name.replace(/\[([^\[\]]+) ([A-Z]{1,2}[1-9]\d*)\]/gu,'〔$1 $2〕');
      if(name.length>31)name=name.replace(/〔[^〔〕]+ ([A-Z]{1,2}[1-9]\d*)〕/gu,'〔$1〕');
    }
    if(!safeSheetName(name))throw new Error('El nombre editado de la hoja '+(i+1)+' no es válido en Excel. Revisá el nombre restaurado.');
    const key=name.toLocaleUpperCase();
    if(used.has(key))throw new Error('Hay dos hojas de Excel con el mismo nombre después de la edición.');
    used.add(key);
    return name;
  }

  const formulaFunctions = new Set(('ABS AND AVERAGE AVERAGEIF AVERAGEIFS CEILING COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS '+
    'DATE DAY FALSE FLOOR HOUR IF IFERROR IFNA INT ISBLANK ISERROR ISNUMBER LEFT LEN LOWER MAX MEDIAN MID MIN MINUTE MOD MONTH NOT OR '+
    'POWER PRODUCT PROPER REPT RIGHT ROUND ROUNDDOWN ROUNDUP SECOND SQRT SUBTOTAL SUM SUMIF SUMIFS SUMPRODUCT TRIM TRUE TRUNC UPPER VALUE YEAR').split(' '));
  const sheetKey = name => name.toLocaleUpperCase();
  function checkedFormula(value, names) {
    if (!value || value.length > 8192 || /[\r\n|@{}\[\]]/u.test(value) || /"[^"]+"/u.test(value)) return null;
    let unknownSheet=false;
    const prefix = /(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!/gu;
    const expression = value.replace(prefix,(_, quoted,bare) => {
      const renamed=names.get(sheetKey((quoted||bare).replace(/''/g,"'")));
      if(!renamed){unknownSheet=true;return '';}
      return "'"+renamed.replace(/'/g,"''")+"'!";
    });
    if(unknownSheet)return null;
    const stripped=value.replace(prefix,'').replace(/""/gu,'');
    for(let cursor=0;cursor<stripped.length;){
      const next=/^(\$?[A-Z]{1,3}\$?[1-9]\d{0,6})(?![\p{L}\p{N}_.(])/iu.exec(stripped.slice(cursor));
      if(next){
        if(!readReference(next[0].replace(/\$/g,'').toUpperCase()))return null;
        cursor+=next[0].length;continue;
      }
      const word=/^[A-Z_][A-Z0-9_.]*/iu.exec(stripped.slice(cursor));
      if(word){
        const upper=word[0].toUpperCase();
        const tail=stripped.slice(cursor+word[0].length);
        if(!formulaFunctions.has(upper)||(!['TRUE','FALSE'].includes(upper)&&!/^[ \t]*\(/u.test(tail)))return null;
        cursor+=word[0].length;continue;
      }
      const number=/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?/iu.exec(stripped.slice(cursor));
      if(number){
        if(/\d{7,}/u.test(number[0]))return null;
        cursor+=number[0].length;continue;
      }
      if(!/^[ \t+\-*/^%&=<>(),:]/u.test(stripped[cursor]))return null;
      cursor++;
    }
    return expression;
  }

  const styleTags = new Set(('numFmts numFmt fonts font b i u strike outline shadow condense extend sz color name family charset scheme vertAlign '+
    'fills fill patternFill fgColor bgColor gradientFill stop borders border left right top bottom diagonal vertical horizontal start end '+
    'cellStyleXfs cellXfs xf alignment protection cellStyles cellStyle colors indexedColors rgbColor mruColors').split(' '));
  const styleAttrs = new Set(('count numFmtId fontId fillId borderId xfId builtinId iLevel hidden customBuiltin applyNumberFormat applyFont applyFill '+
    'applyBorder applyAlignment applyProtection quotePrefix pivotButton val rgb indexed theme tint auto patternType type degree top bottom left right '+
    'position style diagonalUp diagonalDown outline horizontal vertical textRotation wrapText indent relativeIndent justifyLastLine shrinkToFit readingOrder locked').split(' '));
  const plainFonts = /^(?:Arial(?: (?:Black|Narrow))?|Aptos(?: Narrow| Display)?|Calibri(?: Light)?|Cambria(?: Math)?|Courier New|Consolas|Georgia|Tahoma|Verdana|Times New Roman|Segoe UI|Helvetica(?: Neue)?|Roboto|Inter|Liberation (?:Sans|Serif|Mono)|DejaVu Sans|Noto Sans|Carlito|Carlito Light|Garamond|Century Gothic|宋体|メイリオ|ＭＳ Ｐゴシック|Microsoft JhengHei|Microsoft YaHei)$/iu;
  const styleWords = new Set(('none single double singleAccounting doubleAccounting baseline superscript subscript major minor '+
    'solid darkGray mediumGray lightGray gray125 gray0625 darkHorizontal darkVertical darkDown darkUp darkGrid darkTrellis '+
    'lightHorizontal lightVertical lightDown lightUp lightGrid lightTrellis linear path thin medium dashed dotted thick hair '+
    'mediumDashed dashDot mediumDashDot dashDotDot mediumDashDotDot slantDashDot general left center right fill justify '+
    'centerContinuous distributed top bottom on off true false').split(' '));
  function safeNumberFormat(code) {
    if(!code||code.length>180)return false;
    const reduced=code.replace(/"([^"]*)"|\\(.)|\[([^\]]+)\]/gu,(full,quoted,escaped,bracket)=>{
      if(quoted!==undefined)return /^(?:[\s.,:()$€£%+\-–—]*| ?(?:de|del|USD|EUR|ARS|h|hs|min|sec) ?)$/iu.test(quoted)?'':'!';
      if(escaped!==undefined)return /^[\s.,:/()$€£%+\-–—]$/u.test(escaped)?'':'!';
      return /^(?:h+|m+|s+|red|blue|black|green|white|yellow|color\d{1,2}|\$[-A-Fa-f0-9€£$]{1,12}|[<>]=?[0-9.]{1,5})$/iu.test(bracket)?'':'!';
    });
    return /^[0#? .,%@()$€£;:/eE+\-ymdhsapMYDHSAP_*]+$/u.test(reduced);
  }

  function writeStyles(styles) {
    if(!styles)return '';
    let styleNumber=0;
    function convert(node){
      const element=node.localName;
      if(!styleTags.has(element))return '';
      const attributes=[];
      for(const raw of Array.from(node.attributes)){
        const name=raw.localName,value=raw.value;
        if(raw.namespaceURI)continue;
        if(name==='numFmtId'&&invalidFormats.has(Number(value))&&element==='xf') {
          attributes.push(' numFmtId="0"');continue;
        }
        if(element==='numFmt'&&name==='formatCode'&&safeNumberFormat(value)) {
          attributes.push(' formatCode="'+xmlText(value)+'"');continue;
        }
        if(element==='name'&&name==='val') {
          attributes.push(' val="'+xmlText(plainFonts.test(value)?value:'Calibri')+'"');continue;
        }
        if(element==='cellStyle'&&name==='name') {
          attributes.push(' name="'+(attr(node,'builtinId')==='0'?'Normal':'Estilo '+ ++styleNumber)+'"');continue;
        }
        if(!styleAttrs.has(name))continue;
        if(/^(?:[+\-]?\d{1,10}(?:\.\d{1,12})?|[A-F0-9]{6,8})$/iu.test(value)||styleWords.has(value)) {
          attributes.push(' '+name+'="'+value+'"');
        }
      }
      if(element==='numFmt'&&invalidFormats.has(Number(attr(node,'numFmtId'))))return '';
      const children=Array.from(node.children,convert).join('');
      if(element==='numFmts'){
        const count=(children.match(/<numFmt /gu)||[]).length;
        return count?'<numFmts count="'+count+'">'+children+'</numFmts>':'';
      }
      return '<'+element+attributes.join('')+(children?'>'+children+'</'+element+'>':'/>');
    }
    const invalidFormats=new Set(each(styles,'numFmt').filter(node=>!safeNumberFormat(attr(node,'formatCode')))
      .map(node=>Number(attr(node,'numFmtId'))));
    return '<styleSheet xmlns="'+spreadsheet+'">'+Array.from(styles.children,convert).join('')+'</styleSheet>';
  }

  function writeExcelTheme(source) {
    if(!source)return '';
    const theme=child(source,'themeElements'),colors=child(theme,'clrScheme'),fonts=child(theme,'fontScheme');
    let template=addTheme();
    for(const element of Array.from(colors?.children||[])){
      if(!/^(?:dk[12]|lt[12]|accent[1-6]|hlink|folHlink)$/u.test(element.localName))continue;
      const tone=attr(child(element,'srgbClr'),'val')||attr(child(element,'sysClr'),'lastClr');
      if(!/^[\da-f]{6}$/iu.test(tone))continue;
      const key=element.localName;
      template=template.replace(new RegExp('<a:'+key+'><a:srgbClr val="[0-9A-F]{6}"/></a:'+key+'>'),
        '<a:'+key+'><a:srgbClr val="'+tone.toUpperCase()+'"/></a:'+key+'>');
    }
    for(const key of ['majorFont','minorFont']){
      const family=attr(child(child(fonts,key),'latin'),'typeface');
      if(!plainFonts.test(family))continue;
      template=template.replace('<a:'+key+'><a:latin typeface="Arial"/>','<a:'+key+'><a:latin typeface="'+xmlText(family)+'"/>');
    }
    return template;
  }

  function writeSheet(sheet, edits, options) {
    const cols = sheet.widths.length ? '<cols>' + sheet.widths.map(({min, max, width}) =>
      `<col min="${min}" max="${max}" width="${width}" customWidth="1"/>`).join('') + '</cols>' : '';
    const rows = sheet.rows.map(row => {
      const cells = row.cells.map(cell => {
        const cellEdits = edits[cell.index] || [];
        const style=cell.style?' s="'+cell.style+'"':'';
        const value=patch(cell.text,cellEdits);
        const formula=!cellEdits.length&&checkedFormula(cell.formula,options.names);
        const withValue=!formula||!options.discardCaches;
        const originalCodes=refCodes(cell.text);
        const codec=originalCodes.length===1&&options.recorded.get(originalCodes[0]);
        const recovered=cellEdits.length&&codec&&!refCodes(value).length&&restoredCell(value,codec,options.date1904);
        const record=cell.type?(cell.codec||cell.type.toUpperCase()):codec;
        if(nativeTypes.has(record))for(const code of refCodes(value))options.tracked.set(code,record);
        if(recovered)return `<c r="${cell.ref}"${style} t="${recovered[0]}"><v>${xmlText(recovered[1])}</v></c>`;
        if(formula){
          const kind=cell.type||'str';
          const cache=withValue&&(cell.raw??cell.text);
          return `<c r="${cell.ref}"${style} t="${kind}"><f>${xmlText(formula)}</f>${cache?'<v>'+xmlText(cache)+'</v>':'<v/>'}</c>`;
        }
        if(cell.type&&!cellEdits.length)return `<c r="${cell.ref}"${style} t="${cell.type}"><v>${xmlText(cell.raw)}</v></c>`;
        return value?inlineCell(cell.ref,value,style):`<c r="${cell.ref}"${style}/>`;
      }).join('');
      return `<row r="${row.number}"${row.height ? ` ht="${row.height}" customHeight="1"` : ''}>${cells}</row>`;
    }).join('');
    const merged = sheet.merges.length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map(ref => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>` : '';
    return `<worksheet xmlns="${spreadsheet}">${cols}<sheetData>${rows}</sheetData>${merged}</worksheet>`;
  }

  function writeBook(sheets, edits, options) {
    const parts = {'_rels/.rels': rels([['officeDocument', 'xl/workbook.xml']])};
    const tabs = [], connections = [], entries = [['xl/workbook.xml', 'spreadsheetml.sheet.main']];
    const names=new Map(),usedNames=new Set();
    for(const [index,sheet] of sheets.entries())names.set(sheetKey(sheet.name),protectedSheetName(sheet.name,edits[sheet.nameIndex],index,usedNames));
    const tracked=new Map();
    const discardCaches=options.sanitize===true&&(sheets.some(sheet=>sheet.hiddenData)||edits.some(values=>values?.length));
    for (const [index, sheet] of sheets.entries()) {
      const num = index + 1;
      const target = `worksheets/sheet${num}.xml`;
      tabs.push(`<sheet name="${xmlText(names.get(sheetKey(sheet.name)))}" sheetId="${num}" r:id="rId${num}"/>`);
      entries.push(['xl/' + target, 'spreadsheetml.worksheet']);
      connections.push(['worksheet', target]);
      parts['xl/' + target] = writeSheet(sheet, edits,{...options,names,tracked,discardCaches});
    }
    if (options.instruction) {
      const num = tabs.length + 1, target = `worksheets/sheet${num}.xml`;
      tabs.push(`<sheet name="${guideName}" sheetId="${num}" state="hidden" r:id="rId${num}"/>`);
      entries.push(['xl/' + target, 'spreadsheetml.worksheet']);
      connections.push(['worksheet', target]);
      parts['xl/' + target] = `<worksheet xmlns="${spreadsheet}"><sheetData><row r="1">${inlineCell('A1', 'PX_TRANSLATION_GUIDE_V1 ' + options.instruction)}</row></sheetData></worksheet>`;
    }
    if(options.styles){
      parts['xl/styles.xml']=options.styles;
      connections.push(['styles','styles.xml']);
      entries.push(['xl/styles.xml','spreadsheetml.styles']);
    }
    if(options.theme){
      parts['xl/theme/theme1.xml']=options.theme;
      connections.push(['theme','theme/theme1.xml']);
      entries.push(['xl/theme/theme1.xml','theme']);
    }
    const declared=tracked.size?'<definedNames>'+[...tracked].map(([code,codec])=>
      '<definedName name="_VM_XLSX_'+codec+'_'+code+'" hidden="1">0</definedName>').join('')+'</definedNames>':'';
    parts['[Content_Types].xml'] = content(entries);
    parts['xl/_rels/workbook.xml.rels'] = rels(connections);
    parts['xl/workbook.xml'] = `<workbook xmlns="${spreadsheet}" xmlns:r="${officeRels}">${options.date1904?'<workbookPr date1904="1"/>':''}<sheets>${tabs.join('')}</sheets>${declared}<calcPr fullCalcOnLoad="1"/></workbook>`;
    return buildBlob(parts, xlsxType);
  }

  const columnLabels = new Map([
    ['dni', ['dni', 'documento', 'numero de documento', 'documento nacional de identidad', 'national id', 'identity number']],
    ['tax', ['cuil', 'cuit', 'cuil/cuit', 'cuit/cuil', 'tax id', 'cdi']],
    ['name', ['nombre', 'nombres', 'apellido', 'apellidos', 'nombre completo', 'nombre y apellido', 'nombres y apellidos', 'apellido y nombre', 'titular', 'first name', 'last name', 'full name', 'surname']],
    ['phone', ['telefono', 'telefono fijo', 'celular', 'telefono celular', 'movil', 'whatsapp', 'phone', 'phone number', 'telephone', 'mobile', 'mobile number', 'fax']],
    ['address', ['direccion', 'direccion postal', 'domicilio', 'domicilio real', 'domicilio legal', 'address', 'street address', 'home address', 'address line 1', 'address line 2']],
    ['birth', ['fecha de nacimiento', 'nacimiento', 'date of birth', 'birth date', 'dob']],
    ['passport', ['pasaporte', 'numero de pasaporte', 'passport', 'passport number']],
    ['bank', ['cbu', 'cvu', 'iban', 'alias cbu', 'alias cvu', 'alias bancario', 'tarjeta de credito', 'tarjeta de debito', 'card number']],
    ['id', ['ssn', 'social security number', 'legajo', 'matricula profesional', 'licencia de conducir']],
    ['credential', ['password','passwd','pwd','contrasena','clave de acceso',
      ...['db','database','mysql','postgres','postgresql','redis','admin','smtp','user'].flatMap(prefix=>
        ['password','passwd','pwd','contrasena','clave de acceso'].map(name=>prefix+' '+name)),
      'api key',...['x','github','stripe','aws','azure','gcp','gitlab','slack'].map(prefix=>prefix+' api key'),
      'token','access token','auth token','bearer token','refresh token','client token','session token','client secret',
      'secret key','secret access key','aws secret key','aws secret access key','pin','cvv','cvc',
      'connection string','cadena de conexion','database url','authorization','autorizacion','private key','clave privada']]
  ].flatMap(([type, labels]) => labels.map(label => [label, type])));
  const normalizeLabel = value => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/([a-z])([A-Z])/g,'$1 $2')
    .toLowerCase().trim().replace(/^[\s#]+|[\s:.]+$/g, '').replace(/([dnicut])\./g, '$1')
    .replace(/[_-]+/g,' ').replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ');
  const placeholderValue = /^(?:sin datos?|s\/d|s\/n|n\/?a|ningun[oa]?|no aplica|no disponible|not applicable|none|null|unknown|pendiente|confirmar|total(?:es)?|desconocid[oa]|0+)$/iu;

  function sheetHints(sheets) {
    const hints = [];
    if (!globalThis.PiiDetection) return hints;
    function classify(cell, heading) {
      const trimmed = cell.text.trim();
      const type = columnLabels.get(heading);
      if (!trimmed || trimmed.length > (type==='credential'?16384:180) || placeholderValue.test(trimmed)) return null;
      if(type==='credential'&&typeof PiiDetection.credentialField==='function'){
        if(!PiiDetection.credentialField(trimmed,heading))return null;
        const start=cell.text.indexOf(trimmed);
        return {block:cell.index,start,end:start+trimmed.length,type};
      }
      if (type === 'name' && (!/\p{L}/u.test(trimmed) || /\d|[@:/]/u.test(trimmed))) return null;
      if (type === 'address' && (!/\p{L}/u.test(trimmed) || /[@]/u.test(trimmed))) return null;
      const cue = ({
        'street address': 'dirección', 'home address': 'dirección', 'phone number': 'phone', 'mobile number': 'mobile',
        'nacimiento': 'fecha de nacimiento', 'numero de documento': 'DNI', 'numero de pasaporte': 'pasaporte',
        'nombres y apellidos': 'nombre y apellido', 'apellido y nombre': 'nombre completo'
      })[heading] || heading;
      const prefix = cue + ': ';
      const result = PiiDetection.detect(prefix + trimmed).find(hit => hit.type === type && hit.start === prefix.length &&
        (hit.end === prefix.length + trimmed.length || (type === 'birth' && /^ \d\d:\d\d:\d\d$/u.test((prefix + trimmed).slice(hit.end)))));
      if (!result) return null;
      const start = cell.text.indexOf(trimmed);
      return {block: cell.index, start, end: start + result.end - result.start, type};
    }
    for (const sheet of sheets) {
      const columns = new Map();
      for (const [rowIndex, row] of sheet.rows.entries()) {
        const labels = row.cells.map(cell => normalizeLabel(cell.text));
        const recognized = labels.flatMap((label, index) => columnLabels.has(label) ? [{label, index}] : []);
        if (recognized.length >= 2 || (recognized.length === 1 && row.cells.length === 1)) {
          for (const {label, index} of recognized) columns.set(row.cells[index].col, label);
          continue;
        }
        if (recognized.length === 1) {
          const {label, index} = recognized[0];
          const next = row.cells[index + 1];
          const hint = next && next.col === row.cells[index].col + 1 && classify(next, label);
          if (hint) hints.push(hint);
          else if (rowIndex < 5) columns.set(row.cells[index].col, label);
        }
        for (const [index, cell] of row.cells.entries()) {
          const label = columns.get(cell.col);
          if (!label || columnLabels.has(labels[index])) continue;
          const hint = classify(cell, label);
          if (hint) hints.push(hint);
        }
      }
    }
    return hints;
  }

  function openBook(data) {
    const files = openPackage(data, name => /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|theme\/theme1\.xml|worksheets\/[^/]+\.xml)$/i.test(name));
    const workbook = xml(files, 'xl/workbook.xml');
    if (!workbook || workbook.localName !== 'workbook') throw new Error('Falta el libro de Excel.');
    const dataPaths = paths(files, 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml');
    const strings = children(xml(files, 'xl/sharedStrings.xml'), 'si').map(xlsxString);
    const styles = xml(files, 'xl/styles.xml');
    const theme = xml(files, 'xl/theme/theme1.xml');
    const recorded=new Map();
    for(const entry of children(child(workbook,'definedNames'),'definedName')){
      const recognized=nativeTypeName.exec(attr(entry,'name'));
      if(recognized&&entry.textContent==='0')recorded.set(recognized[2],recognized[1]);
    }
    const custom = new Map(each(styles, 'numFmt').map(item => [Number(attr(item, 'numFmtId')), attr(item, 'formatCode')]));
    const formats = children(child(styles, 'cellXfs'), 'xf').map(item => {
      const id = Number(attr(item, 'numFmtId'));
      return {id, code: custom.get(id) || ''};
    });
    const date1904 = trueValue(attr(child(workbook, 'workbookPr'), 'date1904'));
    const sheets = [], blocks = [];
    const notVisible = item => ['hidden', 'veryhidden'].includes(attr(item, 'state').toLowerCase());
    const allSheets=children(child(workbook,'sheets'),'sheet');
    const hiddenSheets=allSheets.some(notVisible);
    for (const item of allSheets) {
      if (notVisible(item) || attr(item, 'name') === guideName) continue;
      const dataPath = dataPaths.get(relId(item));
      const source = dataPath && xml(files, dataPath);
      if (!source || source.localName !== 'worksheet') throw new Error('Falta una hoja visible del libro de Excel.');
      const rows = [], widths = [], name=attr(item,'name');
      if(!safeSheetName(name))throw new Error('Una hoja contiene un nombre inválido de Excel.');
      let hiddenData=hiddenSheets;
      const hiddenCols = new Uint8Array(16385);
      for (const column of children(child(source, 'cols'), 'col')) {
        const min = Number(attr(column, 'min')), max = Number(attr(column, 'max')), width = Number(attr(column, 'width'));
        if (!(min >= 1 && max >= min && max <= 16384 && Number.isInteger(min) && Number.isInteger(max))) continue;
        if (trueValue(attr(column, 'hidden')) || (attr(column, 'width') && width === 0)) {
          hiddenCols.fill(1, min, max + 1);hiddenData=true;
        }
        else if (width > 0 && width <= 255) widths.push({min, max, width});
      }
      const hiddenRows = new Set();
      let previousRow = 0;
      for (const row of children(child(source, 'sheetData'), 'row')) {
        const number = Number(attr(row, 'r')) || previousRow + 1;
        previousRow = number;
        const height = Number(attr(row, 'ht'));
        if (trueValue(attr(row, 'hidden')) || (attr(row, 'ht') && height === 0)) {
          hiddenRows.add(number);
          hiddenData=true;
          continue;
        }
        if (number < 1 || number > 1048576 || !Number.isInteger(number)) continue;
        let previousCol = 0;
        const cells = [];
        for (const cell of children(row, 'c')) {
          const coordinate = readReference(attr(cell, 'r'));
          const col = coordinate?.col || previousCol + 1;
          previousCol = col;
          if (col > 16384 || hiddenCols[col] || (coordinate && coordinate.row !== number)) continue;
          const style = Number(attr(cell,'s'));
          const format = formats[style];
          if (format?.code && /^;{3}$/u.test(formatPattern(format.code).trim())) {hiddenData=true;continue;}
          const input = readCell(cell, strings, format, date1904);
          const sourceFormula=child(cell,'f');
          const formulaType=attr(sourceFormula,'t');
          const formula=sourceFormula&&(!formulaType||formulaType==='normal')?sourceFormula.textContent:'';
          if(!input.text&&!formula&&!(style>0&&format))continue;
          const index = input.text ? blocks.push(input.text) - 1 : null;
          if (blocks.length > 150000) throw new Error('El libro contiene demasiadas celdas para revisarlo en el navegador.');
          cells.push({...input,formula,style:format&&Number.isInteger(style)&&style>0?style:0,ref:colName(col)+number,col,index});
        }
        if (cells.length) rows.push({number, cells, height: height > 0 && height <= 409 ? height : 0});
      }
      const merges = children(child(source, 'mergeCells'), 'mergeCell').map(item => attr(item, 'ref')).filter(ref => {
        const [from, to, extra] = ref.split(':').map(readReference);
        return from && to && !extra && !hiddenRows.has(from.row) && !hiddenCols[from.col] && to.row >= from.row && to.col >= from.col;
      });
      sheets.push({name,rows,widths,merges,hiddenData});
    }
    if (!sheets.length) throw new Error('El libro de Excel no tiene hojas visibles.');
    for(const sheet of sheets)sheet.nameIndex=blocks.push(sheet.name)-1;
    const retainStyles=writeStyles(styles),retainTheme=writeExcelTheme(theme);
    return {
      ext: 'xlsx', blocks, hints: sheetHints(sheets),
      notices: ['Excel conserva los nombres revisados de las hojas, los estilos admitidos y las fórmulas internas verificadas. Se omiten hojas ocultas, objetos y vínculos externos.'],
      async save(edits, options = {}) {
        return writeBook(sheets,edits,{...options,styles:retainStyles,theme:retainTheme,recorded,date1904});
      }
    };
  }

  const presentation = base + '/presentationml/2006/main';
  const drawing = base + '/drawingml/2006/main';
  const pptxType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const slideNamespaces = `xmlns:p="${presentation}" xmlns:a="${drawing}" xmlns:r="${officeRels}"`;
  const colorMap = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';
  const masterMapping = '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>';
  const blankGroup = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
  const simpleFill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const addTheme = () => {
    const palette = {dk1: '202020', lt1: 'FFFFFF', dk2: '30343B', lt2: 'F3F4F3', accent1: '588778',
      accent2: '617794', accent3: '747474', accent4: '4D4D4D', accent5: '929D9A', accent6: '7C8790',
      hlink: '295B87', folHlink: '654F7D'};
    const fonts = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>';
    return `<a:theme xmlns:a="${drawing}" name="Documento"><a:themeElements><a:clrScheme name="Documento">${Object.entries(palette)
      .map(([key, color]) => `<a:${key}><a:srgbClr val="${color}"/></a:${key}>`).join('')}</a:clrScheme><a:fontScheme name="Documento"><a:majorFont>${fonts}</a:majorFont><a:minorFont>${fonts}</a:minorFont></a:fontScheme><a:fmtScheme name="Documento"><a:fillStyleLst>${simpleFill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350, 12700, 19050].map(width => `<a:ln w="${width}">${simpleFill}</a:ln>`).join('')}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${simpleFill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
  };

  function bounded(value, lower, upper, fallback = 0) {
    if (value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= lower && n <= upper ? Math.round(n) : fallback;
  }

  function bounds(transform) {
    const off = child(transform, 'off'), ext = child(transform, 'ext');
    if (!off || !ext) return null;
    const x = bounded(attr(off, 'x'), -60000000, 60000000);
    const y = bounded(attr(off, 'y'), -60000000, 60000000);
    const w = bounded(attr(ext, 'cx'), 1, 60000000);
    const h = bounded(attr(ext, 'cy'), 1, 60000000);
    return w && h ? {x, y, w, h} : null;
  }

  function mapRect(rect, mapping) {
    return {
      x: Math.round(mapping.x + rect.x * mapping.sx), y: Math.round(mapping.y + rect.y * mapping.sy),
      w: Math.max(1, Math.round(rect.w * mapping.sx)), h: Math.max(1, Math.round(rect.h * mapping.sy))
    };
  }

  function groupMap(transform, mapping) {
    const rect = bounds(transform);
    const off = child(transform, 'chOff'), ext = child(transform, 'chExt');
    const w = bounded(attr(ext, 'cx'), 1, 60000000), h = bounded(attr(ext, 'cy'), 1, 60000000);
    if (!rect || !off || !w || !h) return mapping;
    const sx = rect.w / w, sy = rect.h / h;
    return {
      x: mapping.x + (rect.x - bounded(attr(off, 'x'), -60000000, 60000000) * sx) * mapping.sx,
      y: mapping.y + (rect.y - bounded(attr(off, 'y'), -60000000, 60000000) * sy) * mapping.sy,
      sx: sx * mapping.sx, sy: sy * mapping.sy
    };
  }

  function paragraphValue(p) {
    return Array.from(p.children).map(part => {
      if (part.localName === 'br') return '\n';
      if (part.localName === 'r' || part.localName === 'fld') return text(part, 't');
      return '';
    }).join('');
  }

  function paragraphBox(value, edits, size, align, bold) {
    const style = `sz="${size}"${bold ? ' b="1"' : ''}`;
    const runs = patch(value, edits).split('\n').map(line => `<a:r><a:rPr ${style}/><a:t xml:space="preserve">${xmlText(line)}</a:t></a:r>`).join(`<a:br><a:rPr ${style}/></a:br>`);
    return `<a:p><a:pPr algn="${align}"><a:defRPr ${style}/></a:pPr>${runs}<a:endParaRPr ${style}/></a:p>`;
  }

  function textShape(shape, index, edits) {
    const pos = shape.position;
    const paragraphs = shape.paragraphs.map(p => paragraphBox(p.value, edits[p.index], p.size, p.align, p.bold)).join('');
    const line = shape.table ? '<a:ln w="6350"><a:solidFill><a:srgbClr val="D0D0D0"/></a:solidFill></a:ln>' : '<a:ln><a:noFill/></a:ln>';
    return `<p:sp><p:nvSpPr><p:cNvPr id="${index + 2}" name="Texto ${index + 1}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${pos.x}" y="${pos.y}"/><a:ext cx="${pos.w}" cy="${pos.h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/>${line}</p:spPr><p:txBody><a:bodyPr lIns="45720" tIns="22860" rIns="45720" bIns="22860" wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
  }

  function writeDeck(slides, dimensions, edits, instruction) {
    const parts = {'_rels/.rels': rels([['officeDocument', 'ppt/presentation.xml']])};
    const masterName = 'ppt/slideMasters/slideMaster1.xml', layoutName = 'ppt/slideLayouts/slideLayout1.xml';
    const entries = [['ppt/presentation.xml', 'presentationml.presentation.main'],
      [masterName, 'presentationml.slideMaster'], [layoutName, 'presentationml.slideLayout'], ['ppt/theme/theme1.xml', 'theme']];
    parts[masterName] = `<p:sldMaster ${slideNamespaces}><p:cSld><p:spTree>${blankGroup}</p:spTree></p:cSld><p:clrMap ${colorMap}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`;
    parts['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = rels([['slideLayout', '../slideLayouts/slideLayout1.xml'], ['theme', '../theme/theme1.xml']]);
    parts[layoutName] = `<p:sldLayout ${slideNamespaces} type="blank" preserve="1"><p:cSld name="En blanco"><p:spTree>${blankGroup}</p:spTree></p:cSld>${masterMapping}</p:sldLayout>`;
    parts['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = rels([['slideMaster', '../slideMasters/slideMaster1.xml']]);
    parts['ppt/theme/theme1.xml'] = addTheme();
    const relationships = [['slideMaster', 'slideMasters/slideMaster1.xml']], list = [];
    const allSlides = slides.slice();
    if (instruction) allSlides.push({hidden: true, shapes: [{position: {
      x: 400000, y: 400000, w: dimensions.w - 800000, h: dimensions.h - 800000
    }, paragraphs: [{value: 'PX_TRANSLATION_GUIDE_V1 ' + instruction, size: 1600, align: 'l', bold: false}]}]});
    for (const [index, slide] of allSlides.entries()) {
      const id = index + 1;
      const target = `slides/slide${id}.xml`;
      relationships.push(['slide', target]);
      entries.push(['ppt/' + target, 'presentationml.slide']);
      list.push(`<p:sldId id="${id + 255}" r:id="rId${id + 1}"/>`);
      const shapes = slide.shapes.map((shape, i) => textShape(shape, i, edits)).join('');
      parts['ppt/' + target] = `<p:sld ${slideNamespaces}${slide.hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${blankGroup}${shapes}</p:spTree></p:cSld>${masterMapping}</p:sld>`;
      parts[`ppt/slides/_rels/slide${id}.xml.rels`] = rels([['slideLayout', '../slideLayouts/slideLayout1.xml']]);
    }
    parts['[Content_Types].xml'] = content(entries);
    parts['ppt/presentation.xml'] = `<p:presentation ${slideNamespaces}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${list.join('')}</p:sldIdLst><p:sldSz cx="${dimensions.w}" cy="${dimensions.h}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
    parts['ppt/_rels/presentation.xml.rels'] = rels(relationships);
    return buildBlob(parts, pptxType);
  }

  function siblingRels(path) {
    const slash = path.lastIndexOf('/') + 1;
    return path.slice(0, slash) + '_rels/' + path.slice(slash) + '.rels';
  }

  function inheritedRect(files, slidePath, placeholder) {
    if (!placeholder) return null;
    const localLayout = [...paths(files, siblingRels(slidePath), slidePath).values()].find(path => /^ppt\/slideLayouts\//i.test(path));
    if (!localLayout) return null;
    const localIdx = attr(placeholder, 'idx') || '0', localType = attr(placeholder, 'type') || 'obj';
    const layout = xml(files, localLayout);
    const inherited = each(layout, 'sp').find(shape => each(shape, 'ph').some(ph => (attr(ph, 'idx') || '0') === localIdx &&
      (attr(ph, 'type') || 'obj') === localType)) || each(layout, 'sp').find(shape => each(shape, 'ph').some(ph => (attr(ph, 'idx') || '0') === localIdx));
    const inheritedPosition = bounds(child(child(inherited, 'spPr'), 'xfrm'));
    if (inheritedPosition) return inheritedPosition;
    const masterPath = [...paths(files, siblingRels(localLayout), localLayout).values()].find(path => /^ppt\/slideMasters\//i.test(path));
    if (!masterPath) return null;
    const master = xml(files, masterPath);
    const preferred = ({ctrTitle: 'title', subTitle: 'body', obj: 'body'})[localType] || localType;
    const masterShape = each(master, 'sp').find(shape => each(shape, 'ph').some(ph => attr(ph, 'type') === preferred));
    return bounds(child(child(masterShape, 'spPr'), 'xfrm'));
  }

  function openDeck(data) {
    const files = openPackage(data, name => /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|(?:slides|slideLayouts|slideMasters)\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels))$/i.test(name));
    const doc = xml(files, 'ppt/presentation.xml');
    if (!doc || doc.localName !== 'presentation') throw new Error('Falta la presentación de PowerPoint.');
    const panel = child(doc, 'sldSz');
    const dimensions = {w: bounded(attr(panel, 'cx'), 1000000, 51206400, 12192000), h: bounded(attr(panel, 'cy'), 1000000, 51206400, 6858000)};
    const slidePaths = paths(files, 'ppt/_rels/presentation.xml.rels', 'ppt/presentation.xml');
    const slides = [], blocks = [];
    const identity = {x: 0, y: 0, sx: 1, sy: 1};
    function textParagraphs(body, suggestedSize, suggestedBold) {
      const result = [];
      for (const paragraph of children(body, 'p')) {
        const value = paragraphValue(paragraph);
        if (/^PX_TRANSLATION_GUIDE_V1\s/u.test(value)) continue;
        const style = child(paragraph, 'pPr');
        const firstRun = child(child(paragraph, 'r'), 'rPr') || child(style, 'defRPr');
        const align = attr(style, 'algn');
        const index = value ? blocks.push(value) - 1 : -1;
        if (blocks.length > 120000) throw new Error('La presentación contiene demasiado texto para revisarla en el navegador.');
        result.push({value, index, size: bounded(attr(firstRun, 'sz'), 800, 7200, suggestedSize),
          align: ['l', 'ctr', 'r', 'just'].includes(align) ? align : 'l',
          bold: attr(firstRun, 'b') ? trueValue(attr(firstRun, 'b')) : suggestedBold});
      }
      return result;
    }
    function visible(rect) {
      return rect && rect.x + rect.w > 0 && rect.y + rect.h > 0 && rect.x < dimensions.w && rect.y < dimensions.h;
    }
    for (const ref of children(child(doc, 'sldIdLst'), 'sldId')) {
      const path = slidePaths.get(relId(ref)), source = path && xml(files, path);
      if (!source || source.localName !== 'sld') throw new Error('Falta una diapositiva de PowerPoint.');
      if (['0', 'false', 'off'].includes(attr(source, 'show').toLowerCase())) continue;
      const shapes = [];
      let looseCount = 0;
      function scan(container, mapping, depth) {
        if (depth > 35) throw new Error('La presentación tiene demasiados grupos anidados.');
        for (const shape of Array.from(container?.children || [])) {
          if (!['sp', 'grpSp', 'graphicFrame'].includes(shape.localName)) continue;
          const meta = Array.from(shape.children).find(node => node.localName.startsWith('nv'));
          if (trueValue(attr(child(meta, 'cNvPr'), 'hidden'))) continue;
          if (shape.localName === 'grpSp') {
            scan(shape, groupMap(child(child(shape, 'grpSpPr'), 'xfrm'), mapping), depth + 1);
            continue;
          }
          if (shape.localName === 'graphicFrame') {
            const table = each(shape, 'tbl')[0], grid = child(table, 'tblGrid');
            const rectangle = bounds(child(shape, 'xfrm'));
            if (!table || !rectangle) continue;
            const rows = children(table, 'tr'), cols = children(grid, 'gridCol').map(col => bounded(attr(col, 'w'), 1, 60000000, 1));
            const widths = cols.reduce((sum, width) => sum + width, 0) || 1;
            const heights = rows.map(row => bounded(attr(row, 'h'), 1, 60000000, 1));
            const totalHeight = heights.reduce((sum, height) => sum + height, 0) || 1;
            let vertical = 0;
            rows.forEach((row, i) => {
              let horizontal = 0;
              const height = rectangle.h * heights[i] / totalHeight;
              children(row, 'tc').forEach((cell, j) => {
                const width = rectangle.w * (cols[j] || 1) / widths;
                const position = mapRect({x: rectangle.x + horizontal, y: rectangle.y + vertical, w: width, h: height}, mapping);
                horizontal += width;
                if (!visible(position) || trueValue(attr(cell, 'hMerge')) || trueValue(attr(cell, 'vMerge'))) return;
                const paragraphs = textParagraphs(child(cell, 'txBody'), 1400, false);
                if (paragraphs.length) shapes.push({position, paragraphs, table: true});
              });
              vertical += height;
            });
            continue;
          }
          const body = child(shape, 'txBody');
          if (!body) continue;
          const placeholder = child(child(meta, 'nvPr'), 'ph');
          const title = ['title', 'ctrTitle'].includes(attr(placeholder, 'type'));
          const sourcePosition = bounds(child(child(shape, 'spPr'), 'xfrm')) || inheritedRect(files, path, placeholder);
          const position = sourcePosition ? mapRect(sourcePosition, mapping) : {
            x: 500000, y: 350000 + (looseCount++ % 6) * Math.round(dimensions.h * 0.13), w: dimensions.w - 1000000, h: Math.round(dimensions.h * 0.2)
          };
          if (!visible(position)) continue;
          const paragraphs = textParagraphs(body, title ? 3000 : 1800, title);
          if (paragraphs.some(p => p.value)) shapes.push({position, paragraphs});
        }
      }
      scan(child(child(source, 'cSld'), 'spTree'), identity, 0);
      slides.push({shapes});
    }
    if (!slides.length) throw new Error('La presentación no tiene diapositivas visibles.');
    return {
      ext: 'pptx', blocks,
      notices: ['PowerPoint conserva las diapositivas visibles y la posición básica del texto. Se reconstruyen los cuadros de texto y se omiten las imágenes, los objetos, las notas y los estilos complejos.'],
      async save(edits, {instruction} = {}) { return writeDeck(slides, dimensions, edits, instruction); }
    };
  }

  globalThis.OfficeFormats = Object.freeze({
    async open(file) {
      const ext = file.name.split('.').at(-1).toLowerCase();
      if (ext !== 'xlsx' && ext !== 'pptx') return null;
      const data = new Uint8Array(await file.arrayBuffer());
      return ext === 'xlsx' ? openBook(data) : openDeck(data);
    }
  });
})();
