'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {randomUUID}=require('node:crypto');
const http=require('node:http');
const {Agent,setGlobalDispatcher,getGlobalDispatcher}=require('undici');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const {AppDb}=require('../../dist/store/db');
const {ConversationStore}=require('../../dist/store/conversations');
const {SettingsStore}=require('../../dist/store/settings');
const {RunLedger}=require('../../dist/store/runLedger');
const {ConnectionManager}=require('../../dist/store/connection');
const {ModelRoles}=require('../../dist/store/modelRoles');
const {OpenAIChatAdapter}=require('../../dist/protocol/openaiChat');
const {resolveChatTimeout,MAX_CHAT_TIMEOUT_MS}=require('../../dist/services/chatTimeout');
const effectiveChatTimeout=(...args)=>resolveChatTimeout(...args).timeoutMs;
const {optimizeSettings}=require('../../dist/agent/skills');

async function fixture(t){
  const profile=createLegacyProfile(),db=await new AppDb(profile.databasePath).open();
  t.after(async()=>{await db.close();profile.cleanup();});
  const history=new ConversationStore(db),session=history.create('local','fake').id,branch=history.snapshot(session).branchId;
  const ledger=new RunLedger(db),settings=new SettingsStore(db);
  return {db,history,session,branch,ledger,settings};
}
test('foreground wait precedence persists independently of tuning and background roles; long primary and General limits are supported',async t=>{
  const {db,settings}=await fixture(t);
  const historical={...settings.get(),automatic:false,timeoutMs:180000};delete historical.timeoutConfigured;
  db.run("INSERT OR REPLACE INTO skills(name,enabled,config_json) VALUES('settings',1,?)",[JSON.stringify(historical)]);
  assert.equal(effectiveChatTimeout(settings.get(),180000),0);
  settings.save({...settings.get(),timeoutMs:7200000});
  assert.equal(effectiveChatTimeout(settings.get(),180000),7200000);
  assert.equal(optimizeSettings(settings.get()).timeoutMs,7200000);
  assert.equal(effectiveChatTimeout(settings.get(),45000),45000);
  for(const override of [7200000,0]){
    settings.save({...settings.get(),chatTimeoutMs:override});assert.equal(effectiveChatTimeout(settings.get(),800),override);
  }
  assert.throws(()=>settings.save({...settings.get(),chatTimeoutMs:MAX_CHAT_TIMEOUT_MS+1}));
  assert.throws(()=>settings.save({...settings.get(),chatTimeoutMs:-1}));
  const {chatTimeoutMs,...rest}=settings.get();settings.save(rest);
  assert.equal(effectiveChatTimeout(settings.get(),800),800);
  db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
    ['local','fixture','http://127.0.0.1:12345/v1','openai','[{"id":"fake"}]',new Date().toISOString()]);
  const manager=new ConnectionManager({db,settings}),roles=new ModelRoles(db,(id,model)=>manager.workRoute(id,model));
  const route=manager.workRoute('local','fake'),input={...roles.get('primary'),route,expectedVersion:0};
  delete input.version;input.limits.timeoutMs=3600000;
  const saved=roles.save(input),pin=roles.pin('primary',saved.version,['user-text']);
  assert.equal(manager.previewContext({connectionId:'local',modelId:'fake',messages:[{role:'user',content:'Hi'}]},pin).effectiveChatTimeoutMs,3600000);
  settings.save({...settings.get(),timeoutMs:180000});
  assert.equal(effectiveChatTimeout(settings.get()),180000,'an explicitly selected General value equal to the historic default is preserved');
  let version=saved.version;
  for(const timeoutMs of [240000,240001,180000]){
    const changed=roles.save({...input,expectedVersion:version,limits:{...input.limits,timeoutMs}});version=changed.version;
    const bound=roles.pin('primary',version,['user-text']);
    for(const pin of [undefined,bound]){
      const req={connectionId:'local',modelId:'fake',messages:[{role:'user',content:'Historical branch'}]};
      const preview=manager.previewContext(req,pin);
      assert.equal(preview.effectiveChatTimeoutMs,timeoutMs);assert.equal(preview.effectiveChatTimeoutSource,'primary');
    }
    assert.deepEqual(manager.chatWait('other','fake'),{timeoutMs:180000,source:'general'});
    assert.deepEqual(manager.chatWait('local','other'),{timeoutMs:180000,source:'general'});
    settings.save({...settings.get(),chatTimeoutMs:0});
    assert.deepEqual(manager.chatWait('local','fake'),{timeoutMs:0,source:'chat'});
    const next={...settings.get()};delete next.chatTimeoutMs;settings.save(next);
  }
  assert.throws(()=>roles.save({...input,role:'reviewer'}),/time limits/);
});
test('unlimited foreground leases still honor Stop and restart and keep exact selected two-hour expiry',async t=>{
  const {db,history,session,branch,ledger}=await fixture(t);
  async function start(wait){
    const turn=history.acceptTurn(session,{branchId:branch,expectedRevision:history.snapshot(session,branch).revision,clientSendId:randomUUID()},{role:'user',content:'Synthetic turn'});
    const configured={timeoutMs:wait,source:'chat'};
    const lease=await ledger.start(session,branch,turn.runId,{signal:new AbortController().signal,kind:'chat',chatWait:configured});
    configured.timeoutMs=10;
    assert.deepEqual(lease.chatWait,{timeoutMs:wait,source:'chat'});
    assert.ok(Object.isFrozen(lease.chatWait));
    return lease;
  }
  const first=await start(0);await first.claim();
  const dbRow=()=>JSON.parse(db.get("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*' ORDER BY rowid DESC LIMIT 1").value);
  assert.equal(dbRow().deadlineMs,null);
  const clock=t.mock.method(Date,'now',()=>Date.parse('2100-01-01T00:00:00.000Z'));
  first.assertLive();clock.mock.restore();
  await ledger.cancel(session,branch,first.runId);assert.ok(first.signal.aborted);assert.throws(first.assertLive);
  const now=Date.now(),long=await start(7200000);
  assert.ok(dbRow().deadlineMs>=now+7200000&&dbRow().deadlineMs<=Date.now()+7200000);
  assert.equal(ledger.receipts(session,branch).find(r=>r.runId===long.runId).effectiveChatTimeoutMs,7200000);
  await long.claim();await long.finish('completed');
  await start(0);
  const resumed=new RunLedger(db);await resumed.recover();
  assert.equal(resumed.receipts(session,branch)[0].state,'interrupted');
  await assert.rejects(ledger.start(session,branch,randomUUID(),{kind:'role-review',deadlineMs:null,signal:new AbortController().signal}),/Invalid run limits/);
  await assert.rejects(ledger.start(session,branch,randomUUID(),{kind:'role-review',chatWait:{timeoutMs:0,source:'chat'},signal:new AbortController().signal}),/Invalid foreground Chat wait/);
  await assert.rejects(ledger.start(session,branch,randomUUID(),{kind:'chat',deadlineMs:null,chatWait:{timeoutMs:10,source:'chat'},signal:new AbortController().signal}),/Invalid foreground Chat wait/);
});
test('real loopback waits through delayed headers and a body gap despite a 50 ms dispatcher default; deadline and Stop abort pending responses',async t=>{
  const underlying=getGlobalDispatcher(),short=new Agent({headersTimeout:50,bodyTimeout:50});setGlobalDispatcher(short);
  const seen=[],server=http.createServer(async(req,res)=>{
    req.resume();
    const entered=seen.length;seen.push(req.url);
    if(entered!==0)return;
    await delay(1600);if(res.destroyed)return;
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: '+JSON.stringify({choices:[{delta:{content:'A'}}]})+'\n\n');
    await delay(1600);if(res.destroyed)return;
    res.end('data: '+JSON.stringify({choices:[{delta:{content:'B'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{setGlobalDispatcher(underlying);await short.destroy();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const adapter=new OpenAIChatAdapter('http://127.0.0.1:'+server.address().port+'/v1');
  const req={connectionId:'local',modelId:'fake',messages:[{role:'user',content:'Synthetic wait'}]};
  assert.equal((await adapter.chat({...req,foregroundTimeoutMs:0},()=>{})).content,'AB');
  const stop=new AbortController(),stalled=adapter.chat({...req,foregroundTimeoutMs:7200000,signal:stop.signal},()=>{});
  while(seen.length<2)await delay(10);
  stop.abort(Error('user stopped'));await assert.rejects(stalled,/user stopped/);
  await assert.rejects(adapter.chat({...req,foregroundTimeoutMs:100},()=>{}),/timed out|timeout/i);
  assert.equal(seen.length,3);
});

test('Work Ask and Continue share one foreground wait and receipt across the owner and transport',async t=>{
  const {db,settings,ledger,history,session,branch}=await fixture(t),durations=[];
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{durations.push(ms);return timeout(ms);});
  t.mock.method(global,'fetch',async()=>new Response(JSON.stringify({choices:[{message:{content:'fixture answer'},finish_reason:'stop'}]}),{headers:{'Content-Type':'application/json'}}));
  db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
    ['local','fixture','http://127.0.0.1:12345/v1','openai','[{"id":"fake"}]',new Date().toISOString()]);
  settings.save({...settings.get(),timeoutMs:7200000,chatTimeoutMs:0});
  const mgr=new ConnectionManager({db,settings}),route=mgr.workRoute('local','fake'),roles=new ModelRoles(db,(id,model)=>mgr.workRoute(id,model));
  const limits={...roles.get('primary').limits,timeoutMs:3600000},required=['user-text','source-excerpts','model-output','chat-history'];
  const assigned=roles.save({role:'primary',route,fallbacks:[],expectedVersion:0,permittedData:required,limits});
  const pin=roles.pin('primary',assigned.version,required);
  const prompt=[{role:'system',content:'Fixture.'},{role:'user',content:'An explicit question.'}];
  const nextRun=()=>history.acceptTurn(session,{branchId:branch,expectedRevision:history.snapshot(session,branch).revision,clientSendId:randomUUID()},{role:'user',content:'Work fixture'}).runId;
  for(const [operation,selected,role] of [['work.answer',0,undefined],['work.continue',9000000,pin]]){
    settings.save({...settings.get(),chatTimeoutMs:selected});
    const wait=mgr.chatWait('local','fake',role),runId=nextRun();
    const lease=await ledger.start(session,branch,runId,{kind:'work-answer',chatWait:wait,signal:new AbortController().signal});
    await lease.claim();
    assert.equal(ledger.receipts(session,branch).find(r=>r.runId===runId).effectiveChatTimeoutMs,selected);
    await mgr.workAnswer(route,prompt,lease,()=>true,operation,role);
    assert.equal(durations.length,selected?1:0,'only the owner schedules the selected deadline');
    if(selected)assert.ok(durations[0]>selected-1000&&durations[0]<=selected);
    durations.length=0;await lease.finish('completed');
  }
  const lease=await ledger.start(session,branch,nextRun(),{kind:'work-answer',chatWait:{timeoutMs:0,source:'chat'},signal:new AbortController().signal});
  await ledger.cancel(session,branch,lease.runId);assert.ok(lease.signal.aborted);
  const interrupted=await ledger.start(session,branch,nextRun(),{kind:'work-answer',chatWait:{timeoutMs:0,source:'chat'},signal:new AbortController().signal});
  const resumed=new RunLedger(db);await resumed.recover();
  assert.equal(resumed.receipts(session,branch).find(r=>r.runId===interrupted.runId).state,'interrupted');
});

test('foreground document intake has no elapsed timer and an in-flight parse can still be stopped',async t=>{
  const {prepareEditFiles}=require('../../dist/services/chatEditFiles'),scheduled=[];
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{scheduled.push(ms);return timeout(ms);});
  const data=new TextEncoder().encode('Explicitly attached sample.').buffer;
  const files={files:[{name:'sample.md',type:'text/markdown',data}]};
  const intent={branchId:'fixture',expectedRevision:0,clientSendId:randomUUID()},budget={maxChars:500,fits:()=>true};
  const stop=new AbortController();
  const pending=prepareEditFiles(files,intent,stop.signal,budget);stop.abort(Error('stop reading'));
  await assert.rejects(pending,/stop reading/);
  const complete=await prepareEditFiles(files,intent,new AbortController().signal,budget);
  assert.match(complete.suffix,/Explicitly attached sample/);assert.deepEqual(scheduled,[]);
});
