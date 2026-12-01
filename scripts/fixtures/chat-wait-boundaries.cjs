'use strict';
// node scripts/fixtures/chat-wait-boundaries.cjs [--baseline]
// Exercise the compiled foreground run owner without launching Electron or waiting four minutes.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const http=require('node:http'),vm=require('node:vm'),{randomUUID,createHash}=require('node:crypto');
const {AppDb}=require('../../dist/store/db'),{SettingsStore}=require('../../dist/store/settings');
const {RunLedger}=require('../../dist/store/runLedger'),{ModelRoles}=require('../../dist/store/modelRoles');
const {ConversationStore}=require('../../dist/store/conversations'),{ConnectionManager}=require('../../dist/store/connection');
const {ChatBranchRoutes}=require('../../dist/store/chatBranchRoutes');
const {RunScheduler}=require('../../dist/agent/runControl');
const {ToolsRegistry}=require('../../dist/agent/registry');
const baseline=process.argv.includes('--baseline');

async function main(){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-wait-boundary-'));
  const mainFile=fs.readFileSync(path.join(__dirname,'../../dist/main.js'),'utf8');
  const ownerCode=/^async function runOwned\([^]*?^}/m.exec(mainFile)?.[0];assert.ok(ownerCode);
  const stopCode=/^async function stopOwned\([^]*?^}/m.exec(mainFile)?.[0];assert.ok(stopCode);
  assert.ok(ownerCode.includes('ledger.start(')&&ownerCode.includes('scheduler.schedule('));
  const routeRequests=[],behaviors=new Map();
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    assert.equal(req.url,'/v1/chat/completions');
    const body=JSON.parse(raw);routeRequests.push(body.model);
    assert.equal(Object.hasOwn(body,'timeout'),false);
    const behavior=behaviors.get(body.messages.findLast(m=>m.role==='user').content);
    if(behavior?.mode==='stop'||behavior?.mode==='expire'){
      res.once('close',behavior.closed.resolve);
      behavior.entered.resolve();
      return;
    }
    if(behavior?.mode==='retry'&&body.tools){
      res.writeHead(400).end('Tools are not supported');
      return;
    }
    if(behavior?.mode==='tool'&&!body.messages.some(m=>m.role==='tool')){
      assert.equal(body.tools?.[0].function.name,'fixture_tool');
      const toolCall={index:0,id:'fixture-call',function:{name:'fixture_tool',arguments:'{}'}};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({model:'timing',choices:[{delta:{tool_calls:[toolCall]},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({model:'timing',choices:[{delta:{content:'Receipt acknowledged.'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const endpoint='http://127.0.0.1:'+server.address().port+'/v1',rows=[];
  async function sample(label,globalMs,primaryMs,chatMs,expected,expectedSource,{bound=true,mode='complete'}={}){
    const dbPath=path.join(root,label+'.sqlite'),db=await new AppDb(dbPath).open();
    try{
      const tools=mode==='retry'||mode==='tool';
      const completes=mode==='complete'||tools;
      const registry=new ToolsRegistry();
      if(tools)registry.register({name:'fixture_tool',description:'Read synthetic fixture data.',parameters:{type:'object'},handler:async()=>'fixture tool result'});
      db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
        ['local','Local timing fixture',endpoint,'openai',JSON.stringify([{id:'timing',contextWindow:65536}]),new Date().toISOString()]);
      const settings=new SettingsStore(db),mgr=new ConnectionManager({db,settings,registry,
        authority:()=>({allows:name=>name==='fixture_tool',files:()=>[],onFileCreated(){}})});
      const roles=new ModelRoles(db,(id,m)=>mgr.workRoute(id,m)),route=mgr.workRoute('local','timing'),blank=roles.get('primary');
      const {version,...fields}=blank;
      roles.save({...fields,expectedVersion:version,route,limits:{...fields.limits,timeoutMs:primaryMs}});
      const pin=roles.pin('primary',roles.get('primary').version,['user-text','chat-history','model-output']);
      settings.save({...settings.get(),automatic:false,timeoutMs:globalMs,...(chatMs===undefined?{}:{chatTimeoutMs:chatMs})});
      if(!baseline&&chatMs===undefined)settings.update({kind:'chatWait',timeoutMs:null});
      const options=settings.get();
      assert.equal(options.timeoutMs,globalMs);assert.equal(pin.limits.timeoutMs,primaryMs);
      const history=new ConversationStore(db),ledger=new RunLedger(db),routes=new ChatBranchRoutes(db);
      const session=history.create('local','timing').id,head=history.snapshot(session);
      const message={role:'user',content:'Observe the time limit for '+label+'.'};
      const pending={mode,entered:Promise.withResolvers(),closed:Promise.withResolvers()};
      behaviors.set(message.content,pending);
      const run=history.acceptTurn(session,{branchId:head.branchId,expectedRevision:head.revision,clientSendId:randomUUID()},message);
      routes.bindRun(session,run.branchId,run.runId,route);
      const scheduler=new RunScheduler();
      const {execute,stop}=vm.runInNewContext('({execute:('+ownerCode+'),stop:('+stopCode+')})',{
        closing:false,ownedRuns:new Map(),ledger,history,db,settings,Date,Math,Error,
        scheduler
      });
      const capacity=Promise.withResolvers();
      const blocker=mode==='queue'?scheduler.schedule(endpoint,'maintenance',new AbortController().signal,()=>capacity.promise):undefined;
      const owner={session,branch:run.branchId,run:run.runId,controller:new AbortController()};
      const selected=baseline?pin.limits.timeoutMs:mgr.chatWait('local','timing',bound?pin:undefined);
      const events=[];
      const calls=[],realTimeout=AbortSignal.timeout,previousCount=routeRequests.length;
      AbortSignal.timeout=function(ms){calls.push(ms);return realTimeout.call(AbortSignal,ms);};
      try{
        const work=execute(owner,'chat',endpoint,()=>{
          if(!baseline)settings.update({kind:'chatWait',timeoutMs:5000});
        },control=>mgr.streamChat({
          connectionId:'local',modelId:'timing',conversationId:session,branchId:run.branchId,chatRunId:run.runId,
          messages:[message],control,...(tools?{toolNames:['fixture_tool']}:{})
        },event=>events.push(event),undefined,bound?pin:undefined),undefined,selected);
        if(completes){
          assert.equal((await work).content,'Receipt acknowledged.');
        }else if(mode==='stop'){
          await Promise.race([pending.entered.promise,work]);
          await stop(session,run.branchId,run.runId);
          await assert.rejects(work,/stopped/);
          await pending.closed.promise;
        }else{
          const phase=mode==='queue'?' in the queue':' from the start of the run';
          await assert.rejects(work,new RegExp('timed out after '+expected/1000+' seconds'+phase));
          if(mode==='expire'){
            assert.equal(routeRequests.length,previousCount+1,'Provider received the request before expiry');
            await pending.closed.promise;
          }
        }
      }finally{
        AbortSignal.timeout=realTimeout;
        capacity.resolve();
        await blocker;
        behaviors.delete(message.content);
      }
      assert.equal(routeRequests.length,previousCount+(mode==='queue'?0:tools?2:1));
      const receipt=JSON.parse(db.all("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'")[0].value);
      const observed=receipt.deadlineMs===null?0:receipt.deadlineMs-Date.parse(receipt.startedAt);
      assert.ok((baseline?Math.abs(observed-expected)<=100:observed===expected),'Persisted lease '+label+' '+observed+' vs '+expected);
      assert.equal(receipt.state,completes?'completed':'cancelled');
      if(!completes)assert.equal(receipt.reason,mode==='stop'?'Run stopped.':'Run deadline expired.');
      if(mode==='tool')assert.equal(events.find(event=>event.type==='tool_result')?.result,'fixture tool result');
      if(!baseline){
        assert.equal(receipt.effectiveChatTimeoutMs,expected);
        assert.equal(receipt.effectiveChatTimeoutSource,expectedSource);
        const activity=ledger.receipts(session,run.branchId).find(item=>item.runId===run.runId);
        assert.equal(activity.effectiveChatTimeoutMs,expected);
        assert.equal(activity.effectiveChatTimeoutSource,expectedSource);
        const context=events.find(event=>event.type==='context')?.info;
        if(mode==='queue')assert.equal(context,undefined);
        else{
          assert.equal(context?.effectiveChatTimeoutMs,expected);
          assert.equal(context?.effectiveChatTimeoutSource,expectedSource);
        }
        assert.equal(calls.length,expected===0?0:1,'A single run timer covers the actual HTTP request in '+label);
        if(expected)assert.ok(calls[0]<=expected&&calls[0]>expected-100,'Timer starts at the saved absolute deadline in '+label);
      }
      rows.push({label,generalSaved:options.timeoutMs,primarySaved:pin.limits.timeoutMs,ordinaryOverride:chatMs??null,
        effectiveMs:baseline?null:receipt.effectiveChatTimeoutMs,effectiveSource:receipt.effectiveChatTimeoutSource,physicalLeaseFromStartMs:observed,signalTimersMs:calls,state:receipt.state});
    }finally{await db.close();}
  }
  try{
    for(const ms of [239999,240000,240001]){
      await sample('general-'+ms,ms,180000,undefined,baseline?180000:ms,'general');
      await sample('primary-'+ms,180000,ms,undefined,baseline?180000:ms,'primary');
      await sample('paired-'+ms,ms,ms,undefined,ms,'primary');
      if(!baseline)await sample('explicit-'+ms,180000,180000,ms,ms,'chat');
    }
    if(!baseline){
      await sample('long',240000,180000,7200000,7200000,'chat');
      await sample('unlimited',240000,240000,0,0,'chat');
      await sample('inherited-default',180000,180000,undefined,0,'default');
      await sample('unbound-exact-primary',180000,240001,undefined,240001,'primary',{bound:false});
      await sample('stop-active-transport',240000,240000,0,0,'chat',{mode:'stop'});
      await sample('expire-active-transport',240000,240000,800,800,'chat',{mode:'expire'});
      await sample('expire-before-capacity',240000,240000,120,120,'chat',{mode:'queue'});
      await sample('provider-retry',240000,240000,240001,240001,'chat',{bound:false,mode:'retry'});
      await sample('tool-round',240000,240000,7200000,7200000,'chat',{bound:false,mode:'tool'});
    }
    const target=path.join(__dirname,'../../artifacts/chat-wait');fs.mkdirSync(target,{recursive:true});
    fs.writeFileSync(path.join(target,(baseline?'baseline-':'')+'boundaries.json'),JSON.stringify({
      method:'Actual compiled runOwned function, scheduler, SQLite store, ConnectionManager and loopback HTTP provider. Timeouts recorded at construction.',
      compiledRunOwnerSha256:createHash('sha256').update(ownerCode).digest('hex'),rows,modelCalls:routeRequests.length},null,2)+'\n');
    console.log(rows.length+' independent settings/role/lease/wire cases passed');
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
