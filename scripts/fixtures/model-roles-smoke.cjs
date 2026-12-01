'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),{randomUUID}=require('node:crypto');
const {createLegacyProfile}=require('./legacy-profile.cjs'),{AppDb}=require('../../dist/store/db');
const {ConnectionManager}=require('../../dist/store/connection'),{ModelRoles,assertRoleData}=require('../../dist/store/modelRoles');
const {defaultRoleLimits}=require('../../dist/modelRoleTypes'),{RunLedger}=require('../../dist/store/runLedger');
const {ConversationStore}=require('../../dist/store/conversations'),{ChatBranchRoutes}=require('../../dist/store/chatBranchRoutes');
const {SettingsStore}=require('../../dist/store/settings');
const required=['source-excerpts','model-output','user-text'];
const control=()=>({signal:new AbortController().signal,assertLive(){},effect(_details,start){return start();}});
async function fixture(t){
  const profile=createLegacyProfile(),db=await new AppDb(profile.databasePath).open(),history=new ConversationStore(db),calls=[];
  let next=()=>({text:'The selected source says 42.'});
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);
    calls.push({url:req.url,body,bytes:Buffer.byteLength(raw)});
    const reply=await next();if(res.destroyed)return;
    if(reply.status){res.writeHead(reply.status).end();return;}
    const data=req.url.endsWith('/messages')?{model:reply.model,content:[{type:'text',text:reply.text}],usage:{input_tokens:23,output_tokens:reply.count??5}}:
      {model:reply.model,choices:[{message:{content:reply.text}}],usage:{prompt_tokens:23,completion_tokens:reply.count??5}};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
  for(const [id,protocol] of [['lead','openai'],['critic','anthropic']])db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
    [id,id,base+'/'+id+'/v1',protocol,JSON.stringify([{id,contextWindow:8192,maxOutputTokens:512}]),new Date().toISOString()]);
  const settings=new SettingsStore(db),mgr=new ConnectionManager({db,settings}),roles=new ModelRoles(db,(id,model)=>mgr.workRoute(id,model));
  const lead=mgr.workRoute('lead','lead'),critic=mgr.workRoute('critic','critic'),session=history.create('lead','lead').id,branch=history.snapshot(session).branchId;
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await db.close();profile.cleanup();});
  const save=(role,route,overrides={})=>roles.save({role,expectedVersion:roles.get(role).version,route,fallbacks:[],permittedData:required,limits:{...defaultRoleLimits},...overrides});
  return {db,history,mgr,roles,lead,critic,session,branch,settings,calls,save,reply:f=>{next=f;}};
}
test('versioned native policy leaves one-model setup empty, exposes optional roles on demand and narrows future sends',async t=>{
  const {db,roles,lead,critic,session,branch,save,calls,history}=await fixture(t);
  assert.deepEqual(roles.list().map(r=>r.role),['primary','compaction','worker','reviewer','vision','speech']);assert.equal(roles.forSession(session,lead),undefined);
  assert.throws(()=>roles.pin('reviewer',0,required));assert.throws(()=>roles.get('other'));
  for(const role of ['primary','compaction','worker','reviewer','vision','speech'])assert.equal(save(role,lead).version,1);
  save('embedding',lead);assert.ok(roles.list().some(r=>r.role==='embedding'));save('embedding',null);assert.ok(!roles.list().some(r=>r.role==='embedding'));
  assert.throws(()=>save('primary',critic,{expectedVersion:0}),/changed/);assert.throws(()=>save('primary',lead,{fallbacks:[lead]}));
  assert.throws(()=>save('primary',lead,{limits:{...defaultRoleLimits,maxInputBytes:0}}));
  const old=roles.pin('primary',1,required);roles.bindSession(session,old,branch);roles.recordRun(session,branch,'old-record',old);
  const user=history.acceptTurn(session,{branchId:branch,expectedRevision:0,clientSendId:randomUUID()},{role:'user',content:'First'});
  history.appendForRun(session,branch,user.runId,{role:'assistant',content:'First answer'});history.finishRun(session,branch,user.runId,'completed');
  const head=history.snapshot(session),sibling=history.forkAfter(session,branch,head.revision,head.messages[1].id,randomUUID()).branchId;
  assert.equal(roles.forSession(session,lead,sibling),undefined);roles.bindSession(session,old,sibling);roles.clearSessionBinding(session,sibling);
  assert.equal(roles.forSession(session,lead,sibling),undefined);
  save('primary',lead,{permittedData:['user-text'],limits:{...defaultRoleLimits,maxOutputTokens:31}});
  const current=roles.forSession(session,lead,branch);assert.equal(current.version,2);assert.equal(current.limits.maxOutputTokens,31);
  assert.throws(()=>assertRoleData(current,['source-excerpts']));assert.doesNotThrow(()=>assertRoleData(old,['source-excerpts']));
  assert.throws(()=>assertRoleData(structuredClone(old),required));assert.throws(()=>{old.permittedData.push('audio');});
  assert.deepEqual(roles.forRun(session,branch,'old-record'),old);
  save('primary',critic,{fallbacks:[lead]});assert.throws(()=>roles.forSession(session,lead,branch),/explicitly/);
  const explicit=roles.pin('primary',3,required,lead);roles.bindSession(session,explicit,branch);
  await db.close();await db.open();assert.deepEqual(roles.forSession(session,lead,branch).route,lead);
  assert.equal(calls.length,0);
});
test('approved text reviewer checks exact OpenAI + Anthropic wire budgets, provider identity, usage and explicit fallback',async t=>{
  const {db,roles,mgr,session,branch,lead,critic,save,calls,reply}=await fixture(t);
  const data={answer:'The total is 99.',evidence:'L8: The total is 42.',question:'Check the number.'};
  const initial=save('reviewer',critic,{fallbacks:[lead],limits:{maxInputBytes:2048,maxOutputTokens:16,timeoutMs:3000}});
  const pin=roles.pin('reviewer',initial.version,required),ledger=new RunLedger(db),run=randomUUID();
  const lease=await ledger.start(session,branch,run,{kind:'role-review',signal:new AbortController().signal,maxEffects:1});await lease.claim();
  roles.recordRun(session,branch,run,pin);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  reply(async()=>{entered.resolve();await release.promise;return {model:'reported-critic',text:'The source says 42.'};});
  const held=mgr.roleReview(pin,data,lease,()=>true);
  await entered.promise;save('reviewer',lead);release.resolve();const result=await held;
  assert.deepEqual(result,{text:'The source says 42.',reportedModel:'reported-critic'});
  roles.noteReportedModel(session,branch,run,result.reportedModel);await lease.finish('completed');
  const activity=ledger.receipts(session,branch)[0];assert.equal(activity.kind,'role-review');assert.equal(activity.effects.length,1);
  assert.equal(activity.effects[0].inputTokens,23);assert.equal(activity.effects[0].outputTokens,5);
  assert.equal(activity.effects[0].operation,'role.review');assert.equal(activity.effects[0].destination,new URL(critic.destination).origin);
  assert.equal(roles.reportedModel(session,branch,run),'reported-critic');assert.equal(roles.forRun(session,branch,run).version,1);
  const first=calls[0];assert.equal(first.url,'/critic/v1/messages');assert.equal(first.body.max_tokens,16);assert.equal(first.body.tools,undefined);
  for(const value of Object.values(data))assert.ok(JSON.stringify(first.body.messages).includes(value));assert.throws(()=>roles.pin('reviewer',1,required));
  assert.throws(()=>roles.pin('reviewer',2,required,critic));await assert.rejects(mgr.roleReview(pin,data,control(),()=>false));assert.equal(calls.length,1);
  const saved=save('reviewer',critic,{fallbacks:[lead],limits:{...initial.limits}}),fallback=roles.pin('reviewer',saved.version,required,lead);
  reply(()=>({text:'unknown reporter'}));assert.deepEqual(await mgr.roleReview(fallback,data,control(),()=>true),{text:'unknown reporter'});
  assert.equal(calls.at(-1).url,'/lead/v1/chat/completions');assert.equal(calls.at(-1).body.tools,undefined);
  const exact=calls.at(-1).bytes;let v=save('reviewer',lead,{limits:{...initial.limits,maxInputBytes:exact-1}});
  await assert.rejects(mgr.roleReview(roles.pin('reviewer',v.version,required),data,control(),()=>true),/limit/);assert.equal(calls.length,2);
  v=save('reviewer',lead,{limits:{...initial.limits,maxInputBytes:exact}});
  await mgr.roleReview(roles.pin('reviewer',v.version,required),data,control(),()=>true);assert.equal(calls.length,3);
  reply(()=>({text:'malformed quota response',count:17}));await assert.rejects(mgr.roleReview(roles.pin('reviewer',v.version,required),data,control(),()=>true),/output limit/);
  reply(()=>({status:503}));await assert.rejects(mgr.roleReview(fallback,data,control(),()=>true));assert.equal(calls.length,5,'one POST only, no implicit replacement');
  await mgr.removeConnection('critic');assert.throws(()=>roles.pin('reviewer',saved.version,required));await assert.rejects(mgr.roleReview(pin,data,control(),()=>true));
  assert.equal(calls.length,5);
});
test('ordinary primary Chat rejects unapproved evidence and history, caps the real wire and keeps memory/skills out',async t=>{
  const {db,roles,mgr,lead,session,branch,history,settings,save,calls}=await fixture(t);
  const v=save('primary',lead,{permittedData:['user-text'],limits:{...defaultRoleLimits,maxOutputTokens:9}});
  const pin=roles.pin('primary',v.version,['user-text']);settings.remember('fixture SECRET shared fact','user','shared');
  const historyRun=history.acceptTurn(session,{branchId:branch,expectedRevision:0,clientSendId:randomUUID()},{role:'user',content:'fixture'});
  new ChatBranchRoutes(db).bindRun(session,branch,historyRun.runId,lead);
  const req={connectionId:'lead',modelId:'lead',conversationId:session,branchId:branch,chatRunId:historyRun.runId,control:control(),messages:[{role:'user',content:'fixture'}]};
  assert.equal(mgr.previewContext(req,pin).reservedTokens,512+9);
  for(const messages of [[{role:'user',content:'fixture\n\nAttached minutes.md:\nprivate'}],[{role:'user',content:'fixture',images:[{type:'image',mimeType:'image/png',data:'abc'}]}],
    [{role:'user',content:'previous'},{role:'assistant',content:'earlier'},{role:'user',content:'fixture'}]])await assert.rejects(mgr.streamChat({...req,messages},()=>{},undefined,pin),/approval/);
  assert.equal(calls.length,0);await mgr.streamChat(req,()=>{},undefined,pin);
  assert.equal(calls.length,1);assert.equal(calls[0].body.max_tokens,9);assert.equal(calls[0].body.tools,undefined);
  assert.ok(!JSON.stringify(calls[0].body).includes('SECRET'));
});
test('selected worker evidence, manual compaction, and primary Work each enforce the approved data and destination',async t=>{
  const {db,roles,mgr,lead,critic,session,branch,save,calls,reply}=await fixture(t);
  reply(()=>({text:'The total of 42 is supported. The date remains open.',model:'wire-model'}));
  const finding=save('worker',critic,{permittedData:['user-text','source-excerpts']});
  const worker=roles.pin('worker',finding.version,['user-text','source-excerpts']),ledger=new RunLedger(db),run=randomUUID();
  const lease=await ledger.start(session,branch,run,{kind:'role-worker',signal:new AbortController().signal,maxEffects:1});await lease.claim();
  const selected={question:'Extract the approved total.',evidence:'Line 8 approves 42.'};
  await assert.rejects(mgr.roleFinding(worker,{...selected,answer:'Private lead statement'},lease,()=>true));
  await assert.rejects(mgr.roleReview(worker,{...selected,answer:'Private lead statement'},lease,()=>true));
  assert.equal(calls.length,0);const out=await mgr.roleFinding(worker,selected,lease,()=>true);
  assert.equal(out.reportedModel,'wire-model');assert.ok(!JSON.stringify(calls[0].body).includes('Private lead statement'));
  assert.equal(calls[0].body.tools,undefined);await lease.finish('completed');assert.equal(ledger.receipts(session,branch)[0].kind,'role-worker');
  const compaction=save('compaction',critic,{permittedData:['user-text','model-output','chat-history']});
  const compact=roles.pin('compaction',compaction.version,['chat-history','model-output']),prompt=[{role:'system',content:'Summarize the selected prefix.'},{role:'user',content:'user: approve 42\nassistant: Date remains open.'}];
  let actual;assert.match(await mgr.roleCompact(compact,prompt,control(),()=>true,id=>{actual=id;}),/date remains open/);assert.equal(actual,'wire-model');
  await assert.rejects(mgr.roleCompact(compact,[prompt[0],{role:'user',content:'user: source\n\nAttached confidential.md:\nprivate'}],control(),()=>true),/approval/);
  assert.equal(calls.length,2);
  const v=save('primary',lead,{permittedData:['user-text','source-excerpts'],limits:{...defaultRoleLimits,maxOutputTokens:27}});
  const primary=roles.pin('primary',v.version,['user-text','source-excerpts']),work=[{role:'system',content:'Answer this assignment.'},{role:'user',content:'Which line says 42?'}];
  await assert.rejects(mgr.workAnswer(critic,work,control(),()=>true,'work.answer',primary));await assert.rejects(mgr.workAnswer(lead,work,control(),()=>true,'work.continue',primary));
  actual=undefined;await mgr.workAnswer(lead,work,control(),()=>true,'work.answer',primary,id=>{actual=id;});
  assert.equal(actual,'wire-model');assert.equal(calls.at(-1).body.max_tokens,27);assert.equal(calls.length,3);
});
test('a role timeout stops a submitted reviewer without starting its approved fallback',async t=>{
  const {roles,mgr,lead,critic,save,calls,reply}=await fixture(t);
  const config=save('reviewer',lead,{fallbacks:[critic],limits:{...defaultRoleLimits,timeoutMs:600}});
  const pin=roles.pin('reviewer',config.version,required),release=Promise.withResolvers();
  reply(async()=>{await release.promise;return {text:'Late evidence'};});
  try{await assert.rejects(mgr.roleReview(pin,{answer:'A',evidence:'E',question:'Check.'},control(),()=>true));}
  finally{release.resolve();}
  assert.equal(calls.length,1);assert.equal(calls[0].url,'/lead/v1/chat/completions');
});
test('an unbound historical Chat under pressure does not substitute its primary for the configured compactor',async t=>{
  const {db,session,branch,critic,settings,save,calls}=await fixture(t);
  save('compaction',critic,{permittedData:['user-text','chat-history','model-output']});
  const context={apply:req=>req,compact:()=>{throw Error('Automatic compaction attempted using the primary');}};
  const mgr=new ConnectionManager({db,settings,context}),events=[];
  const req={connectionId:'lead',modelId:'lead',conversationId:session,branchId:branch,tools:[],messages:[
    {role:'user',content:'Old exchange. '.repeat(3400)},{role:'assistant',content:'Earlier answer'},{role:'user',content:'Next question'}]};
  await mgr.streamChat(req,event=>events.push(event));
  assert.ok(events.some(e=>e.type==='status'&&e.message.includes('approved role')));
  assert.equal(calls.length,1);assert.equal(calls[0].url,'/lead/v1/chat/completions');assert.equal(calls[0].body.messages.at(-1).content,'Next question');
});
