'use strict';

// node scripts/chat-wait-desktop.cjs [--baseline] [--exe <unpacked product>]
// All test traffic goes to the disposable server below. No real account is necessary.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { browser } = require('./document-analysis-desktop.cjs');
const { withPackagedRenderer } = require('./p05-rollback-drill.cjs');
const q = JSON.stringify;
const HOUR = 3600000;
const model = 'fixture/analysis-model';
const composer = 'Array.from(document.querySelectorAll(\'textarea[aria-label="Message"]\')).find(e=>e.getClientRects().length)';
const prompts = {
  warm: 'Warm up the selected test chat.',
  custom: 'Hold this custom-deadline request until explicitly released.',
  unlimited: 'Hold this no-deadline request before sending any response headers.',
  short: 'Show an explicit short deadline in the current branch.',
  restored: 'Continue after restoring the saved no-deadline preference.',
  adapter: 'Hold a real provider connection for the timer instrumentation.',
  idle: 'Hold headers and then the body while checking real transport inactivity defaults.',
  queued: 'Cancel this waiting second chat before the provider receives it.'
};
const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
const write = (file,data) => fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');

async function startProvider(root){
  const calls = [], held = new Map(), errors = [];
  const giveJson = (res, data) => res.writeHead(200,{'content-type':'application/json'}).end(q(data));
  const frame = (res,delta,finish_reason=null) => res.write('data: '+q({model,choices:[{delta,finish_reason}]})+'\n\n');
  function complete(item){
    if(!item || item.res.destroyed) return;
    if(!item.res.headersSent) item.res.writeHead(200,{'content-type':'text/event-stream'});
    frame(item.res,{content:'The synthetic model completed its analysis.'},'stop');
    item.res.end('data: [DONE]\n\n');
  }
  const server = http.createServer(async (req,res) => {
    try {
      if(req.url==='/models'||req.url==='/v1/models') return giveJson(res,{data:[{id:model}]});
      if(req.url==='/api/v1/models') return giveJson(res,{models:[{key:model,max_context_length:65536}]});
      if(req.url==='/api/tags') return res.writeHead(404).end();
      if(req.url==='/fixture-received') return giveJson(res,calls);
      if(req.url.startsWith('/fixture-release/')){
        complete(held.get(req.url.slice('/fixture-release/'.length)));
        return giveJson(res,true);
      }
      if(req.method!=='POST'||req.url!=='/v1/chat/completions') throw Error('Unexpected route '+req.method+' '+req.url);
      let raw='';for await(const c of req) raw+=c;
      const body=JSON.parse(raw), content=body.messages.filter(message=>message.role==='user').at(-1)?.content;
      const key=Object.keys(prompts).find(k=>content===prompts[k]);
      assert.ok(key,'Unknown test question');assert.equal(body.model,model);
      const toolSchemas=(body.tools??[]).map(tool=>tool.function?.name??tool.name);
      const row={key,closed:false,toolCount:toolSchemas.length,toolSchemas,timeoutOnWire:Object.hasOwn(body,'timeout')};
      calls.push(row);
      const wireFile=path.join(root,'wire-calls.json');
      write(wireFile,calls);
      res.once('close',()=>{row.closed=true;write(wireFile,calls);});
      const item={res,row};held.set(key,item);
      if(key==='warm'||key==='restored') return complete(item);
      if(key==='custom'){
        res.writeHead(200,{'content-type':'text/event-stream'});
        frame(res,{reasoning_content:'Private synthetic model reasoning.'});
      }
      if(key==='idle'){
        await delay(1250);
        if(res.destroyed)return;
        res.writeHead(200,{'content-type':'text/event-stream'});
        frame(res,{reasoning_content:'Private synthetic reasoning.'});
        await delay(1250);
        complete(item);
      }
      // Other requests deliberately leave even the response headers pending.
    } catch(error){errors.push(String(error));if(!res.headersSent)res.writeHead(400);res.end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {server,calls,errors,origin:'http://127.0.0.1:'+server.address().port};
}

async function adapterTimer(origin,baseline){
  const { OpenAIChatAdapter } = require('../dist/protocol/openaiChat');
  const requested=[], original=AbortSignal.timeout;
  const controller=new AbortController();
  // Accelerate only the old five-minute wall clock in this isolated Node process.
  // Real fetch still connects to the loopback HTTP server; no product globals are changed.
  AbortSignal.timeout=function(ms){
    requested.push(ms);
    return original.call(AbortSignal,ms===300000?180:ms);
  };
  const cancel=setTimeout(()=>controller.abort(Error('Verifier completed held request')),850);
  try{
    const adapter=new OpenAIChatAdapter(origin+'/v1');
    const req={modelId:model,messages:[{role:'user',content:prompts.adapter}],foregroundTimeoutMs:HOUR,params:{timeout:HOUR},signal:controller.signal};
    let error;try{await adapter.chat(req,()=>{});}catch(cause){error=cause;}
    assert.ok(error);
    if(baseline){assert.ok(requested.includes(300000));assert.equal(controller.signal.aborted,false);}
    else {assert.equal(requested.includes(300000),false);assert.equal(controller.signal.aborted,true);}
    return {requestedMs:HOUR,signalTimerArguments:requested,callerAborted:controller.signal.aborted,result:String(error.message)};
  } finally {clearTimeout(cancel);AbortSignal.timeout=original;}
}

async function transportIdle(origin){
  const { Agent,getGlobalDispatcher,setGlobalDispatcher }=require('undici');
  const { OpenAIChatAdapter }=require('../dist/protocol/openaiChat');
  const previous=getGlobalDispatcher(),agent=new Agent({headersTimeout:100,bodyTimeout:100}),observations=[];
  const diagnostic=agent.compose(dispatch=>(options,handler)=>{
    observations.push({headersTimeout:options.headersTimeout,bodyTimeout:options.bodyTimeout});
    return dispatch(options,handler);
  });
  setGlobalDispatcher(diagnostic);
  const controller=new AbortController(),watchdog=setTimeout(()=>controller.abort(),7500);
  try{
    const adapter=new OpenAIChatAdapter(origin+'/v1'),started=Date.now();
    const answer=await adapter.chat({modelId:model,messages:[{role:'user',content:prompts.idle}],
      params:{timeout:100},foregroundTimeoutMs:0,signal:controller.signal},()=>{});
    assert.equal(answer.content,'The synthetic model completed its analysis.');
    assert.deepEqual(observations,[{headersTimeout:0,bodyTimeout:0}]);
    const elapsedMs=Date.now()-started;assert.ok(elapsedMs>=2400);
    return {testDispatcherDefaultMs:100,headersHeldMs:1250,bodyHeldMs:1250,elapsedMs,observations};
  }finally{clearTimeout(watchdog);setGlobalDispatcher(previous);await agent.close();}
}

async function select(h, selector, value){
  await h.ui(selector);
  await h.js('(()=>{const el=('+selector+');if(![...el.options].some(o=>o.value==='+q(value)+'))throw Error("Missing fixture choice");el.value='+q(value)+';el.dispatchEvent(new Event("change",{bubbles:true}));})()');
}
async function general(h){
  await h.click('Settings & memory');
  if(!await h.js('!!('+h.field('Context tokens')+')'))await h.click('Advanced settings');
}
async function handleLegacyLimits(h, baseline, state){
  const raw='document.querySelector(\'input[aria-label="Timeout (ms)"]\')';
  await general(h);await h.input(raw,String(HOUR));await h.click('Save settings');
  if(baseline){
    await h.ui('document.querySelector(".settings-feedback")?.innerText.includes("600000")','historic general upper bound');
    state.generalError=await h.js('document.querySelector(".settings-feedback").innerText');
    assert.notEqual((await h.api('getSettings')).timeoutMs,HOUR);
  }else await h.wait(async()=>(await h.api('getSettings')).timeoutMs===HOUR,'background configuration retains one hour');
  await h.click('Model roles');
  const roleSelect='document.querySelector(\'select[aria-label="Model role"]\')';
  await select(h,roleSelect,'primary');
  const routes='document.querySelector(\'select[aria-label="Assigned model"]\')';
  await h.ui('('+routes+')?.options.length>1','assign the fixture primary');
  const routeValue=await h.js('Array.from(('+routes+').options).find(o=>o.value&&!o.disabled).value');
  await select(h,routes,routeValue);await h.ui('!!('+h.button('Save role')+')','enabled save role');
  await h.input(raw,String(HOUR));await h.click('Save role');
  if(baseline){
    await h.ui('document.querySelector(".model-role-settings [role=alert]")?.innerText.includes("time limits")','historic primary upper bound');
    state.roleError=await h.js('document.querySelector(".model-role-settings [role=alert]").innerText');
    assert.notEqual((await h.api('getModelRole','primary')).limits.timeoutMs,HOUR);
  }else await h.wait(async()=>(await h.api('getModelRole','primary')).limits.timeoutMs===HOUR,'one-hour primary role saved');
  await h.click('Close');
}

async function waitPreference(h,mode,seconds,entry='settings'){
  if(entry==='settings')await h.click('Settings & memory');
  else await h.click('Conversation context');
  const picker='Array.from(document.querySelectorAll(\'[aria-label="Chat wait time"]\')).find(e=>e.getClientRects().length)';
  await select(h,picker,mode);
  if(mode==='custom')await h.input('Array.from(document.querySelectorAll(\'[aria-label="Chat timeout in seconds"]\')).find(e=>e.getClientRects().length)',String(seconds));
  await h.click('Save chat wait time');
  const expected=mode==='unlimited'?0:mode==='inherit'?undefined:seconds*1000;
  await h.wait(async()=>(await h.api('getSettings')).chatTimeoutMs===expected,'saved '+mode+' preference');
  await h.click('Close');
}
async function newTurn(h,key){
  await h.input(composer,prompts[key]);await h.click('Send');
  await h.wait(async()=>(await h.wire()).some(r=>r.key===key),'provider received '+key);
  const pane=await h.pane();
  await h.wait(async()=>(await h.api('runActivity',pane.sessionId,pane.branchId)).length>0,'durable run');
  const [latest]=await h.api('runActivity',pane.sessionId,pane.branchId);
  return {sessionId:pane.sessionId,branchId:pane.branchId,runId:latest.runId};
}
async function terminal(h,run,expected){
  let item;
  await h.wait(async()=>{
    item=(await h.api('runActivity',run.sessionId,run.branchId)).find(i=>i.runId===run.runId);
    return item?.state===expected;
  },'terminal '+expected);
  return {state:item.state,reason:item.reason,modelEffect:item.effects.find(e=>e.kind==='model')?.state};
}
async function desktop(stage,root,packaged){
  const h=await browser('wait '+stage,root,packaged);
  const stateFile=path.join(root,'state.json'),state=fs.existsSync(stateFile)?read(stateFile):{};
  if(stage==='baseline'||stage==='scope'){
    const connection=await h.api('connect',{url:h.origin+'/v1',name:'Wait test model'});assert.equal(connection.status,'connected');
    await h.reload();await h.ui('document.querySelector(\'select[aria-label="Model"]\')?.value==='+q(model),'selected model');
    await h.askChat(prompts.warm);
    if(stage==='scope'){
      const p=await h.pane(),[run]=await h.api('runActivity',p.sessionId,p.branchId);
      assert.equal(run.effectiveChatTimeoutMs,0,'Fresh foreground Chat defaults to waiting until Stop.');
      state.freshDefault={state:run.state,effectiveChatTimeoutMs:run.effectiveChatTimeoutMs};
    }
    await handleLegacyLimits(h,stage==='baseline',state);
    if(stage==='scope')await runLimits(h,state);
  }else{
    const callCount=(await h.wire()).length;
    assert.equal((await h.api('getSettings')).chatTimeoutMs,0);
    await h.click('Settings & memory');
    await h.ui('document.querySelector(\'[aria-label="Chat wait time"]\')?.value==="unlimited"','restored Unlimited mode');
    await h.click('Close');assert.equal((await h.wire()).length,callCount);
    state.restored=await terminal(h,await newTurn(h,'restored'),'completed');
  }
  write(stateFile,state);h.win?.close();
}
async function runLimits(h,state){
  await waitPreference(h,'custom',7200);
  state.custom=await newTurn(h,'custom');
  await h.ui('!!('+h.button('Stop')+')','Stop available during reasoning');
  await h.ui('/reasoning/i.test(document.querySelector(".activity-card")?.innerText??"")','visible model reasoning progress');
  await h.ui('/[1-9][0-9]*s/.test(document.querySelector(".activity-heading")?.innerText??"")','elapsed time while reasoning');
  assert.equal((await h.api('runActivity',state.custom.sessionId,state.custom.branchId))[0].state,'running');
  state.progress=await h.js('Array.from(document.querySelectorAll("[role=status],.activity-card")).filter(e=>e.getClientRects().length).map(e=>e.innerText).join(" ").trim().slice(0,1000)');
  assert.ok(!state.progress.includes('Private synthetic model reasoning.'));assert.match(state.progress,/reasoning/i);
  const firstPane=(await h.api('getChatPaneLayout')).activePaneId;
  await h.click('New tab');await h.wait(async()=>(await h.api('getChatPaneLayout')).activePaneId!==firstPane,'second pane opened');
  await h.input(composer,prompts.queued);await h.click('Send');
  let waiting,pane;
  await h.wait(async()=>{
    pane=await h.pane();if(!pane.sessionId)return false;
    [waiting]=await h.api('runActivity',pane.sessionId,pane.branchId);
    return waiting?.state==='queued';
  },'second same-host run queued');
  await h.click('Stop');
  state.queuedStop=await terminal(h,{...pane,runId:waiting.runId},'cancelled');
  assert.equal(state.queuedStop.modelEffect,undefined);
  const tabIndex=(await h.api('getChatPaneLayout')).panes.findIndex(p=>p.id===firstPane);
  await h.js('document.querySelectorAll(\'[aria-label="Chat tabs"] [role=tab]\')['+tabIndex+'].click()');
  await h.wait(async()=>(await h.api('getChatPaneLayout')).activePaneId===firstPane,'returned to first live request');
  await fetch(h.origin+'/fixture-release/custom');state.customStatus=await terminal(h,state.custom,'completed');
  await waitPreference(h,'unlimited',undefined,'context');
  state.unlimited=await newTurn(h,'unlimited');await h.ui('!!('+h.button('Stop')+')','Stop while waiting for headers');
  await h.click('Stop');state.stop=await terminal(h,state.unlimited,'cancelled');
  await h.wait(async()=>(await h.wire()).find(c=>c.key==='unlimited')?.closed,'provider closed on explicit Stop');
  await waitPreference(h,'custom',1);
  const before=Date.now();state.short=await newTurn(h,'short');state.shortStatus=await terminal(h,state.short,'cancelled');
  state.shortElapsedMs=Date.now()-before;
  assert.ok(state.shortElapsedMs>=500 && state.shortElapsedMs<10000);
  await h.ui('/timed out/i.test(document.body.innerText)','scope-specific timeout shown');
  await waitPreference(h,'unlimited');
}
async function launch(stage,root,executable){
  if(executable){
    await withPackagedRenderer(executable,path.join(root,'profile'),(evaluate,protocol)=>desktop(stage,root,{evaluate,protocol}));
  }else{
    const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,stage,root],{windowsHide:true,stdio:'inherit'});
    const timer=setTimeout(()=>child.kill(),100000);
    try{assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}),0,stage);}
    finally{clearTimeout(timer);}
  }
  console.log('PASS '+stage+' '+(executable?'packaged':'native'));
}
function inspectLedger(root,state,destination){
  const db=new DatabaseSync(path.join(root,'profile','browser-chat.sqlite'),{readOnly:true});
  try{
    const all=db.prepare("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'").all().map(row=>JSON.parse(row.value));
    const timing=key=>{
      const run=all.find(r=>r.runId===state[key].runId);assert.ok(run);
      return {deadlineMs:run.deadlineMs??null,fromStartMs:run.deadlineMs?run.deadlineMs-Date.parse(run.startedAt):null};
    };
    const custom=timing('custom'),unlimited=timing('unlimited'),short=timing('short');
    assert.ok(Math.abs(custom.fromStartMs-2*HOUR)<5000,'Physical lease records chosen two hours even with shorter role setting');
    assert.ok(unlimited.deadlineMs===null||unlimited.deadlineMs===0,'No wall-clock deadline in unlimited lease');
    assert.ok(Math.abs(short.fromStartMs-1000)<600,'Explicit short deadline in physical receipt');
    const effects=all.flatMap(run=>run.effects.map(effect=>({kind:effect.kind,operation:effect.operation,destination:effect.destination})));
    assert.ok(effects.every(effect=>effect.kind==='model'&&effect.operation==='chat'&&effect.destination===destination),
      'Only requested Chat submissions may appear in this profile: '+q(effects));
    return {custom,unlimited,short,effects};
  } finally{db.close();}
}
async function drive(){
  const exeIndex=process.argv.indexOf('--exe'),executable=exeIndex===-1?undefined:path.resolve(process.argv[exeIndex+1]);
  const baseline=process.argv.includes('--baseline'),root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-wait-'));
  const profile=path.join(root,'profile');fs.mkdirSync(profile);write(path.join(profile,'mcp.config.json'),{servers:{}});
  const p=await startProvider(root);write(path.join(root,'route.json'),{origin:p.origin});
  let complete=false;
  try{
    const adapter=await adapterTimer(p.origin,baseline);
    const transport=baseline?undefined:await transportIdle(p.origin);
    await launch(baseline?'baseline':'scope',root,executable);
    if(!baseline)await launch('reopen',root,executable);
    const state=read(path.join(root,'state.json')),ledger=baseline?undefined:inspectLedger(root,state,p.origin);
    assert.deepEqual(p.errors,[]);
    assert.equal(fs.existsSync(path.join(root,'unexpected-egress')),false);
    const expected=baseline?['adapter','warm']:['adapter','idle','warm','custom','unlimited','short','restored'];
    assert.deepEqual(p.calls.map(c=>c.key),expected);
    assert.ok(p.calls.every(c=>!c.timeoutOnWire),'Timeout transmitted as a provider parameter: '+q(p.calls));
    const file=path.join(__dirname,'../artifacts/chat-wait', (baseline?'baseline-':'')+(executable?'packaged':'native')+'.json');
    fs.mkdirSync(path.dirname(file),{recursive:true});write(file,{baseline,packaged:!!executable,state,adapter,transport,ledger,wire:p.calls});
    console.log('Reported '+file);complete=true;
  }finally{
    p.server.closeAllConnections();await new Promise(resolve=>p.server.close(resolve));
    if(complete)fs.rmSync(root,{recursive:true,force:true});else console.error('Disposable fixture retained at '+root);
  }
}
if(require.main===module||(process.versions.electron&&process.argv.some(arg=>path.resolve(arg)===__filename)))
  (process.versions.electron?desktop(...process.argv.slice(-2)):drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
