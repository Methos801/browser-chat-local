'use strict';

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const test=require('node:test');
const {AppDb}=require('../../dist/store/db');
const {ConversationStore}=require('../../dist/store/conversations');
const {WorkStore}=require('../../dist/store/work');
const {WorkPreparationStore}=require('../../dist/store/workPreparation');
const {WorkAnswerStore}=require('../../dist/store/workAnswer');
const {RunLedger}=require('../../dist/store/runLedger');
const {prepareWorkSource}=require('../../dist/services/sourcePreparation');
const {readWorkEvidence,checkWorkCitations}=require('../../dist/services/workAnswer');
const {exportRollback}=require('../../dist/store/profileRollback');
const {createLegacyProfile}=require('./legacy-profile.cjs');

const hash=x=>createHash('sha256').update(x).digest('hex');
const route={connectionId:'synthetic',modelId:'fixture',protocol:'openai',destination:'http://localhost:2048',accountGeneration:hash('fixture')};
const native=(text='fixture line\nThe earlier minutes approve 36 units.',name='minutes.md')=>({name,mimeType:'text/markdown',bytes:Buffer.from(text)});
const ask=(task,head,key='question')=>({taskId:task.id,branchId:task.branchId,expectedRevision:head,clientIntentId:key,
  revisionId:task.source.revisionId,routeGeneration:route.accountGeneration,question:'How many units did the minutes approve?',firstLine:1,lastLine:2});
const replacement=(task,key,overrides={})=>({taskId:task.id,expectedRevisionId:task.source.revisionId,clientIntentId:key,selectionId:'pick-'+key,
  allowLocalPreparation:true,prepareOnAttach:true,...overrides});

async function fixture(t) {
  const p=createLegacyProfile(),db=await new AppDb(p.databasePath).open(),history=new ConversationStore(db);
  const work=new WorkStore(db,p.directory,history),prep=new WorkPreparationStore(db,work),answers=new WorkAnswerStore(db,work),ledger=new RunLedger(db);
  t.after(async()=>{await db.close();p.cleanup();});
  const create=(key,file=native())=>work.create({clientIntentId:key,objective:'Review the minutes',completionCriterion:'Cite the approved amount.',
    selectionId:'intake-'+key,connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration,
    allowLocalPreparation:true,prepareOnAttach:true},file,route);
  const prepare=async()=>{
    const job=await prep.next();assert.ok(job);
    const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=job;
    const result=await prepareWorkSource({projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256},{
      allows:()=>prep.allows(job),signal:new AbortController().signal,
      read:()=>{const bytes=work.readSource(projectId,taskId,sourceId,revisionId);prep.noteRead(job,bytes.length);return bytes;}});
    await prep.complete(job,result);
  };
  return {...p,db,history,work,prep,answers,ledger,create,prepare};
}
function range(run){const {projectId,taskId,sourceId,revisionId,firstLine,lastLine}=run;return {projectId,taskId,sourceId,revisionId,firstLine,lastLine};}
function read(answers,run) {
  return readWorkEvidence(range(run),{allows:r=>answers.allows(run)&&answers.canRead(r),read:r=>answers.prepared(r)});
}
function historical(answers,task,version,request={projectId:task.projectId,taskId:task.id,sourceId:version.source.id,
  revisionId:version.revisionId,firstLine:version.read.firstLine,lastLine:version.read.lastLine}) {
  return readWorkEvidence(request,{allows:r=>answers.canReadPinned(task.id,version.id,r),read:r=>answers.pinnedPrepared(task.id,version.id,r)});
}

async function workflow(p,input,markdown='The minutes approve **36** units [L2].') {
  const run=await p.answers.begin(input);assert.equal(run.duplicate,false);
  const lease=await p.ledger.start(run.sessionId,run.branchId,run.runId,{kind:'work-answer',signal:new AbortController().signal,isAuthorized:()=>p.answers.allows(run)});
  await lease.claim();const evidence=await read(p.answers,run);
  const answer=await lease.effect({kind:'model',operation:'work.answer',destination:route.destination,external:true},async()=>markdown);
  const version=await lease.effect({kind:'file',operation:'work.saveMarkdown',destination:'local',external:false},
    ()=>p.answers.save(run,answer,evidence,checkWorkCitations(answer,evidence)));
  await lease.finish('completed');return {run,version,evidence};
}

test('one durable question and answer advance the owned branch twice, preserve exact Markdown, and replay offline',async t=>{
  const p=await fixture(t),task=await p.create('owner');await p.prepare();
  const input=ask(task,0), {version,run}=await workflow(p,input);
  assert.equal(p.answers.state(task.id).headRevision,2);
  assert.equal(version.sequence,1);assert.equal(version.sha256,hash(version.markdown));
  assert.equal(version.qaStatus,'valid');assert.equal(version.checks[0].check.support,'unassessed');
  assert.deepEqual(version.read.unitIds,['L1','L2']);assert.deepEqual(version.read.citedUnitIds,['L2']);
  assert.equal(version.route.accountGeneration,route.accountGeneration);assert.equal(version.source.sha256,task.source.sha256);
  assert.equal(p.db.get('SELECT task_id FROM branch_runs WHERE id=?',[run.runId]).task_id,task.id);
  assert.deepEqual(p.db.all('SELECT role FROM branch_transcript WHERE session_id=? ORDER BY position',[task.sessionId]).map(r=>r.role),['user','assistant']);
  assert.throws(()=>p.history.load(task.sessionId));assert.equal(p.history.list().some(h=>h.id===task.sessionId),false);
  assert.equal((await p.answers.begin(input,()=>{throw Error('route offline');})).versionId,version.id);
  await assert.rejects(p.answers.begin({...input,question:'different'}),/different/);
  await assert.rejects(p.answers.begin({...input,clientIntentId:'stale'}),/branch/);
  await assert.rejects(p.answers.begin(ask(task,2,'route-lost'),()=>{throw Error('offline');}),/offline/);
  assert.equal(p.answers.state(task.id).attempts.length,1);
  const imported=p.ledger.receipts(task.sessionId,task.branchId)[0];assert.equal(imported.kind,'work-answer');
  assert.deepEqual(imported.effects.map(e=>e.state),['confirmed','confirmed']);
  assert.throws(()=>p.db.run("UPDATE work_answer_versions SET markdown='edited'"),/immutable/);
  assert.throws(()=>p.db.run("UPDATE work_answer_checks SET check_json='{}'"),/immutable/);
  await p.db.close();await p.db.open();
  assert.deepEqual(p.answers.version(task.id,version.id),version);
  assert.equal((await p.answers.begin(input)).duplicate,true);
});

test('evidence ranges, direct QA and saved artifacts remain task scoped and cannot generate or overwrite a draft',async t=>{
  const p=await fixture(t),task=await p.create('one'),foreign=await p.create('two');await p.prepare();await p.prepare();
  const {version,evidence,run}=await workflow(p,ask(task,0));
  assert.throws(()=>p.answers.version(foreign.id,version.id));
  assert.equal(p.answers.canReadPinned(foreign.id,version.id,range(run)),false);
  assert.equal(p.answers.canReadPinned(task.id,version.id,{...range(run),lastLine:3}),false);
  const direct=await historical(p.answers,task,version);
  const x=await p.answers.saveCheck(task.id,version.id,'qa1',direct,checkWorkCitations(version.markdown,direct));
  assert.equal(x.checks.length,2);assert.equal(x.checks[0].origin,'on-demand');assert.equal(x.checks[0].checkerDigest.length,64);
  assert.equal((await p.answers.saveCheck(task.id,version.id,'qa1',direct,x.checks[0].check)).checks.length,2);
  const foreignRun=await p.answers.begin(ask(foreign,0));const siblingEvidence=await read(p.answers,foreignRun);
  await assert.rejects(p.answers.save(foreignRun,'wrong [L1]',evidence,checkWorkCitations('wrong [L1]',evidence)),/evidence/);
  await assert.rejects(p.answers.saveCheck(task.id,version.id,'qa2',siblingEvidence,x.checks[0].check),/evidence/);
  await assert.rejects(p.answers.saveCheck(task.id,version.id,'qa2',direct,{...x.checks[0].check,support:'proven'}));
  const invalid=await workflow(p,ask(task,2,'second'),'Unsupported locator [L9].');
  assert.equal(invalid.version.qaStatus,'invalid');assert.deepEqual(invalid.version.read.citedUnitIds,[]);
  assert.equal(p.answers.state(task.id).totalVersions,2);
  assert.equal(p.answers.state(task.id,1).versions[0].id,version.id);
  await p.answers.abandon(foreignRun,'failed');
});

test('selected source replacement fences late output, reuses unchanged bytes and preserves independently revocable historical QA',async t=>{
  const p=await fixture(t),task=await p.create('original');await p.prepare();
  const {version}=await workflow(p,ask(task,0));
  const held=await p.answers.begin(ask(task,2,'held')), old=await read(p.answers,held);
  const eq=replacement(task,'equal');
  assert.equal((await p.work.replaceSource(eq,native())).source.revisionId,task.source.revisionId);
  assert.equal(p.prep.get(task.id).attempt,1);
  const nextFile=native('Later minutes.\nApproved 42 units.','later.md'), next=replacement(task,'change');
  const changed=await p.work.replaceSource(next,nextFile);
  assert.equal(changed.source.id,task.source.id);assert.notEqual(changed.source.revisionId,task.source.revisionId);
  assert.deepEqual(await p.work.replayReplacement(next),changed);
  assert.deepEqual(await p.work.replaceSource(next,nextFile),changed);
  await assert.rejects(p.work.replaceSource(replacement(task,'stale'),nextFile),/changed/);
  assert.equal(p.answers.allows(held),false);assert.equal(p.answers.canRead(range(held)),false);
  await assert.rejects(p.answers.save(held,'outdated [L1]',old,checkWorkCitations('outdated [L1]',old)));
  await p.answers.abandon(held,'cancelled');
  assert.equal(p.prep.get(task.id).revisionId,changed.source.revisionId);await p.prepare();
  const stale=p.answers.version(task.id,version.id);assert.equal(stale.stale,true);assert.equal(stale.canReviewSource,true);
  const oldEvidence=await historical(p.answers,task,stale);assert.equal(oldEvidence.lines[1].text,'The earlier minutes approve 36 units.');
  const later=await workflow(p,ask(changed,p.answers.state(task.id).headRevision,'updated'),'The new source approves 42 [L2].');
  assert.equal(later.version.sequence,2);assert.equal(later.evidence.lines[1].text,'Approved 42 units.');
  await assert.rejects(p.answers.revokePinned(task.id,later.version.id),/current/);
  await p.answers.revokePinned(task.id,version.id);
  assert.equal(p.answers.version(task.id,version.id).canReviewSource,false);
  await assert.rejects(historical(p.answers,task,stale));
  await assert.rejects(p.answers.saveCheck(task.id,stale.id,'late',oldEvidence,checkWorkCitations(stale.markdown,oldEvidence)));
  assert.equal(p.answers.version(task.id,later.version.id).canReviewSource,true);
  const unbound=await p.work.replaceSource(replacement(changed,'unbound',{allowLocalPreparation:false,prepareOnAttach:false}),native('only saved'));
  assert.equal(p.prep.get(task.id),undefined);assert.equal(unbound.prepareOnAttach,false);
});

test('an acceptance write fault and an interrupted owned run cannot replay the provider or invent an answer',async t=>{
  const p=await fixture(t),task=await p.create('fault');await p.prepare();
  const input=ask(task,0);
  const fault=t.mock.method(p.db,'flush',async()=>{throw Error('Injected ENOSPC');});
  await assert.rejects(p.answers.begin(input),/ENOSPC/);fault.mock.restore();
  const prior=await p.answers.begin(input);assert.equal(prior.duplicate,true);assert.equal(prior.versionId,undefined);
  assert.equal(p.answers.state(task.id).attempts[0].state,'failed');
  const interrupted=ask(task,p.answers.state(task.id).headRevision,'shutdown');
  const run=await p.answers.begin(interrupted);
  const lease=await p.ledger.start(task.sessionId,task.branchId,run.runId,{kind:'work-answer',signal:new AbortController().signal});
  await lease.claim();assert.equal(p.answers.allows(run),true);
  await p.db.close();await p.db.open();
  const ledger=new RunLedger(p.db);await ledger.recover();
  assert.equal(p.answers.allows(run),false);assert.equal(p.answers.state(task.id).attempts[0].state,'interrupted');
  const repeated=await p.answers.begin(interrupted,()=>{throw Error('offline');});
  assert.equal(repeated.duplicate,true);assert.equal(repeated.versionId,undefined);
  assert.equal(p.answers.state(task.id).totalVersions,0);assert.equal(ledger.receipts(task.sessionId)[0].effects.length,0);
});

test('a failed Markdown flush is recoverable once under the same intent; changed physical evidence stops publication',async t=>{
  const p=await fixture(t),task=await p.create('disk');await p.prepare();
  const input=ask(task,0), run=await p.answers.begin(input), evidence=await read(p.answers,run);
  const markdown='Exactly one persisted version [L2].', check=checkWorkCitations(markdown,evidence);
  const fault=t.mock.method(p.db,'flush',async()=>{throw Error('Injected ENOSPC');});
  await assert.rejects(p.answers.save(run,markdown,evidence,check),/ENOSPC/);fault.mock.restore();
  const same=await p.answers.save(run,markdown,evidence,check);
  assert.equal(same.id,(await p.answers.begin(input)).versionId);
  assert.equal(p.answers.state(task.id).totalVersions,1);
  await p.answers.abandon(run,'cancelled');
  const later=await p.answers.begin(ask(task,p.answers.state(task.id).headRevision,'tamper'));
  const stillCurrent=await read(p.answers,later);
  fs.writeFileSync(path.join(p.directory,'work-content',task.source.sha256),Buffer.alloc(task.source.size,42));
  await assert.rejects(p.answers.save(later,markdown,stillCurrent,check),/bytes differ/);
  assert.equal(p.answers.state(task.id).totalVersions,1);
});

test('verified rollback carries old and new revision bytes, exact Markdown and all separately recorded QA',async t=>{
  const p=await fixture(t),target=createLegacyProfile();t.after(target.cleanup);
  const task=await p.create('archive');await p.prepare();
  const {version}=await workflow(p,ask(task,0));
  const older=await historical(p.answers,task,version);
  await p.answers.saveCheck(task.id,version.id,'explicit-check',older,checkWorkCitations(version.markdown,older));
  const updated=native('New version.\nThe committee approved 42.','edited.md');
  const changed=await p.work.replaceSource(replacement(task,'different'),updated);await p.prepare();
  const {version:second}=await workflow(p,ask(changed,2,'updated'),'42 units [L2].');
  const bundle=await exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'bundle'));
  const meta=JSON.parse(fs.readFileSync(path.join(bundle.directory,'work.json'),'utf8')).tasks[0];
  assert.equal(meta.answers.length,2);assert.equal(meta.preparations.length,2);
  assert.deepEqual(meta.revisions.map(r=>[r.name,r.sha256]),[['minutes.md',task.source.sha256],['edited.md',changed.source.sha256]]);
  for(const record of meta.answers) {
    const bytes=fs.readFileSync(path.join(bundle.directory,record.markdownPath));
    assert.equal(hash(bytes),record.sha256);
    assert.equal(hash(fs.readFileSync(path.join(bundle.directory,record.source.path))),record.source.sha256);
  }
  assert.equal(meta.answers[0].checks.length,2);assert.equal(meta.answers[0].stale,true);assert.equal(meta.answers[1].stale,false);
  const relocated=await new AppDb(path.join(bundle.currentProfile,path.basename(p.databasePath))).open();
  try {
    const work=new WorkStore(relocated,bundle.currentProfile,new ConversationStore(relocated)),answers=new WorkAnswerStore(relocated,work);
    assert.equal(answers.version(task.id,second.id).markdown,second.markdown);
    assert.equal((await historical(answers,changed,version)).lines[1].text,'The earlier minutes approve 36 units.');
  } finally {await relocated.close();}
});
