'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {AppDb}=require('../dist/store/db');
const {ConnectionManager}=require('../dist/store/connection');
const {sourcePreparationModule:legacy}=require('../dist/services/sourcePreparation');
const {currentPreparationModule:current,installedPreparationModule,invokePreparation,assertInstalledPreparationResult,
  requestPreparationProposal}=require('../dist/services/preparationInvocation');

const bytes=Buffer.from('PRIVATE source contents\nLine two');
const revision=Object.freeze({projectId:'privateProject',taskId:'privateTask',sourceId:'privateSource',revisionId:'revisionA',
  name:'PRIVATE filename.md',mimeType:'text/markdown',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
const pin=item=>({moduleId:item.id,moduleVersion:item.version,moduleDigest:item.digest});
const entries=['command','model','event'];

test('installed versions retain their separate grants and all current entry points issue identical local CPU results',async()=>{
  assert.equal(legacy.digest,'790adb8e6844ee7bac9de066164d074e68f2a0d78950114dd9d3387b3f1b5548','actual shipped parser digest');
  assert.equal(legacy.version,'1.0.0');assert.equal(current.version,'1.1.0');
  assert.notEqual(legacy.digest,current.digest);
  assert.equal(installedPreparationModule(legacy.version,legacy.digest),legacy);
  assert.equal(installedPreparationModule(current.version,current.digest),current);
  assert.equal(installedPreparationModule(legacy.version,current.digest),undefined);
  assert.equal(current.outputSchema.properties.moduleVersion.const,current.version);
  assert.equal(legacy.outputSchema.properties.moduleVersion.const,legacy.version);
  let reads=0,granted=true;
  const host={signal:new AbortController().signal,allows:candidate=>granted && JSON.stringify(candidate)===JSON.stringify(revision),
    read:()=>{reads++;return bytes;}};
  const results=[];
  for(const entry of entries){
    const result=await invokePreparation(pin(current),entry,revision,host);
    assertInstalledPreparationResult(revision,result);
    assert.throws(()=>assertInstalledPreparationResult(revision,{...result}));
    assert.throws(()=>assertInstalledPreparationResult({...revision,taskId:'other'},result));
    results.push(result);
  }
  assert.deepEqual(results[0],results[1]);assert.deepEqual(results[1],results[2]);
  assert.equal(results[0].moduleDigest,current.digest);assert.equal(results[0].units[1].text,'Line two');
  const old=await invokePreparation(pin(legacy),'event',revision,host);
  assertInstalledPreparationResult(revision,old);assert.equal(old.moduleDigest,legacy.digest);assert.equal(reads,4);
  for(const entry of ['command','model'])await assert.rejects(invokePreparation(pin(legacy),entry,revision,host));
  for(const entry of entries){
    await assert.rejects(invokePreparation({...pin(current),moduleDigest:legacy.digest},entry,revision,host));
    await assert.rejects(invokePreparation(pin(current),entry,{...revision,revisionId:'foreign'},host));
    granted=false;await assert.rejects(invokePreparation(pin(current),entry,revision,host));granted=true;
  }
  assert.equal(reads,4,'rejected entry, grant, pin and revision must not read bytes');
});

async function endpoint(t,protocol) {
  const calls=[];
  let mode='exact',beforeReply=()=>{};
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);calls.push({raw,body,url:req.url});beforeReply();
    if(mode==='unsupported'){res.writeHead(400);res.end('tool calling is not supported');return;}
    if(mode==='busy'){res.writeHead(503);res.end('busy');return;}
    const args=mode==='extra'?{revisionId:revision.revisionId,path:'PRIVATE'}:
      {revisionId:mode==='foreign'?'other':revision.revisionId};
    const name=mode==='other'?'scratch_read':'source_prepare';
    const tool=protocol==='openai'?{id:'proposal1',type:'function',function:{name,arguments:JSON.stringify(args)}}:
      {type:'tool_use',id:'proposal1',name,input:args};
    const tools=mode==='decline'?[]:mode==='two'?[tool,{...tool,id:'proposal2'}]:[tool];
    const text=mode==='decline'?'I decline.':'';
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify(protocol==='openai'?{choices:[{message:{role:'assistant',content:text,tool_calls:tools}}]}:
      {type:'message',content:text?[{type:'text',text}]:tools}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const parent=fs.realpathSync(os.tmpdir()),dir=fs.mkdtempSync(path.join(parent,'browser-chat-prepare-proposal-'));
  const db=await new AppDb(path.join(dir,'fixture.sqlite')).open();
  const url='http://127.0.0.1:'+server.address().port+'/v1';
  db.run('INSERT INTO connections(id,name,url,protocol,auth,models_json,created_at) VALUES(?,?,?,?,NULL,?,?)',
    ['test','Local marker',url,protocol,JSON.stringify([{id:'fixture-model',contextWindow:8192,maxOutputTokens:256}]),new Date().toISOString()]);
  const manager=new ConnectionManager({db}),route=manager.workRoute('test','fixture-model');
  t.after(async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await db.close();
    assert.equal(fs.realpathSync(dir),dir);assert.equal(path.dirname(dir),parent);fs.rmSync(dir,{recursive:true});
  });
  return {calls,manager,route,mode:next=>{mode=next;},beforeReply:fn=>{beforeReply=fn;}};
}

for(const protocol of ['openai','anthropic'])test(protocol+' advertises one exact metadata-only operation, rechecks scope, and never retries',async t=>{
  const fixture=await endpoint(t,protocol);
  let granted=true,beforeEffect=()=>{},reads=0;
  const allows=candidate=>granted&&Object.keys(revision).every(key=>candidate[key]===revision[key]);
  const stop=new AbortController(),effects=[];
  const control={signal:stop.signal,assertLive:()=>stop.signal.throwIfAborted(),
    async effect(details,start){effects.push(details);beforeEffect();if(!details.authorize())throw Error('Denied');return start();}};
  const ask=(module=pin(current),target=revision,route=fixture.route)=>requestPreparationProposal(module,target,route,control,allows,fixture.manager);
  const prepare=async()=>{if(await ask())return invokePreparation(pin(current),'model',revision,
      {signal:stop.signal,allows,read:()=>{reads++;return bytes;}});};
  assert.equal((await prepare()).moduleDigest,current.digest);assert.equal(reads,1);
  assert.equal(fixture.calls.length,1);assert.equal(effects.length,1);
  assert.equal(effects[0].operation,'work.proposePreparation');assert.equal(effects[0].destination,fixture.route.destination);
  const {body,raw,url}=fixture.calls[0];
  assert.equal(url,protocol==='openai'?'/v1/chat/completions':'/v1/messages');
  for(const secret of [revision.name,revision.sha256,revision.projectId,revision.taskId,revision.sourceId,'PRIVATE source contents','scratch_read','web_search']) {
    assert.equal(raw.includes(secret),false,secret);
  }
  assert.equal(body.model,fixture.route.modelId);assert.equal(body.max_tokens,192);
  assert.equal(body.tools.length,1);
  const tool=protocol==='openai'?body.tools[0].function:body.tools[0];
  assert.equal(tool.name,'source_prepare');
  assert.deepEqual(tool.parameters??tool.input_schema,{type:'object',properties:{revisionId:{type:'string',enum:[revision.revisionId]}},
    required:['revisionId'],additionalProperties:false});
  const content=body.messages.find(message=>message.role==='user').content;
  assert.deepEqual(JSON.parse(typeof content==='string'?content:content[0].text),{revisionId:revision.revisionId});
  granted=false;await assert.rejects(ask());granted=true;
  await assert.rejects(ask(pin(legacy)));await assert.rejects(ask({...pin(current),moduleDigest:legacy.digest}));
  await assert.rejects(ask(pin(current),{...revision,taskId:'other'}));
  await assert.rejects(ask(pin(current),{...revision,sibling:'PRIVATE'}));
  await assert.rejects(ask(pin(current),revision,{...fixture.route,destination:fixture.route.destination+'/wrong'}));
  beforeEffect=()=>{granted=false;};await assert.rejects(ask());granted=true;beforeEffect=()=>{};
  assert.equal(fixture.calls.length,1,'denied proposals disclose no schema or metadata');
  for(const mode of ['foreign','extra','other','two','unsupported','busy']){
    fixture.mode(mode);const before=fixture.calls.length;
    await assert.rejects(prepare());assert.equal(fixture.calls.length,before+1,mode);assert.equal(reads,1);
  }
  fixture.mode('decline');assert.equal(await prepare(),undefined);assert.equal(reads,1);
  fixture.mode('exact');fixture.beforeReply(()=>{granted=false;});
  await assert.rejects(prepare());assert.equal(reads,1);
  granted=true;fixture.beforeReply(()=>{});stop.abort();
  const before=fixture.calls.length;await assert.rejects(ask());assert.equal(fixture.calls.length,before);
});
