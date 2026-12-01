'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {readScopedScratch,readScratchForCommand} = require('../dist/agent/invocation');
const {buildInternalTools} = require('../dist/agent/internalTools');
const {runToolLoop} = require('../dist/agent/loop');
const {ToolsRegistry} = require('../dist/agent/registry');
const {OpenAIChatAdapter} = require('../dist/protocol/openaiChat');
const {ScratchPad} = require('../dist/services/scratchPad');

test('the same scratch read is denied before its byte handler from a command, model and synthetic native event', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'browserchat-entry-parity-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const scratch=new ScratchPad(dir);
  const filenames=['selected.txt','sibling.txt'];
  for(const name of filenames)scratch.save(name,'text/plain',new TextEncoder().encode(name+' private bytes').buffer);
  let selected='selected.txt';
  const files=()=>[selected];
  const allows=(op,args)=>op==='scratch_read' && (!args || files().includes(args.name));
  const authority={allows,files,onFileCreated(){throw Error('read-only fixture');}};
  const starts=[];
  const read=scratch.read.bind(scratch);
  scratch.read=name=>{starts.push(name);return read(name);};

  let requested;
  const wire=[];
  const server=http.createServer(async(req,res)=>{
    let source='';
    for await(const chunk of req)source+=chunk;
    const input=JSON.parse(source);
    wire.push(input);
    const result=input.messages.find(m=>m.role==='tool');
    const message=result?{role:'assistant',content:'Finished'}:{role:'assistant',tool_calls:[{
      id:'fixture-call',type:'function',function:{name:'scratch_read',arguments:JSON.stringify({name:requested})},
    }]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const registry=new ToolsRegistry();
  for(const tool of buildInternalTools({scratch,registry}))registry.register(tool);
  const adapter=new OpenAIChatAdapter('http://127.0.0.1:'+server.address().port+'/v1');
  const command=name=>readScratchForCommand(files,name,n=>scratch.read(n));
  // Only the fixture owns this listener and its grant. There is no renderer event or production event binding.
  const hostEvents=new EventEmitter();
  hostEvents.on('selected-file',({name,resolve,reject})=>readScopedScratch(authority,name,n=>scratch.read(n)).then(resolve,reject));
  const event=name=>new Promise((resolve,reject)=>hostEvents.emit('selected-file',{name,resolve,reject}));
  const model=async name=>{
    requested=name; wire.length=0;
    const output=[];
    await runToolLoop(adapter,{connectionId:'fixture',modelId:'fixture',messages:[{role:'user',content:'Read the named fixture.'}]},registry,
      e=>{if(e.type==='tool_result')output.push(e.result);},{authority});
    assert.equal(wire.length,2);
    assert.deepEqual(wire[0].tools.map(tool=>tool.function.name),['scratch_read']);
    assert.equal(output.length,1);
    return output[0];
  };

  await assert.rejects(command('sibling.txt'));
  assert.deepEqual(starts,[],'Command started the denied reader');
  assert.match(await model('sibling.txt'),/outside the current scope/);
  assert.deepEqual(starts,[],'Model started the denied reader');
  await assert.rejects(event('sibling.txt'));
  assert.deepEqual(starts,[],'Event started the denied reader');
  assert.ok(!JSON.stringify(wire).includes('sibling.txt private bytes'));

  for(const invoke of [command,model,event]){
    const before=starts.length;
    assert.match(String(await invoke('selected.txt')),/selected.txt private bytes/);
    assert.deepEqual(starts.slice(before),['selected.txt']);
  }
  selected='sibling.txt';
  await assert.rejects(command('selected.txt'));
  assert.match(await model('selected.txt'),/outside the current scope/);
  await assert.rejects(event('selected.txt'));
  assert.deepEqual(starts,['selected.txt','selected.txt','selected.txt'],'Earlier permission outlived its grant');
});
