(() => {
  'use strict';
  const available=FormatHub.extensions();
  const groups=[
    ['Documentos y libros','pdf docx odt ott rtf epub','El contenido que se puede conservar depende de la estructura. Los escaneos pasan por reconocimiento de texto.'],
    ['Planillas y presentaciones','xlsx xls ods ots csv tsv pptx odp otp odg','Se recuperan los valores de los campos que conservan sus referencias.'],
    ['Imágenes','png jpg jpeg jfif bmp webp gif tif tiff svg','Las imágenes de píxeles se reconstruyen con el texto reconocido. SVG usa su estructura XML.'],
    ['Traducción y localización','xlf xliff sdlxliff mxliff mqxliff txlf tmx tbx ts qph resx resw wxl xmb xtb strings stringsdict po pot arb ftl properties adml','El lector procesa los campos traducibles y respeta la estructura del recurso.'],
    ['Subtítulos','srt vtt sbv ass ssa lrc sub ttml dfxp smi sami','Se procesa el texto de los subtítulos y se conservan los tiempos de la muestra.'],
    ['Texto y documentación','txt md markdown log rst adoc asciidoc org textile creole wiki dita ditamap dbk docbook','Los documentos de marcado pueden contener instrucciones de formato junto al texto.'],
    ['Correo, agenda y contactos','eml vcf vcard ics ifb','El correo se reconstruye a partir del texto. Revisá los campos de contacto antes de compartir.'],
    ['Web, datos y recursos','html htm xhtml xml json jsonc jsonl ndjson yaml yml ini desktop webmanifest plist xspf ncx opf kml gpx musicxml rss atom','Las claves y los identificadores técnicos pueden conservar su valor. Revisalos si contienen datos personales.']
  ];
  const covered=new Set(groups.flatMap(([,ext])=>ext.split(' ')));
  const others=available.filter(ext=>!covered.has(ext));
  if(others.length)groups.push(['Otros formatos',others.join(' '),'Este formato tiene un lector local.']);
  const streamNames=new Set(['txt','md','markdown','log','csv','tsv']);
  function limit(ext,normal){
    if(streamNames.has(ext))return 'Hasta 10 GB en UTF-8. Cada línea o registro de tabla admite hasta 4 MiB.';
    if(ext==='tmx')return 'Este lector admite memorias TMX de hasta 60 MB.';
    if(ext==='pdf')return 'Conserva la apariencia de cada página como imagen y reemplaza las zonas protegidas. Agrega texto seleccionable revisado por OCR; verificá nombres, sellos y datos en imágenes antes de compartir.';
    if(ext==='docx')return 'Conserva texto, párrafos, tablas, encabezados y pies compatibles. Quita imágenes y objetos. Un Word escaneado se recompone con OCR. El texto y la estructura extraídos deben caber en 25 MiB.';
    if(['gif','tif','tiff'].includes(ext))return 'Hasta 48 MiB de entrada y 32 páginas o fotogramas. Recompone el texto reconocido sobre fondo blanco.';
    if(ext==='epub')return 'Conserva los capítulos y su orden de lectura. Reconstruye el libro con texto y puede cambiar su diseño.';
    if(ext==='pptx')return 'Conserva diapositivas y posiciones básicas de texto. Omite imágenes, objetos, notas y estilos complejos.';
    if(ext==='xls')return 'Conserva posiciones y valores visibles. Reconstruye las hojas y transforma las fórmulas en valores.';
    return normal;
  }
  const list=document.getElementById('format-list'),search=document.getElementById('format-search'),summary=document.getElementById('format-match');
  function refresh(){
    const raw=search.value.trim().toLowerCase(),q=raw.replace(/^[*.]+/u,'');
    const exact=available.includes(q);
    let matches=0;
    list.replaceChildren();
    for(const [name,extensions,note] of groups){
      const found=extensions.split(' ').filter(e=>available.includes(e)&&(!q||e.includes(q)||name.toLowerCase().includes(q)));
      if(!found.length)continue;
      matches+=found.length;
      const row=document.createElement('div'),title=document.createElement('strong'),text=document.createElement('span');
      row.className='format-row';title.textContent=name;text.textContent=found.map(e=>'.'+e).join(' · ');row.append(title,text);list.append(row);
      if(exact&&found.includes(q))summary.textContent='.'+q+' · '+limit(q,note);
    }
    if(!exact)summary.textContent=matches?(q?matches+' coincidencias':available.length+' extensiones compatibles'):'Esta extensión no tiene un lector local.';
  }
  search.oninput=refresh;refresh();
})();
