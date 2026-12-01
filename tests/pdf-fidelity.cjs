'use strict';
const fs=require('node:fs'), path=require('node:path'), {pathToFileURL}=require('node:url');
const modules=path.resolve(__dirname,'..','node_modules');
const {chromium}=require(path.join(modules,'playwright'));
const app=path.resolve(__dirname,'../outputs/Veilmark.html');

(async()=>{
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  try{
    const context=await browser.newContext({offline:true}),page=await context.newPage(), errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(pathToFileURL(app).href);
    if(process.argv.includes('--inject'))await page.evaluate(code=>(0,eval)(code),fs.readFileSync(path.join(__dirname,'../frontend/native-pdf.js'),'utf8'));
    const result=await page.evaluate(checkPdf);
    for(const [name,bytes] of Object.entries(result.files))fs.writeFileSync(path.join(__dirname,name),Buffer.from(bytes,'base64'));
    delete result.files;
    fs.writeFileSync(path.join(__dirname,'native-pdf-fidelity-results.json'),JSON.stringify({...result,errors},null,2));
    console.log(JSON.stringify({...result,errors}));
    if(result.failures.length)process.exitCode=1;
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

async function checkPdf(){
  const {PDFDocument,StandardFonts,rgb,degrees,pushGraphicsState,popGraphicsState,concatTransformationMatrix}=PDFLib;
  const base=await PDFDocument.create(), size=[620,420], first=base.addPage(size);
  const bold=await base.embedFont(StandardFonts.HelveticaBold);
  const regular=await base.embedFont(StandardFonts.Helvetica);
  const serif=await base.embedFont(StandardFonts.TimesRomanItalic);
  const stamp=document.createElement('canvas');stamp.width=140;stamp.height=140;
  const ink=stamp.getContext('2d');
  ink.fillStyle='#f7f4f3';ink.fillRect(0,0,140,140);
  ink.fillStyle='#504370';ink.beginPath();ink.arc(70,70,60,0,Math.PI*2);ink.fill();
  ink.strokeStyle='#b2c4e5';ink.lineWidth=3;ink.beginPath();ink.arc(70,70,42,0,Math.PI*2);ink.stroke();
  ink.fillStyle='#fff';ink.font='bold 17px Arial';ink.fillText('FICTICIO',30,74);
  const seal=await base.embedPng(stamp.toDataURL('image/png'));
  first.drawRectangle({x:14,y:14,width:592,height:392,borderColor:rgb(.22,.3,.38),borderWidth:1});
  first.drawRectangle({x:24,y:346,width:572,height:49,color:rgb(.84,.90,.95)});
  first.drawText('CERTIFICATE OF SAMPLE ORIGIN',{x:34,y:368,font:bold,size:18});
  first.drawText('Constancia ficticia · Certificat fictif',{x:36,y:326,font:serif,size:15});
  first.drawText('Nombre: Julia Montes',{x:42,y:269,font:regular,size:14});
  first.drawText('The excerpt retains its typography, frames and seal.',{x:42,y:236,font:regular,size:12});
  first.drawImage(seal,{x:471,y:37,width:105,height:105});
  first.drawText('NOTE VERTICALE',{x:22,y:63,font:regular,size:9,rotate:degrees(90)});
  first.pushOperators(pushGraphicsState(),concatTransformationMatrix(6,0,0,1,48,171));
  first.drawText('DNI: 23456781',{x:0,y:0,font:bold,size:11});
  first.pushOperators(popGraphicsState());
  const second=base.addPage(size), scan=document.createElement('canvas');scan.width=1240;scan.height=840;
  const ctx=scan.getContext('2d');
  ctx.fillStyle='#fefdf8';ctx.fillRect(0,0,1240,840);
  ctx.fillStyle='#172333';ctx.font='bold 48px Arial';ctx.fillText('SCANNED RECORD / ENSAYO DE ESCANEO',62,107);
  ctx.font='34px Arial';ctx.fillText('Correo: julia.montes@example.test',88,264);
  ctx.fillText('Texto público de control de calidad',88,346);
  ctx.drawImage(stamp,940,602,220,220);
  ctx.strokeStyle='#536279';ctx.lineWidth=5;ctx.strokeRect(29,26,1182,781);
  second.drawImage(await base.embedPng(scan.toDataURL('image/png')),{x:0,y:0,width:size[0],height:size[1]});
  base.setTitle('Fictitious source metadata');
  const src=await base.save({useObjectStreams:false});
  const file=(data,name='synthetic-certificate.pdf')=>new File([data],name);
  const values=['Julia Montes','23456781','julia.montes@example.test'];
  const source=await openNativePdf(file(src));
  const fail=[],verify=(pass,reason)=>{if(!pass)fail.push(reason);};
  const selected=values.map((value,index)=>{
    const label=['Nombre','DNI','Correo'][index];
    const occurrences=source.blocks.flatMap((block,blockIndex)=>{
      const start=block.indexOf(value);return start<0?[]:[{block:blockIndex,start,end:start+value.length}];
    });
    verify(occurrences.length===1,'Expected one occurrence for '+label);
    return {value,label,checked:true,occurrences};
  });
  const job=await Vault.make(file(src)),out=await JobEngine.prepare(source,selected,job);
  const unregistered=await openNativePdf(file(out.blob,'before-import.pdf'));
  verify(unregistered.blocks.reduce((n,block)=>n+JobEngine.references(block).length,0)===values.length,
    'Visible markers could not be read before importing the local job');
  verify(!unregistered.blocks.some(block=>values.some(value=>block.includes(value))),'Private value appeared before trusting local layout');
  job.envelope=out.envelope;await Vault.put('jobs',job);
  const reopen=await openNativePdf(file(out.blob,'masked.pdf'));
  const raw=await out.blob.arrayBuffer();
  const parsed=await PDFDocument.load(raw,{updateMetadata:false});
  verify(parsed.getCreator()==='Veilmark PDF raster layout 1'&&!parsed.getTitle(),'Initial metadata or creator mismatch');
  verify(reopen.blocks.reduce((n,block)=>n+JobEngine.references(block).length,0)===values.length,'Visible and selectable text references disagree');
  for(const value of values)verify(!reopen.blocks.some(block=>block.includes(value)),'Private data remained on selectable layer');
  const recovered=await JobEngine.restore(reopen,job);
  verify(recovered.complete&&recovered.count===values.length,'Native recovery could not restore all references');
  // A restored PDF intentionally lacks the work capsule. Its visible, placed values must
  // survive a new reader pass exactly rather than being guessed again by OCR.
  const standalone=await openNativePdf(file(recovered.blob,'restored.pdf'));
  verify(!standalone.jobId,'A standalone restored PDF carried a work identifier');
  for(const value of values)verify(standalone.blocks.some(block=>block.includes(value)),'Exact value lost on standalone reopen');
  verify(!standalone.blocks.some(block=>JobEngine.references(block).length),'A restored marker was still read');

  // The creator string by itself does not make an image or hidden text authoritative.
  const incoming=await PDFDocument.create(), incomingPage=incoming.addPage(size);
  const incomingFont=await incoming.embedFont(StandardFonts.Helvetica);
  incomingPage.drawImage(await incoming.embedPng(scan.toDataURL('image/png')),{x:0,y:0,width:size[0],height:size[1]});
  incomingPage.drawText('[DATO ZZ1]',{x:255,y:235,size:12,font:incomingFont,color:rgb(254/255,253/255,248/255)});
  incomingPage.drawText('Fixture hidden layer',{x:37,y:110,size:12,font:incomingFont,opacity:0});
  incoming.setCreator('Veilmark PDF raster layout 1');
  const untrusted=await openNativePdf(file(await incoming.save(),'untrusted.pdf'));
  verify(untrusted.blocks.some(block=>block.includes(values[2])),'Untrusted creator suppressed OCR of a scanned value');
  verify(!untrusted.blocks.some(block=>block.includes('[DATO ZZ1]')||block.includes('Fixture hidden layer')),
    'Non-printing input text was accepted as visible text');

  const pdfjs=await VisualFormats.pdfEngine();
  const load=async data=>pdfjs.getDocument({data,isEvalSupported:false}).promise;
  const before=await load(src.slice()),after=await load(new Uint8Array(raw.slice(0)));
  async function surface(doc,index){
    const p=await doc.getPage(index), viewport=p.getViewport({scale:2.5});
    const canvas=document.createElement('canvas');canvas.width=viewport.width;canvas.height=viewport.height;
    const context=canvas.getContext('2d',{alpha:false});
    await p.render({canvas,canvasContext:context,viewport}).promise;
    return {canvas,context,p};
  }
  const pixels=[], visibleText=[], transforms=[];
  const scanReader=await VisualFormats.ocrEngine(()=>{});
  try{
    for(let index=1;index<=2;index++){
      const left=await surface(before,index),right=await surface(after,index);
      const samples=index===1?[[70,44],[306,46],[485,320],[514,337],[18,315]]:[[47,37],[482,350],[507,371],[550,367],[299,200]];
      const equal=samples.filter(([x,y])=>{
        const a=left.context.getImageData(Math.round(x*2.5),Math.round(y*2.5),1,1).data;
        const b=right.context.getImageData(Math.round(x*2.5),Math.round(y*2.5),1,1).data;
        return [0,1,2].every(k=>Math.abs(a[k]-b[k])<=3);
      }).length;
      pixels.push(equal);
      verify(equal===samples.length,'Source pixels away from the edit changed on page '+index);
      const {data}=await scanReader.recognize(right.canvas);
      visibleText.push(data.text);
      const ops=await right.p.getOperatorList();
      for(const [i,op] of ops.fnArray.entries()){
        if(op!==pdfjs.OPS.transform)continue;
        const [a,b,c,d]=ops.argsArray[i], x=Math.hypot(a,b),y=Math.hypot(c,d);
        if(x<=2&&y<=2&&y>0)transforms.push(x/y);
      }
    }
  }finally{await scanReader.terminate();await before.destroy();await after.destroy();}
  for(const value of values)verify(!visibleText.some(block=>block.toLowerCase().includes(value.toLowerCase())),'Private text survived in pixels');
  const ratio=Math.max(...transforms);
  verify(ratio<=1.43,'Rendered text exceeds the bounded font aspect ratio');
  const files={};
  for(const [name,bytes] of [['fidelity-certificate-source.pdf',src],['fidelity-certificate-anon.pdf',new Uint8Array(raw)],['fidelity-certificate-restored.pdf',new Uint8Array(await recovered.blob.arrayBuffer())]]){
    const chunks=[];for(let at=0;at<bytes.length;at+=8192)chunks.push(String.fromCharCode(...bytes.subarray(at,at+8192)));
    files[name]=btoa(chunks.join(''));
  }
  return {failures:fail,files,sourcePages:source.blocks.length,references:out.count,recovered:recovered.count,
    graphicSamplesEqual:pixels,maxTextAspect:ratio,notices:source.notices};
}
