'use strict';
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const test=require('node:test');
const threads=require('node:worker_threads');
const {prepareWorkSource,assertPreparedResult,sourcePreparationModule,nativeWorkCatalog}=require('../dist/services/sourcePreparation');

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const source=(bytes,override={})=>({projectId:'p',taskId:'t',sourceId:'s',revisionId:'r',
  name:'minutes.md',mimeType:'text/markdown',size:bytes.length,sha256:sha(bytes),...override});
const host=(bytes,grants={})=>({signal:new AbortController().signal,allows:()=>true,read:()=>bytes,...grants});

test('installed native parser prepares stable line locators and identifies exact contributing bytes',async()=>{
  const lines=['\uFEFF# Minutes','café and 🖋','  ','line four','line five','line six','line seven',
    'Budget decision: approved 850 units.','line nine','\uFEFFinterior BOM','line eleven','Who owns delivery?'];
  const endings=['\r\n','\r','\n'];
  const bytes=Buffer.from(lines.map((line,i)=>line+endings[i%3]).join(''));
  const revision=source(bytes);
  const result=await prepareWorkSource(revision,host(bytes));
  assert.equal(nativeWorkCatalog['source.prepare'],sourcePreparationModule);
  assert.equal(sourcePreparationModule.license,'MIT');
  assert.equal(sourcePreparationModule.inputSchema.additionalProperties,false);
  assert.equal(sourcePreparationModule.outputSchema.properties.units.maxItems,sourcePreparationModule.limits.maxLines+1);
  assert.deepEqual(sourcePreparationModule.cost,{modelCalls:0,networkRequests:0});
  assert.deepEqual(sourcePreparationModule.eligibility.command,false);
  assert.match(result.moduleDigest,/^[0-9a-f]{64}$/);assert.equal(result.moduleDigest,sourcePreparationModule.digest);
  assert.equal(result.sourceSha256,sha(bytes));assert.deepEqual(result.coverage,{totalLines:12,extractedLines:11,blankLines:1,skippedLines:0});
  for(const [i,unit] of result.units.entries()){
    const raw=bytes.subarray(unit.byteStart,unit.byteEnd);
    assert.deepEqual(raw,Buffer.from(lines[i]));assert.equal(unit.sha256,sha(raw));
    assert.deepEqual([unit.firstLine,unit.lastLine],[i+1,i+1]);
    assert.equal(unit.unitId,'L'+(i+1));
  }
  assert.equal(result.units[0].text,'# Minutes');assert.equal(result.units[7].text,lines[7]);
  assert.equal(result.units[9].text,lines[9]);assert.equal(result.units[11].text,lines[11]);
  assert.equal(result.status,'success');assert.equal(result.units[2].status,'blank');
  assertPreparedResult(revision,result);
  assert.throws(()=>assertPreparedResult({...revision,name:'sibling.md'},result));
  assert.throws(()=>assertPreparedResult(revision,structuredClone(result)));
  assert.throws(()=>{result.units[0].text='replacement';});
  assert.throws(()=>{result.scope.taskId='other';});
  assert.throws(()=>{result.coverage.blankLines=0;});
});

test('blank, empty, malformed, oversized and compact tail ranges retain distinct evidence',async()=>{
  for(const [bytes,expected] of [[Buffer.alloc(0),0],[Buffer.from('\t\r\n  \n'),2]]){
    const result=await prepareWorkSource(source(bytes),host(bytes));
    assert.equal(result.status,'success');assert.equal(result.coverage.blankLines,expected);assert.equal(result.coverage.totalLines,expected);
  }
  const limits=sourcePreparationModule.limits;
  const bytes=Buffer.concat([Buffer.from([0xff,10,0,10]),Buffer.alloc(limits.maxLineBytes+1,98),
    Buffer.from('\nOK\n'+'\n'.repeat(limits.maxLines))]);
  const result=await prepareWorkSource(source(bytes),host(bytes));
  assert.equal(result.status,'partial');
  assert.deepEqual(result.units.slice(0,3).map(u=>u.reason),['invalid-utf8','binary-control','line-byte-limit']);
  assert.equal(result.units[3].text,'OK');
  assert.equal(result.units.length,limits.maxLines+1);
  const tail=result.units.at(-1);assert.equal(tail.reason,'unit-limit');
  assert.deepEqual([tail.firstLine,tail.lastLine],[limits.maxLines+1,limits.maxLines+4]);
  assert.equal(tail.unitId,'L'+tail.firstLine+'-L'+tail.lastLine);
  assert.equal(tail.sha256,sha(bytes.subarray(tail.byteStart,tail.byteEnd)));
  assert.equal(result.coverage.skippedLines,7);
  const full=Buffer.alloc(limits.maxBytes,10);
  const many=await prepareWorkSource(source(full),host(full));
  assert.equal(many.coverage.totalLines,full.length);assert.equal(many.coverage.blankLines,limits.maxLines);
  assert.equal(many.coverage.skippedLines,full.length-limits.maxLines);
  assert.equal(many.units.length,limits.maxLines+1);
  assert.equal(new Set(many.units.map(unit=>unit.unitId)).size,many.units.length);
  const oneTail=Buffer.alloc(limits.maxLines+1,10), tailRevision=source(oneTail);
  const firstPass=await prepareWorkSource(tailRevision,host(oneTail));
  const replay=await prepareWorkSource(tailRevision,host(oneTail));
  assert.equal(firstPass.units.at(-1).unitId,'L'+(limits.maxLines+1));
  assert.deepEqual(firstPass.units.map(unit=>unit.unitId),replay.units.map(unit=>unit.unitId));
  const invalid=Buffer.from([0xff]);
  const noText=await prepareWorkSource(source(invalid),host(invalid));
  assert.deepEqual(noText.coverage,{totalLines:1,extractedLines:0,blankLines:0,skippedLines:1});
});

test('scope, shape and cancellation fence the reader, child worker, and result publication',async t=>{
  const bytes=Buffer.from('private revision'),approved=source(bytes), reads=[],starts=[];
  const NativeWorker=threads.Worker;
  threads.Worker=class extends NativeWorker {
    constructor(file,options){
      assert.match(file,/sourcePreparationWorker\.js$/);
      assert.deepEqual(options.env,{});assert.deepEqual(options.execArgv,[]);
      super(file,options);starts.push(this.threadId);assert.ok(this.threadId>0);
    }
  };
  t.after(()=>{threads.Worker=NativeWorker;});
  const controller=new AbortController();
  let granted=true;
  const access=host(bytes,{signal:controller.signal,
    allows:r=>granted&&Object.keys(approved).every(key=>r[key]===approved[key]),read:r=>{reads.push(r.revisionId);return bytes;}});
  for(const rejected of [{...approved,projectId:'other'},{...approved,taskId:'other'},{...approved,revisionId:'old'},
      {...approved,sourceId:'sibling'},{...approved,sha256:'f'.repeat(64)},{...approved,path:'/unselected'},
      {...approved,size:sourcePreparationModule.limits.maxBytes+1},{...approved,mimeType:'text/plain'},Object.assign(Object.create({}),approved)]){
    await assert.rejects(prepareWorkSource(rejected,access));
  }
  await assert.rejects(prepareWorkSource({...approved,get name(){throw Error('Getter accessed');}},access),/exact stored/);
  assert.deepEqual([reads,starts],[[],[]]);
  const inFlight=prepareWorkSource(approved,access);
  assert.equal(starts.length,1);
  await assert.rejects(prepareWorkSource(approved,access),/busy/);
  assert.equal(reads.length,1);
  granted=false;
  await assert.rejects(inFlight,/scope|grant/);
  granted=true;
  await assert.rejects(prepareWorkSource(approved,{...access,read:()=>{granted=false;return bytes;}}),/grant/);
  assert.equal(starts.length,1);
  granted=true;
  const stopped=prepareWorkSource(approved,access);controller.abort(Error('Stopped by fixture'));
  await assert.rejects(stopped,/Stopped by fixture/);
  await assert.rejects(prepareWorkSource(approved,access),/Stopped by fixture/);
  assert.equal(starts.length,2);
  const wrong=Buffer.from('sibling revision');
  assert.equal(wrong.length,bytes.length);
  await assert.rejects(prepareWorkSource(approved,host(wrong)),/bytes differ/);
  const safe=await prepareWorkSource(approved,host(bytes));assert.equal(safe.units[0].text,'private revision');
});
test('a nonresponsive local worker reaches its declared deadline, terminates and releases its slot',{timeout:20000},async()=>{
  const NativeWorker=threads.Worker;
  let exit;
  threads.Worker=class extends NativeWorker {
    constructor(_file,options){
      // Only this fixture replaces the parser with an inert worker that never replies.
      super('setInterval(()=>{},1000)',{...options,eval:true});
      this.once('exit',code=>{exit=code;});
    }
  };
  const bytes=Buffer.from('selected');
  try { await assert.rejects(prepareWorkSource(source(bytes),host(bytes)),/timed out|timeout/i); }
  finally { threads.Worker=NativeWorker; }
  assert.equal(typeof exit,'number');
  const result=await prepareWorkSource(source(bytes),host(bytes));
  assert.equal(result.units[0].text,'selected');
});
