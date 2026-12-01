'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),http=require('node:http');
const {randomUUID}=require('node:crypto');
const {AppDb}=require('../../dist/store/db'),{ConversationStore}=require('../../dist/store/conversations');
const {ChatBranchRoutes}=require('../../dist/store/chatBranchRoutes'),{ChatAccessStore}=require('../../dist/store/chatAccess');
const {ChatPolicy}=require('../../dist/store/chatPolicy'),{ConnectionManager}=require('../../dist/store/connection');
const {SettingsStore,chatMemoryScope}=require('../../dist/store/settings'),{ContextStore}=require('../../dist/store/context');
const {RunScheduler,capacityGroup}=require('../../dist/agent/runControl');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const user=text=>({role:'user',content:text});
async function fixture(t){
  const profile=createLegacyProfile(),db=await new AppDb(profile.databasePath).open(),history=new ConversationStore(db);
  t.after(async()=>{await db.close();profile.cleanup();});
  return {db,history,routes:new ChatBranchRoutes(db),access:new ChatAccessStore(db),settings:new SettingsStore(db),context:new ContextStore(db)};
}
function fork(history,session){
  const original=history.snapshot(session);
  const r=history.acceptTurn(session,{branchId:original.branchId,expectedRevision:original.revision,clientSendId:randomUUID()},user('original'));
  history.appendForRun(session,r.branchId,r.runId,{role:'assistant',content:'original response'});
  history.finishRun(session,r.branchId,r.runId,'completed');
  const head=history.snapshot(session);
  return history.forkAfter(session,head.branchId,head.revision,head.messages.at(-1).id,randomUUID()).branchId;
}
test('branch authorities isolate actual installed tool grants, destinations, owned files, private memories and legacy recaps',async t=>{
  const {db,history,access,settings,context}=await fixture(t),session=history.create('left','a').id;
  const root=history.snapshot(session).branchId,child=fork(history,session);
  const policy=new ChatPolicy(access,{servers:()=>[],schema:()=>undefined,generation:()=>'',nativeSearchGeneration:()=>'account',
    enabledSkills:()=>[],conversationExists:id=>!!history.get(id),scratchPath:name=>name});
  const provider='https://api.tavily.com/search',key=policy.view(session).operations[0].key;
  policy.update(session,[key],[provider]);access.claimFile(session,'original.md');
  const original=policy.authority({conversationId:session,branchId:root}),sibling=policy.authority({conversationId:session,branchId:child});
  assert.deepEqual(original.files(),['original.md']);assert.deepEqual(sibling.files(),[]);
  assert.equal(sibling.allows('scratch_read',{name:'original.md'}),false);
  assert.equal(original.allows('web_search',{url:provider,query:'x'}),true);assert.equal(sibling.allows('web_search'),false);
  assert.equal(sibling.allows('web_extract',{url:provider}),false);
  assert.throws(()=>access.claimFile(session,'original.md',child),/another branch/);
  assert.throws(()=>access.forgetFile(session,'original.md',child),/outside/);
  sibling.onFileCreated('sibling.md');assert.deepEqual(original.files(),['original.md']);assert.deepEqual(sibling.files(),['sibling.md']);
  assert.equal(access.owner('sibling.md'),session);
  assert.deepEqual(access.files(session,'foreign'),[]);assert.throws(()=>access.setDestinations(session,[provider],'foreign'));
  policy.update(session,[key],[provider],child);assert.equal(sibling.allows('web_search',{url:provider,query:'x'}),true);
  policy.update(session,[],[],child);assert.equal(sibling.allows('web_search'),false);assert.equal(original.allows('web_search'),true);
  settings.remember('Original budget marker','user',chatMemoryScope(session));settings.remember('Child budget marker','user',chatMemoryScope(session,child));
  assert.equal(settings.recall(session,root).some(f=>f.text==='Child budget marker'),false);
  assert.equal(settings.recall(session,child).some(f=>f.text==='Original budget marker'),false);
  const messages=history.load(session).concat(user('target'));
  await context.compact({conversationId:session,messages}); // historical unbranched recap.
  assert.equal(context.apply({conversationId:session,branchId:root,messages}).contextCompacted,true);
  assert.equal(context.apply({conversationId:session,branchId:child,messages}).contextCompacted,undefined);
  await db.close();await db.open();assert.deepEqual(sibling.files(),['sibling.md']);assert.deepEqual(original.files(),['original.md']);
  settings.forgetChatFacts(session);assert.equal(settings.recall(session,child).some(f=>f.text==='Child budget marker'),false);
  access.dropConversation(session);assert.deepEqual(access.files(session,root),[]);assert.deepEqual(access.files(session,child),[]);
});

async function endpoint(t,model){
  const calls=[],socket=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const json=JSON.parse(body);calls.push(json);
    if(state.gate){state.gate.enter.resolve();await state.gate.release.promise;}
    const response={choices:[{message:{role:'assistant',content:'Reply from '+model}}]};
    if(state.reports)response.model=model+'-observed';
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));
  });
  const state={gate:undefined,reports:true};await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{socket.closeAllConnections();await new Promise(resolve=>socket.close(resolve));});
  return {calls,state,url:'http://127.0.0.1:'+socket.address().port+'/v1'};
}
test('pinned streaming turns survive a future route choice, reject stale identities, and preserve attribution across reopen',async t=>{
  const {db,history,routes,settings,context}=await fixture(t),a=await endpoint(t,'a'),b=await endpoint(t,'b');
  for(const [id,server] of [['a',a],['b',b]])db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
    [id,id,server.url,'openai',JSON.stringify([{id,contextWindow:8192}]),new Date().toISOString()]);
  const mgr=new ConnectionManager({db,settings,context});
  const session=history.create('a','a').id,root=history.snapshot(session).branchId,child=fork(history,session),second=history.create('b','b').id;
  const one=mgr.chatRoute(session,root),two=mgr.workRoute('b','b');
  const start=(session,branch,route)=>{
    const turn=history.acceptTurn(session,{branchId:branch,expectedRevision:history.snapshot(session,branch).revision,clientSendId:randomUUID()},user('budget'));
    routes.bindRun(session,branch,turn.runId,route);
    return {conversationId:session,branchId:branch,chatRunId:turn.runId,connectionId:route.connectionId,modelId:route.modelId,messages:[user('budget')],tools:[]};
  };
  const req=start(session,root,one);assert.deepEqual(routes.get(session,root),one);assert.equal(routes.get(session,child),undefined);
  a.state.gate={enter:Promise.withResolvers(),release:Promise.withResolvers()};
  const held=mgr.streamChat(req,()=>{});
  try{
    await a.state.gate.enter.promise;
    routes.assign(session,root,two,one.accountGeneration);
    assert.deepEqual(mgr.chatRoute(session,root),two);assert.deepEqual(routes.active(session,root,req.chatRunId),one);
    assert.throws(()=>routes.bindRun(session,root,req.chatRunId,two),/earlier submission/);
    assert.throws(()=>routes.assign(session,root,one,one.accountGeneration),/changed/);
    assert.throws(()=>mgr.validateRoute({...req,branchId:child}),/active/);assert.throws(()=>routes.get(second,root),/belong/);
    assert.throws(()=>mgr.validateRoute({...req,connectionId:'b',modelId:'b'}),/route/);
    assert.equal(b.calls.length,0);
  }finally{a.state.gate.release.resolve();}
  assert.equal((await held).content,'Reply from a');assert.equal(routes.observation(session,root,req.chatRunId),'a-observed');
  history.finishRun(session,root,req.chatRunId,'completed');
  await assert.rejects(mgr.streamChat(req,()=>{}),/active/);assert.equal(a.calls.length,1);
  assert.deepEqual(mgr.chatRoute(session,child),one);
  const next=start(session,root,two);b.state.reports=false;
  await mgr.summarize(next);assert.equal(b.calls.length,1);assert.equal(routes.observation(session,root,next.chatRunId),undefined);
  history.finishRun(session,root,next.chatRunId,'completed');await db.close();await db.open();
  assert.deepEqual(routes.run(session,root,req.chatRunId),one);assert.equal(routes.observation(session,root,req.chatRunId),'a-observed');
  await mgr.removeConnection('b');assert.throws(()=>mgr.chatRoute(session,root));assert.deepEqual(routes.get(session,root),two);
  assert.deepEqual(mgr.chatRoute(session,child),one);

  const secondRoot=history.snapshot(second).branchId;routes.assign(second,secondRoot,one,null);
  const pin=start(second,secondRoot,one);
  const selected='Only this selected budget bundle.';
  settings.remember('budget PRIVATE SHARED marker','user','shared');
  settings.remember('budget PRIVATE sibling marker','user',session);
  const strict=new ConnectionManager({db,settings,context:{apply(){throw Error('Unexpected recap');},compact(){throw Error('Unexpected compaction');}},
    authority(){throw Error('Unexpected rights lookup');},library:{apply(){throw Error('Unexpected workflow');}}});
  a.state.gate=undefined;
  const request={...pin,messages:[user(selected)],chatBroadcast:true,tools:[{name:'foreign_tool',description:'',parameters:{}}]};
  const final=await strict.streamChat(request,()=>{});assert.equal(final.content,'Reply from a');
  assert.deepEqual(a.calls.at(-1).messages,[user(selected)]);assert.equal(a.calls.at(-1).tools,undefined);
  await assert.rejects(strict.streamChat({...request,messages:[user('hidden'),user(selected)]},()=>{}),/one approved/);assert.equal(a.calls.length,2);
  const scheduler=new RunScheduler(2),signal=new AbortController().signal,started=Promise.withResolvers(),release=Promise.withResolvers(),order=[];
  assert.equal(capacityGroup(one.destination),capacityGroup(two.destination));
  const running=scheduler.schedule(one.destination,'foreground',signal,async()=>{order.push('first');started.resolve();await release.promise;});
  await started.promise;const queued=scheduler.schedule(two.destination,'foreground',signal,async()=>order.push('second'));
  await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(order,['first']);release.resolve();await Promise.all([running,queued]);
  assert.deepEqual(order,['first','second']);
});
