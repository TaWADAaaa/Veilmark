const assert = require('node:assert/strict');
require('../frontend/core.js');
require('../frontend/job-engine.js');
const text = new TextEncoder(), decode = new TextDecoder();
const key = crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
globalThis.Vault = {
  async seal(job,value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:text.encode(job.id)},await key,text.encode(JSON.stringify(value)));
    return Buffer.concat([iv,Buffer.from(bytes)]).toString('base64url');
  },
  async unseal(job,envelope) {
    const bytes=Buffer.from(envelope,'base64url');
    return JSON.parse(decode.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.subarray(0,12),additionalData:text.encode(job.id)},await key,bytes.subarray(12))));
  }
};
const testJob = {id:'2047AABBCCDDEEFF',tag:'VG'};
function doc(blocks,overrides={}) {
  return {blocks,ext:'txt',...overrides,async save(edits,opts) {
    assert.equal(opts.instruction,undefined);
    for(const row of edits) for(const edit of row) assert.ok(edit.start<edit.end,'all patches must have a positive physical span');
    return new Blob([blocks.map((block,index)=>Resguardo.replaceRanges(block,edits[index])).join('\n')]);
  }};
}
const occurrence=(block,start,end,label)=>({checked:true,label,occurrences:[{block,start,end}]});
async function run() {
  assert.equal(JobEngine.makeToken('VG',0,'Nombre'),'[PERSONA VG1]');
  assert.equal(JobEngine.makeToken('VG',1,'Fecha de nacimiento'),'[NACIMIENTO VG2]');
  assert.equal(JobEngine.makeToken('VG',2,'CUIL / CUIT'),'[CUIL/CUIT VG3]');
  assert.deepEqual(JobEngine.references('［ｃｏｒｒｅｏ ｖｇ１］ [[ VG 2 ]] ~~v g3~~ ∼vg4～ [DNI VG05] VG6 [Figura VG7]')
    .map(({tag,index,label})=>[tag,index,label]),[['VG',0,'CORREO'],['VG',1,undefined],['VG',2,undefined],['VG',3,undefined],['VG',-1,'DNI']]);
  const initial = doc(['Autora: Alice Doe. Literal [DNI GN3] y ~XY9~.', 'Número: 12345678']);
  const result=await JobEngine.prepare(initial,[occurrence(0,8,17,'Nombre'),occurrence(1,8,16,'DNI')],testJob);
  const output=await result.blob.text();
  assert.match(output,/\[PERSONA VG1\].*\[DATO VG2\].*\[DATO VG3\][\s\S]*\[DNI VG4\]/);
  for(const hidden of ['Alice Doe','[DNI GN3]','~XY9~','12345678']) assert.ok(!output.includes(hidden));
  const job={...testJob,envelope:result.envelope};
  const restored=await JobEngine.restore(doc(output.replace('[PERSONA VG1]','【person vg 1】')
    .replace('[DNI VG4]','[[ vg4 ]]').split('\n')),job);
  assert.equal(restored.complete,true);
  assert.equal(restored.count,4);
  assert.equal(await restored.blob.text(),initial.blocks.join('\n'));
  const partial=await JobEngine.restore(doc(['Author [vg1]. Original literal [VG2] and [VG3].','Number missing.']),job);
  assert.equal(partial.complete,false);
  assert.equal(partial.count,3);
  assert.equal(partial.missing[0].value,'12345678');
  assert.equal(partial.missing[0].sourceBlock,1);
  assert.match(partial.missing[0].context,/Número/);
  const inserted=await JobEngine.restore(doc(['Author [vg1]. Original literal [VG2] and [VG3].','Number missing.']),job,
    {placements:[{index:3,block:1,start:7,end:7,value:'12345678 '} ]});
  assert.equal(inserted.complete,true);
  assert.match(await inserted.blob.text(),/Number 12345678 missing\./);
  const end=await JobEngine.restore(doc(['Author [vg1]. Original literal [VG2] and [VG3].','😊']),job,
    {placements:[{index:3,block:1,start:2,end:2}]});
  assert.match(await end.blob.text(),/😊12345678/);
  await assert.rejects(JobEngine.restore(doc(['Author [vg1]. Original literal [VG2] and [VG3].','😊']),job,
    {placements:[{index:3,block:1,start:1,end:1}]}),/ubicación/);
  await assert.rejects(JobEngine.restore(doc(['Author [vg1]. Original literal [VG2] and [VG3].',' \t ']),job,
    {placements:[{index:3,block:1,start:1,end:1}]}),/fragmento de texto/);
  const foreign=await JobEngine.restore(doc(['Quote [VG1] and [VG1].', '[VG2] [VG3] [PHONE VG4] [DNI XX1]']),job);
  assert.equal(foreign.count,2);
  assert.equal(foreign.ambiguous.length,2);
  assert.equal(foreign.unknown.length,1);
  assert.ok(!String(await foreign.blob.text()).includes('Alice Doe'));
  assert.match(await foreign.blob.text(),/\[VG1\] and \[VG1\]/);
  const noMatch=await JobEngine.restore(doc(['Unrelated plain text']),job);
  assert.equal(noMatch.count,0);
  assert.equal(noMatch.blob,null);
  assert.equal(noMatch.complete,false);
  const confirmed=await JobEngine.restore(doc(['Unrelated plain text']),job,{allowEmpty:true});
  assert.equal(confirmed.count,0);
  assert.equal(await confirmed.blob.text(),'Unrelated plain text');
  const emptyJob={...testJob,envelope:await Vault.seal(testJob,{values:[],mirrors:[]})};
  assert.equal((await JobEngine.restore(doc(['Unknown file']),emptyJob)).complete,false);
  assert.equal((await JobEngine.restore(doc(['Correct file'],{jobId:testJob.id}),emptyJob)).complete,true);

  const legacyValues=['EXP-2047/26','Jane Doe','IF-2026-987654-APN'];
  const old={...testJob,envelope:await Vault.seal(testJob,{values:legacyValues,mirrors:[]})};
  const present=await JobEngine.restore(doc(['~~VG2~~','Footer EXP-2047/26.', 'Reference IF-2026-987654-APN.']),old);
  assert.equal(present.count,3);
  assert.deepEqual(present.present.map(item=>item.index),[0,2]);
  assert.equal(present.complete,true);
  assert.match(await present.blob.text(),/^Jane Doe/);
  const duplicated=await JobEngine.restore(doc(['Text 〔VG2〕','Footer EXP-2047/26.','Earlier exp-2047/26.','IF-2026-987654-APN']),old);
  assert.deepEqual(duplicated.missing.map(item=>item.index),[0]);
  assert.equal(duplicated.complete,false);
  const oldMirror={...testJob,envelope:await Vault.seal(testJob,{values:['Jane Doe','Someone else'],mirrors:[0]})};
  const mirrored=await JobEngine.restore(doc(['[PERSONA VG1]','Hola 【Nombre vg1】','[VG2]'],{mirrorPairs:[{source:0,target:1}]}),oldMirror);
  assert.equal(await mirrored.blob.text(),'Jane Doe\nHola Jane Doe\nSomeone else');
  const cross=await JobEngine.restore(doc(['[PERSONA VG1]','Hola 【Nombre vg1】','[VG2]'],{mirrorPairs:[{source:0,target:2}]}),oldMirror);
  assert.equal(cross.count,1);
  assert.equal(cross.missing[0].reason,'ambiguous');
  assert.match(await cross.blob.text(),/\[PERSONA VG1\]/);
  const zip = new Uint8Array(22);
  zip.set([80,75,5,6]);
  const marked = await JobEngine.zipComment(new Blob([zip]),{id:testJob.id,envelope:'cipher'});
  assert.equal(decode.decode(new Uint8Array(await marked.arrayBuffer()).slice(22)),'ANONYMIZER1:'+testJob.id+':cipher');
  assert.deepEqual(await JobEngine.zipComment(marked),{jobId:testJob.id,envelope:'cipher'});
  console.log('PASS brackets, encryption, literal collisions, partial recovery, manual graphemes, legacy markers, reported present values, CAT mirrors and instruction-free metadata');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
