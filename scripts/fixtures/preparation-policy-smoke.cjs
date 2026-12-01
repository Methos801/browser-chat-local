'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto'),{performance}=require('node:perf_hooks');
const {AppDb}=require('../../dist/store/db'),{ConversationStore}=require('../../dist/store/conversations');
const {WorkStore}=require('../../dist/store/work'),{WorkPreparationStore,queueCommittedEvent}=require('../../dist/store/workPreparation');
const {WorkAnswerStore}=require('../../dist/store/workAnswer'),{WorkCheckpointStore}=require('../../dist/store/workCheckpoint'),{RunLedger}=require('../../dist/store/runLedger');
const {invokePreparation}=require('../../dist/services/preparationInvocation'),{readWorkEvidence,checkWorkCitations}=require('../../dist/services/workAnswer');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const {exportRollback}=require('../../dist/store/profileRollback');
const hash=x=>createHash('sha256').update(x).digest('hex');
const route={connectionId:'synthetic',modelId:'fixture',protocol:'openai',destination:'http://localhost:1199',accountGeneration:hash('synthetic')};
async function fixture(t) {
  const p=createLegacyProfile(),db=await new AppDb(p.databasePath).open(),history=new ConversationStore(db);
  const work=new WorkStore(db,p.directory,history),store=new WorkPreparationStore(db,work),answers=new WorkAnswerStore(db,work);
  t.after(async()=>{await db.close();p.cleanup();});
  const pin=store.versions().find(v=>v.moduleVersion==="1.1.0"),old=store.versions().find(v=>v.moduleVersion==="1.0.0");
  const base={preset:'automatic',commandEnabled:true,modelEnabled:true,eventEnabled:false,suggestLocal:false,paused:false,moduleVersion:pin.moduleVersion,moduleDigest:pin.moduleDigest};
  const file=content=>({name:'notes.md',mimeType:'text/markdown',bytes:Buffer.from(content)});
  const create=(key,draft,granted=true,content='First line\n42 units approved.')=>work.create({clientIntentId:key,selectionId:'pick-'+key,
    objective:'Review source notes.',completionCriterion:'Use line locators.',connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration,
    allowLocalPreparation:granted,prepareOnAttach:draft?.eventEnabled??true,...(draft?{preparationPolicy:{...base,...draft}}:{})},file(content),route);
  const request=(task,options={})=>{const policy=store.policy(task.id);return {projectId:task.projectId,taskId:task.id,sourceId:task.source.id,
    revisionId:task.source.revisionId,expectedPolicyRevision:policy.policyRevision,moduleDigest:policy.moduleDigest,clientIntentId:randomUUID(),...options};};
  const configure=(task,patch={})=>store.configure({...base,taskId:task.id,revisionId:task.source.revisionId,
    expectedPolicyRevision:store.policy(task.id).policyRevision,granted:true,running:'cancel',...patch});
  const parse=async c=>{
    const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=c;
    return invokePreparation(c,c.entry,{projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256},{signal:new AbortController().signal,
      allows:()=>store.allows(c),read:()=>{const b=work.readSource(projectId,taskId,sourceId,revisionId);store.noteRead(c,b.length);return b;}});
  };
  const finish=async()=>{const c=await store.next();assert.ok(c);const r=await parse(c);await store.complete(c,r);return c;};
  return {...p,db,store,work,history,answers,pin,old,base,create,configure,request,parse,finish};
}

test('offline model-enabled policy preserves local preparation and immutable proposal scope',async t=>{
  const p=await fixture(t);
  const task=await p.work.create({clientIntentId:'offline-policy',selectionId:'offline-policy-pick',objective:'Review',completionCriterion:'Cite',
    allowLocalPreparation:true,prepareOnAttach:true,preparationPolicy:{...p.base,eventEnabled:true}},
    {name:'notes.md',mimeType:'text/markdown',bytes:Buffer.from('offline evidence')},null);
  await p.finish();
  assert.equal(p.store.get(task.id).state,'success');
  assert.equal(p.store.get(task.id).effective.proposal.maxModelCalls,0);
  await p.work.setRoute(task.id,route);
  assert.equal(p.store.get(task.id).effective.proposal.maxModelCalls,0);
  await p.db.close(); await p.db.open();
  const reopened=new WorkPreparationStore(p.db,new WorkStore(p.db,p.directory,new ConversationStore(p.db)));
  assert.equal(reopened.get(task.id).effective.proposal.maxModelCalls,0);
});

test('three distinct authorized channels produce one bounded local receipt each; duplicate event and completed-request reuse never parse twice',async t=>{
  const p=await fixture(t);
  for(const entry of ['command','model','event']) {
    const task=await p.create(entry,{eventEnabled:entry==='event',preset:entry==='command'?'manual':'automatic'});
    const req=p.request(task);
    if(entry!=='event') assert.equal((await p.store.request(req,entry)).status,'queued');
    const job=p.store.get(task.id);
    for(let i=0;i<10;i++)assert.equal(queueCommittedEvent(p.db,job.eventId),false);
    await p.finish();
    const view=p.store.get(task.id);
    assert.equal(view.state,'success');assert.equal(view.origin.entry,entry);assert.deepEqual(view.receipt.origin,view.origin);
    assert.equal(view.origin.moduleDigest,p.pin.moduleDigest);assert.equal(view.receipt.destination,'local');
    assert.equal(view.receipt.modelCalls,0);assert.equal(view.receipt.externalRequests,0);assert.equal(view.receipt.bytesRead,task.source.size);
    assert.equal((await p.store.request(p.request(task),'command')).status,'reused');
    assert.equal(await p.store.next(),undefined);assert.equal(p.db.get('SELECT COUNT(*) n FROM work_preparation_jobs WHERE task_id=?',[task.id]).n,1);
  }
  assert.equal(p.db.get('SELECT COUNT(*) n FROM work_preparation_receipts').n,3);
});

test('Manual, Suggest, pause, expiry, destination and revision restrictions are checked before starting and before committing',async t=>{
  const p=await fixture(t),manual=await p.create('manual',{preset:'manual',eventEnabled:true});
  assert.equal(p.store.get(manual.id),undefined);
  assert.equal(p.store.advertises(p.request(manual)),false);assert.equal((await p.store.request(p.request(manual),'model')).status,'denied');
  const suggest=await p.create('suggest',{preset:'suggest',eventEnabled:true},false);
  assert.equal(p.store.get(suggest.id),undefined);assert.equal(p.store.policy(suggest.id).suggestion.expectedExternalRequests,0);
  await p.configure(suggest,{preset:'suggest',eventEnabled:true});
  assert.equal((await p.store.request(p.request(suggest),'command')).status,'queued');await p.finish();
  const cheap=await p.create('cheap',{preset:'suggest',eventEnabled:true,suggestLocal:true});await p.finish();
  assert.equal(p.store.get(cheap.id).origin.entry,'event');
  const restricted=await p.create('scoped',{});
  for(const entry of ['command','model']) for(const wrong of [{revisionId:manual.source.revisionId},{projectId:manual.projectId},{destination:'remote'},{url:'https://invalid.fixture'}]) {
    assert.equal(p.store.advertises(p.request(restricted,wrong)),false);
    assert.equal((await p.store.request(p.request(restricted,wrong),entry)).status,'denied');
  }
  const event=p.db.get('SELECT id FROM work_attachment_events WHERE task_id=?',[restricted.id]);
  assert.equal(queueCommittedEvent(p.db,event.id,'remote'),false);
  for(const entry of ['command','model','event']) {
    const task=await p.create('expiry-'+entry,{eventEnabled:entry==='event',expiresAt:new Date(Date.now()-1000).toISOString()});
    assert.equal(p.store.policy(task.id).granted,false);assert.equal(p.store.advertises(p.request(task)),false);
    if(entry!=='event')assert.equal((await p.store.request(p.request(task),entry)).status,'denied');
    assert.equal(p.store.get(task.id),undefined);assert.throws(()=>p.work.readSource(task.projectId,task.id,task.source.id,task.source.revisionId));
  }
  const expiring=await p.create('live-expiry',{eventEnabled:true,expiresAt:new Date(Date.now()+1200).toISOString()});
  const c=await p.store.next(),result=await p.parse(c);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(p.store.policy(expiring.id).expiresAt)-Date.now()+20)));
  assert.equal(p.store.allows(c),false);await assert.rejects(p.store.complete(c,result));assert.equal(p.store.get(expiring.id).state,'denied');
  await p.configure(restricted,{paused:true});
  assert.equal(p.store.advertises(p.request(restricted)),false);assert.equal((await p.store.request(p.request(restricted),'model')).status,'denied');
  assert.equal((await p.store.request(p.request(restricted),'command')).status,'queued');await p.finish();
  await p.configure(restricted,{preset:'off'});
  for(const entry of ['command','model'])assert.equal((await p.store.request(p.request(restricted),entry)).status,'denied');
});

test('the prior parser and its saved evidence remain pinned while a later explicit approval prepares unchanged bytes using version 1.1',async t=>{
  const p=await fixture(t),task=await p.create('old'),old=await p.store.next();
  assert.equal(old.moduleVersion,p.old.moduleVersion);const result=await p.parse(old);
  await p.configure(task,{running:'finish'});assert.equal(p.store.allows(old),true);await p.store.complete(old,result);
  const ask=(key)=>({taskId:task.id,branchId:task.branchId,expectedRevision:p.answers.state(task.id).headRevision,clientIntentId:key,revisionId:task.source.revisionId,
    routeGeneration:route.accountGeneration,question:'How many?',firstLine:1,lastLine:2});
  const original=await p.answers.begin(ask('old-answer'));
  const scope={projectId:task.projectId,taskId:task.id,sourceId:task.source.id,revisionId:task.source.revisionId,firstLine:1,lastLine:2};
  const read=(digest)=>readWorkEvidence(scope,{allows:q=>p.answers.canRead(q,digest),read:q=>p.answers.prepared(q,digest)});
  const firstEvidence=await read(original.resultSha256),markdown='42 [L2].';
  const version=await p.answers.save(original,markdown,firstEvidence,checkWorkCitations(markdown,firstEvidence));
  await p.answers.abandon(original,'cancelled');
  assert.equal((await p.store.request(p.request(task),'command')).status,'queued');await p.finish();
  const current=p.store.get(task.id);assert.equal(current.moduleVersion,'1.1.0');assert.notEqual(current.receipt.resultSha256,firstEvidence.resultSha256);
  const pinned=p.answers.pinnedPrepared(task.id,version.id,scope);assert.equal(pinned.result.moduleVersion,'1.0.0');assert.equal(pinned.resultSha256,version.read.resultSha256);
  const active=p.answers.prepared(scope);assert.equal(active.result.moduleVersion,'1.1.0');assert.equal(active.resultSha256,current.receipt.resultSha256);
  const cp=new WorkCheckpointStore(p.db,p.work,p.answers,new RunLedger(p.db)),checkpoint=await cp.current(task.id);
  assert.equal(checkpoint.ready,true);assert.equal(checkpoint.packet.source.resultSha256,pinned.resultSha256);
  const handoff=await cp.begin({taskId:task.id,checkpointId:checkpoint.packet.id,clientIntentId:'continue',connectionId:route.connectionId,modelId:route.modelId,
    routeGeneration:route.accountGeneration,question:'Continue.'},()=>route);
  assert.equal(handoff.run.resultSha256,pinned.resultSha256);assert.equal((await read(handoff.run.resultSha256)).resultSha256,pinned.resultSha256);
  await p.answers.abandon(handoff.run,'cancelled');
  const fresh=await p.answers.begin(ask('new-answer'));assert.equal(fresh.resultSha256,current.receipt.resultSha256);
  await p.answers.abandon(fresh,'cancelled');
  await p.db.close();await p.db.open();assert.equal(p.answers.pinnedPrepared(task.id,version.id,scope).resultSha256,firstEvidence.resultSha256);
  assert.equal(p.db.get('PRAGMA foreign_key_check'),undefined);
  await p.configure(task,{expiresAt:new Date(Date.now()-2000).toISOString()});
  assert.equal(p.answers.canReadPinned(task.id,version.id,scope),false);assert.equal(p.answers.version(task.id,version.id).canReviewSource,false);
  assert.throws(()=>p.work.readRetainedSource(task.projectId,task.id,task.source.id,task.source.revisionId));
  assert.throws(()=>p.answers.pinnedPrepared(task.id,version.id,scope));
});

test('a prior grant-only Work source can be approved later; changing policy does not synthesize an attachment start',async t=>{
  const p=await fixture(t),task=await p.work.create({clientIntentId:'historic',selectionId:'historic-selection',objective:'Review.',
    completionCriterion:'Cite a line.',connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration,
    allowLocalPreparation:true,prepareOnAttach:false},{name:'old.txt',mimeType:'text/plain',bytes:Buffer.from('Prior source')},route);
  // Remove only the P1.2 additions, retaining the P1.1 assignment, scoped grant, branch, revision and actual source bytes.
  for(const table of ['work_prepared_results','work_preparation_receipts','work_preparation_attempts','work_preparation_jobs','work_preparation_bindings','work_attachment_events']) p.db.run('DROP TABLE '+table);
  await p.db.close();await p.db.open();
  assert.equal(p.store.policy(task.id).policyRevision,0);
  await p.configure(task,{eventEnabled:true});
  assert.equal(p.store.get(task.id),undefined);
  const owner=p.db.get('SELECT * FROM work_attachment_events WHERE task_id=?',[task.id]);
  assert.equal(owner.kind,'source.selected');assert.equal(queueCommittedEvent(p.db,owner.id),false);
  assert.equal((await p.store.request(p.request(task),'command')).status,'queued');
  await p.finish();assert.equal(p.store.get(task.id).receipt.origin.entry,'command');
});

test('revoke, cancel, stale policy versions and expired follow-on grants cannot awaken a stopped job or admit its late result',async t=>{
  const p=await fixture(t),task=await p.create('pending',{eventEnabled:true});
  const policy=p.store.policy(task.id),job=await p.store.next(),result=await p.parse(job);
  await p.configure(task,{granted:false,running:'finish'});assert.equal(p.store.allows(job),false);
  await assert.rejects(p.store.complete(job,result));assert.equal(p.store.get(task.id).state,'denied');
  await assert.rejects(p.configure(task,{expectedPolicyRevision:policy.policyRevision}),/changed/);
  assert.equal(queueCommittedEvent(p.db,job.eventId),false);assert.equal(await p.store.next(),undefined);
  await p.configure(task,{});
  assert.equal((await p.store.request(p.request(task),'model')).status,'denied');
  assert.equal((await p.store.request(p.request(task),'command')).status,'queued');
  const fresh=await p.store.next();await p.store.cancel(task.id);assert.equal(p.store.allows(fresh),false);
  assert.equal((await p.store.request(p.request(task),'command')).status,'denied');
  assert.equal(p.db.get('SELECT COUNT(*) n FROM work_prepared_results').n,0);
  await p.db.close();await p.db.open();await p.store.recover();assert.equal(await p.store.next(),undefined);
});

test('sealed binding budgets, proposal account and notification preferences survive later policy changes and portable rollback',async t=>{
  const p=await fixture(t),task=await p.create('settings',{eventEnabled:true});
  const policy=p.store.policy(task.id),settings=policy.effective;
  assert.deepEqual(settings,{
    id:settings.id,format:1,provenance:'recorded',projectId:task.projectId,taskId:task.id,sourceId:task.source.id,revisionId:task.source.revisionId,
    moduleId:'source.prepare',moduleVersion:p.pin.moduleVersion,moduleDigest:p.pin.moduleDigest,policyRevision:1,
    debounceMs:0,cooldownMs:0,coalescing:'source-revision-module',workerConcurrency:1,timeoutMs:5000,
    maxSourceBytes:1048576,maxLineBytes:16384,maxLines:2048,maxResultUnits:2049,extraction:{destination:'local',maxModelCalls:0,maxNetworkRequests:0},
    proposal:{requiresExplicitRequest:true,maxModelCalls:1,route},resultLocation:'local-work-database',notification:'activity',
  });
  await p.finish();
  const receipt=p.store.get(task.id);
  assert.equal(receipt.origin.bindingSettingsId,settings.id);assert.deepEqual(receipt.effective,settings);
  assert.deepEqual(receipt.receipt.origin,receipt.origin);
  const present=()=>p.db.all('SELECT * FROM work_preparation_settings ORDER BY id');
  const sealed=present()[0];
  assert.equal(sealed.settings_sha256,hash(sealed.settings_json));assert.deepEqual(JSON.parse(sealed.settings_json),settings);
  assert.deepEqual(p.db.get('SELECT * FROM work_preparation_settings_jobs'),{job_id:receipt.jobId,settings_id:settings.id});
  for(const extra of [{maxSourceBytes:10},{debounceMs:900},{destination:'network'},{proposal:{maxModelCalls:2}},{effective:settings},{notifyOnCompletion:'all'}])
    await assert.rejects(p.configure(task,extra),/valid channels/);
  assert.deepEqual(present(),[sealed]);
  const changed=await p.configure(task,{paused:true,notifyOnCompletion:true});
  assert.notEqual(changed.effective.id,settings.id);assert.equal(changed.effective.notification,'in-app');
  assert.deepEqual(changed.effective.proposal,{requiresExplicitRequest:true,maxModelCalls:0});
  assert.equal((await p.store.request(p.request(task),'command')).status,'reused');assert.deepEqual(p.store.get(task.id),receipt);
  const notified=await p.create('notified',{eventEnabled:true,notifyOnCompletion:true});await p.finish();
  const optIn=p.store.get(notified.id);assert.equal(optIn.effective.notification,'in-app');assert.equal(optIn.receipt.origin.bindingSettingsId,optIn.effective.id);
  const original=p.db.all('SELECT * FROM work_preparation_receipts ORDER BY id');
  await p.db.close();await p.db.open();await p.store.recover();
  assert.deepEqual(p.store.get(task.id),receipt);assert.deepEqual(p.db.all('SELECT * FROM work_preparation_receipts ORDER BY id'),original);
  const out=createLegacyProfile();t.after(()=>out.cleanup());
  const bundle=await exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(out.directory,'bundle'));
  const portable=JSON.parse(fs.readFileSync(path.join(bundle.directory,'work.json'),'utf8')).tasks.find(t=>t.id===task.id);
  assert.deepEqual(portable.preparationPolicy.effective,changed.effective);
  assert.deepEqual(portable.revisions[0].preparationPolicy.history.map(h=>h.effective),[settings,changed.effective]);
  assert.deepEqual(portable.preparations[0].effective,settings);assert.equal(portable.preparations[0].receipt.origin.bindingSettingsId,settings.id);
  const copy=new (require('node:sqlite').DatabaseSync)(path.join(bundle.currentProfile,path.basename(p.databasePath)),{readOnly:true});
  try {
    const stored=copy.prepare('SELECT settings_json,settings_sha256 FROM work_preparation_settings JOIN work_preparation_settings_jobs ON settings_id=id WHERE job_id=?').get(receipt.jobId);
    assert.equal(stored.settings_json,sealed.settings_json);assert.equal(stored.settings_sha256,hash(stored.settings_json));
  } finally {copy.close();}
});

test('pre-settings migration links original historical jobs and policies without rewriting receipts or inventing unsupported module defaults',async t=>{
  const p=await fixture(t),legacy=await p.create('legacy-settings');await p.finish();
  const current=await p.create('policy-settings',{eventEnabled:true});await p.finish();await p.configure(current,{preset:'off'});
  const retired=await p.create('retired-settings');await p.finish();
  // Rebuild only the previous addon boundary, leaving the exact persisted legacy and policy job, receipt and result bytes intact.
  p.db.run('DROP TABLE work_preparation_settings_jobs');p.db.run('DROP TABLE work_preparation_settings');
  p.db.run('UPDATE work_preparation_jobs SET module_digest=? WHERE task_id=?',[hash('unavailable historical module'),retired.id]);
  const original=p.db.all('SELECT * FROM work_preparation_receipts ORDER BY id');
  const versions=p.db.all('SELECT * FROM work_preparation_policy_revisions ORDER BY task_id,policy_revision');
  await p.db.close();await p.db.open();await p.store.recover();
  const old=p.store.get(legacy.id),modern=p.store.get(current.id);
  assert.equal(old.effective.provenance,'legacy-defaults');assert.equal(old.effective.moduleVersion,'1.0.0');
  assert.equal(old.effective.notification,'activity');assert.equal(old.effective.proposal.maxModelCalls,0);
  assert.equal(old.effective.id,old.receipt.origin.bindingSettingsId);
  assert.equal(modern.effective.provenance,'reconstructed-policy');assert.equal(modern.effective.proposal.maxModelCalls,1);
  assert.deepEqual(modern.effective.proposal.route,route);assert.equal(modern.effective.id,modern.receipt.origin.bindingSettingsId);
  assert.equal(p.store.policy(current.id).effective.policyRevision,2);assert.equal(p.store.policy(current.id).effective.proposal.maxModelCalls,0);
  const unknown=p.store.get(retired.id);assert.equal(unknown.effective,undefined);assert.equal(unknown.receipt.origin.bindingSettingsId,undefined);
  const snapshots=()=>p.db.all('SELECT * FROM work_preparation_settings ORDER BY id');
  const restored=snapshots();assert.equal(restored.length,3);
  await p.db.close();await p.db.open();await p.store.recover();assert.deepEqual(snapshots(),restored);
  assert.deepEqual(p.db.all('SELECT * FROM work_preparation_receipts ORDER BY id'),original);
  assert.deepEqual(p.db.all('SELECT * FROM work_preparation_policy_revisions ORDER BY task_id,policy_revision'),versions);
  assert.throws(()=>p.db.run('UPDATE work_preparation_settings SET settings_json=? WHERE id=?',['{}',old.effective.id]),/immutable/i);
  p.db.run('DELETE FROM work_preparation_settings_jobs WHERE job_id=?',[old.jobId]);
  p.db.run('INSERT INTO work_preparation_settings_jobs(job_id,settings_id) VALUES(?,?)',[old.jobId,modern.effective.id]);
  assert.throws(()=>p.store.get(legacy.id),/scoped binding/);
});

test('bounded local report measures durable preparation, RSS sampling, event-loop delay and cold reopen',async t=>{
  const p=await fixture(t),initialSize=fs.statSync(p.databasePath).size,initialRss=process.memoryUsage.rss();
  let peakRss=initialRss,largestGap=0,last=performance.now(),writes=0;
  const flushTimes=[];
  const dbFlush=p.db.flushSync.bind(p.db);
  const physical=t.mock.method(p.db,'flushSync',()=>{const before=fs.statSync(p.databasePath,{bigint:true}).mtimeNs,start=performance.now();
    dbFlush();const elapsed=performance.now()-start;if(fs.statSync(p.databasePath,{bigint:true}).mtimeNs!==before){writes++;flushTimes.push(elapsed);}});
  const sample=setInterval(()=>{const time=performance.now();largestGap=Math.max(largestGap,time-last);last=time;peakRss=Math.max(peakRss,process.memoryUsage.rss());},5);
  const timings={small:[],larger:[]},lengths={small:1024,larger:256*1024};
  try {
    for(const size of ['small','larger'])for(let i=0;i<6;i++) {
      const line='evidence line '+i+' '+'.'.repeat(39)+'\n';
      const body=line.repeat(Math.ceil(lengths[size]/line.length)).slice(0,lengths[size]);
      const start=performance.now(),task=await p.create(size+i,{eventEnabled:true},true,body);
      await p.finish();timings[size].push(performance.now()-start);
      assert.equal(p.store.get(task.id).receipt.bytesRead,lengths[size]);
      peakRss=Math.max(peakRss,process.memoryUsage.rss());
      await new Promise(resolve=>setImmediate(resolve));
    }
  } finally {clearInterval(sample);physical.mock.restore();}
  const endSize=fs.statSync(p.databasePath).size;
  const sourceBytes=fs.readdirSync(path.join(p.directory,'work-content')).reduce((sum,name)=>sum+fs.statSync(path.join(p.directory,'work-content',name)).size,0);
  await p.db.close();const openStart=performance.now();await p.db.open();await p.store.recover();const reopenMs=performance.now()-openStart;
  const percentile=(samples,q)=>+samples.slice().sort((a,b)=>a-b)[Math.ceil(q*samples.length)-1].toFixed(1);
  t.diagnostic(JSON.stringify({platform:process.platform,node:process.version,samplesPerSize:6,sourceBytesPerTask:lengths,
    createThroughDurableReceiptMs:Object.fromEntries(Object.entries(timings).map(([k,v])=>[k,{p50:percentile(v,.5),p95:percentile(v,.95)}])),
    dbBytesBefore:initialSize,dbBytesAfter:endSize,contentBytes:sourceBytes,observedFileWrites:writes,successfulFlushMs:{p50:percentile(flushTimes,.5),p95:percentile(flushTimes,.95)},reopenAndRecoverMs:+reopenMs.toFixed(1),
    processRssAtStart:initialRss,sampledProcessRssHigh:peakRss,maxObservedEventLoopGapMs:+largestGap.toFixed(1)}));
});
