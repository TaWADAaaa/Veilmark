const fs=require('node:fs');
const path=require('node:path');
const zlib=require('node:zlib');
const crypto=require('node:crypto');
const mods=path.resolve(__dirname,'..','node_modules');
const local=n=>fs.readFileSync(path.join(__dirname,n),'utf8');
const dep=n=>fs.readFileSync(path.join(mods,n));
const hash=js=>crypto.createHash('sha256').update(js).digest('base64');
const base64=bytes=>Buffer.from(bytes).toString('base64');
let assets='',hashes=[];
function asset(id, source,compress=true) {
  const data=compress?zlib.gzipSync(source,{level:7}):source;
  assets+='<script type="application/octet-stream" id="asset-'+id+'" data-gz="'+Number(compress)+'">'+base64(data)+'</script>\n';
}
const wasm=base64(dep('tesseract.js-core/tesseract-core-lstm.wasm'));
// The bundled worker reads .data in initialize(), where the API supplies the language code in .code.
const languageMapping='return"string"==typeof t?t:t.data})).join("+")';
const packagedWorker=dep('tesseract.js/dist/worker.min.js').toString();
if(!packagedWorker.includes(languageMapping)) throw new Error('Review the bundled OCR language mapping.');
const ocrWorker=dep('tesseract.js-core/tesseract-core-lstm.js')+'\n;const embeddedCore=TesseractCore;self.TesseractCore=opts=>embeddedCore({...opts, wasmBinary:Uint8Array.from(atob("'+wasm+'"),c=>c.charCodeAt(0))});\n'+packagedWorker.replace(languageMapping,languageMapping.replace('t.data','t.code'));
asset('ocrworker',ocrWorker);
asset('pdf',dep('pdfjs-dist/build/pdf.min.mjs'));
asset('native-pdf-unicode',dep('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'));
asset('native-pdf-fontkit',local('native-pdf-fontkit.js'));
asset('pdfworker',require('./native-pdf-worker.cjs')(dep('pdfjs-dist/build/pdf.worker.mjs')));
asset('review',local('detect.js')+'\n'+local('review-worker.js'));
for(const l of ['eng','spa']) asset(l,fs.readFileSync(path.join(__dirname,l+'.traineddata.gz')),false);
function script(code) {
  code=String(code).replace(/\r\n?/g,'\n').replace(/<\/script/ig,'<\\/script');
  hashes.push("'sha256-"+hash(code)+"'");
  return '<script>'+code+'</script>\n';
}
const files=['format-vendor.js','formats.js','core.js','detect.js','visual-formats.js','legacy-vendor.js','legacy.js','office.js','tiff-vendor.js','tiff.js','extra-formats.js','native-pdf-vendor.js','native-pdf.js','translation-vendor.js','translation-formats.js','desktop-disk.js','file-identity.js','vault.js','job-engine.js','bitmap.js','container-formats.js','multipage-image-vendor.js','multipage-image.js','zip-range.js','large-text.js','file-inspect.js','hub.js','format-guide.js','restore-draft.js','preview-ui.js','repair-ui.js','app-v2.js'];
const scripts=[script(dep('tesseract.js/dist/tesseract.min.js'))];
for(const f of files) {
  if(fs.existsSync(path.join(__dirname,f))) scripts.push(script(local(f)));
  else console.log('Pending optional module',f);
}
const licenseNames=['lucide/LICENSE','pdfjs-dist/LICENSE','pdfjs-dist/standard_fonts/LICENSE_LIBERATION','pdf-lib/LICENSE.md','tesseract.js/LICENSE.md','tesseract.js/LICENSE','tesseract.js-core/LICENSE','tesseract.js/dist/tesseract.min.js.LICENSE.txt','tesseract.js/dist/worker.min.js.LICENSE.txt'];
const licenses=licenseNames.filter(n=>fs.existsSync(path.join(mods,n))).map(n=>n+'\n'+dep(n)).join('\n')+'\nLanguage data: Tesseract tessdata (English, Spanish). Apache License, Version 2.0.';
const policy="default-src 'none'; base-uri 'none'; object-src 'none'; connect-src blob: data:; img-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; script-src "+hashes.join(' ')+" blob: 'wasm-unsafe-eval'; worker-src blob:; form-action 'none'";
const lucide=require(path.join(mods,'lucide/dist/cjs/lucide.js'));
const symbol=name=>{
 const nodes=lucide[name.replace(/(^|-)(\w)/g,(_,a,b)=>b.toUpperCase())];
 if(!nodes)throw Error('Unknown Lucide icon '+name);
 return '<symbol id="ic-'+name+'" viewBox="0 0 24 24">'+nodes.map(([tag,attrs])=>'<'+tag+' '+Object.entries(attrs).map(([key,val])=>key+'="'+val+'"').join(' ')+'/>').join('')+'</symbol>';
};
const screen=local('screen.html'),iconNames=[...new Set([...screen.matchAll(/{{([\w-]+)}}/g)].map(m=>m[1]).concat(['folder-open','key-round','trash-2']))];
const body='<svg class="symbol-library" aria-hidden="true">'+iconNames.map(symbol).join('')+'</svg>'+screen.replace(/{{([\w-]+)}}/g,'<svg class="symbol" aria-hidden="true"><use href="#ic-$1"></use></svg>');
const brandImage='data:image/svg+xml;base64,'+base64(Buffer.from(local('veilmark.svg')));
const template=local('shell.html').split('<body>')[0].replace(/<title>.*?<\/title>/,'<title>Veilmark · Traducción privada</title><link rel="icon" type="image/svg+xml" href="'+brandImage+'">').replace('</style>',local('screen-v3.css').replace('BRAND_ICON_DATA',brandImage)+'</style>')+'<body>'+body+'<!--SCRIPTS--></body></html>';
const html=template.replace('<!--CSP-->','<meta http-equiv="Content-Security-Policy" content="'+policy+'">')
  .replace('<!--SCRIPTS-->',()=>assets+scripts.join('')+'<script type="text/plain" id="licenses">'+licenses.replace(/<\/script/ig,'<\\/script')+'</script>');
const outputDirectory=path.join(__dirname,'..','outputs');
fs.mkdirSync(outputDirectory,{recursive:true});
const out=path.join(outputDirectory,'Anonymizer.html');
fs.writeFileSync(out,html);
fs.writeFileSync(path.join(path.dirname(out),'Veilmark.html'),html);
console.log(out,fs.statSync(out).size);
