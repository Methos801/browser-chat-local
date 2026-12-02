'use strict';
const assert=require('node:assert/strict'),test=require('node:test');
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const {AppDb}=require('../../dist/store/db'),{ConversationStore}=require('../../dist/store/conversations');
const {WorkStore}=require('../../dist/store/work'),{WorkPreparationStore}=require('../../dist/store/workPreparation');
const {WorkAnswerStore}=require('../../dist/store/workAnswer'),{RunLedger}=require('../../dist/store/runLedger');
const {WorkCheckpointStore,assertCheckpointPacket}=require('../../dist/store/workCheckpoint');
const {prepareWorkSource}=require('../../dist/services/sourcePreparation');
const {readWorkEvidence,checkWorkCitations}=require('../../dist/services/workAnswer');
const {exportRollback}=require('../../dist/store/profileRollback'),{createLegacyProfile}=require('./legacy-profile.cjs');

const hash=x=>createHash('sha256').update(x).digest('hex'), route=n=>({connectionId:'fixture-'+n,modelId:'model-'+n,protocol:'openai',
  destination:'http://localhost:'+(14000+n),accountGeneration:hash('fixture-'+n)});
const first=route(1),second=route(2),third=route(3);
const file=text=>({name:'minutes.md',mimeType:'text/markdown',bytes:Buffer.from(text)});
async function fixture(t) {
  const p=createLegacyProfile(),db=await new AppDb(p.databasePath).open(),history=new ConversationStore(db),work=new WorkStore(db,p.directory,history);
  const answers=new WorkAnswerStore(db,work),ledger=new RunLedger(db),cp=new WorkCheckpointStore(db,work,answers,ledger),prep=new WorkPreparationStore(db,work);
  t.after(async()=>{await db.close();p.cleanup();});
  const task=await work.create({clientIntentId:'create',objective:'Record the budget.',completionCriterion:'Include its citation.',selectionId:'selected',
    connectionId:first.connectionId,modelId:first.modelId,routeGeneration:first.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true},file('Minutes\nBudget approved: 42 units.'),first);
  async function prepare() {
    const c=await prep.next();assert.ok(c);const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=c;
    const revision={projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256};
    const res=await prepareWorkSource(revision,{signal:new AbortController().signal,allows:()=>prep.allows(c),
      read:()=>{const bytes=work.readSource(projectId,taskId,sourceId,revisionId);prep.noteRead(c,bytes.length);return bytes;}});
    await prep.complete(c,res);
  }
  await prepare();
  const ask=(id='original')=>({taskId:task.id,branchId:task.branchId,expectedRevision:answers.state(task.id).headRevision,clientIntentId:id,
    revisionId:work.get(task.id).source.revisionId,routeGeneration:first.accountGeneration,question:'What was approved?',firstLine:1,lastLine:2});
  async function evidence(run) {
    const {projectId,taskId,sourceId,revisionId,firstLine,lastLine}=run;
    return readWorkEvidence({projectId,taskId,sourceId,revisionId,firstLine,lastLine},{allows:req=>answers.allows(run)&&answers.canRead(req),read:req=>answers.prepared(req)});
  }
  async function save(run,chosen,text,finishReason,budget) {
    const l=await ledger.start(run.sessionId,run.branchId,run.runId,{kind:'work-answer',signal:new AbortController().signal,isAuthorized:()=>answers.allows(run)});await l.claim();
    const read=await evidence(run);
    await l.effect({kind:'model',operation:'work.answer',destination:chosen.destination,external:true},async()=>text);
    const v=await l.effect({kind:'file',operation:'work.saveMarkdown',destination:'local',external:false},()=>answers.save(run,text,read,checkWorkCitations(text,read),finishReason,budget));
    await l.finish('completed');return v;
  }
  const begin=await answers.begin(ask()),version=await save(begin,first,'Recorded 42 units [L2].');
  const current=await cp.current(task.id);
  const continueInput=(packet,id,chosen=second)=>({taskId:task.id,checkpointId:packet.id,clientIntentId:id,connectionId:chosen.connectionId,
    modelId:chosen.modelId,routeGeneration:chosen.accountGeneration,question:'Explain the cited budget decision.'});
  return {...p,db,work,answers,task,ledger,cp,prepare,ask,evidence,save,version,current,continueInput};
}

test('transactional checkpoint pins the entire accepted prefix, provenance, coverage and exact recent pair',async t=>{
  const p=await fixture(t),v=p.current;
  assert.equal(v.ready,true);const c=v.packet;
  assertCheckpointPacket(c);assert.throws(()=>assertCheckpointPacket({...c}));
  assert.ok(Object.isFrozen(c.recent[1]));assert.deepEqual(c.decisions,[]);assert.equal(c.openQuestion,undefined);
  assert.equal(c.output.versionId,p.version.id);assert.equal(c.output.route.modelId,first.modelId);assert.equal(c.source.coverage.extractedLines,2);
  assert.deepEqual(c.steps.map(s=>s.id),['prepare','answer','check']);assert.deepEqual(c.pendingEffects,[]);
  const rows=p.db.all('SELECT message_id,position,role,json FROM branch_transcript WHERE session_id=? AND branch_id=? ORDER BY position',[p.task.sessionId,p.task.branchId]);
  const h=createHash('sha256').update('browser-chat:work-prefix:v1\n');
  for (const r of rows) h.update(JSON.stringify([r.position,r.message_id,r.role,r.json])).update('\n');
  assert.equal(c.prefix.sha256,h.digest('hex'));assert.equal(c.prefix.lastMessageId,c.recent[1].messageId);
  assert.deepEqual(c.recent.map(r=>r.content),['What was approved?',p.version.markdown]);
  await p.db.close();await p.db.open();assert.deepEqual((await p.cp.current(p.task.id)).packet,c);
});

test('user annotation and second-model continuation are distinct, immutable and replayable offline',async t=>{
  const p=await fixture(t),base=p.current.packet;
  const annotation={taskId:p.task.id,checkpointId:base.id,clientIntentId:'note',decision:'Do not authorize 84 units.',openQuestion:'When does funding begin?'};
  const note=(await p.cp.annotate(annotation)).packet;
  assert.deepEqual((await p.cp.annotate(annotation)).packet,note);assert.deepEqual(note.decisions,[annotation.decision]);
  assert.equal((await p.cp.get(p.task.id,base.id)).ready,false);
  await assert.rejects(p.cp.annotate({...annotation,decision:'Different'}));
  const input=p.continueInput(note,'one');
  await assert.rejects(p.cp.begin(input,()=>{throw Error('route unavailable');}),/unavailable/);
  assert.equal((await p.cp.current(p.task.id)).packet.id,note.id);
  const accepted=await p.cp.begin(input,()=>second);
  assert.equal(accepted.run.checkpointId,note.id);assert.equal(accepted.run.checkpointSha256,hash(JSON.stringify(note)));
  const clone=await p.cp.begin(input,()=>{throw Error('must remain offline');});assert.equal(clone.run.duplicate,true);
  await assert.rejects(p.cp.begin({...input,question:'Different'},()=>second));
  const saved=await p.save(accepted.run,second,'The approved budget was 42 [L2].');
  assert.equal(saved.route.modelId,second.modelId);assert.equal(p.work.get(p.task.id).route.modelId,first.modelId);
  const later=(await p.cp.current(p.task.id)).packet;
  assert.equal(later.parentId,note.id);assert.equal(later.prefix.count,4);assert.equal(later.output.route.modelId,second.modelId);
  assert.deepEqual(later.decisions,[annotation.decision]);assert.equal(later.openQuestion,annotation.openQuestion);
  assert.equal((await p.cp.begin(input,()=>{throw Error('offline');})).run.versionId,saved.id);
  const raw=p.db.get('SELECT * FROM work_checkpoint_continuations WHERE run_id=?',[accepted.run.runId]);
  assert.deepEqual(JSON.parse(raw.route_json),second);assert.equal(raw.packet_sha256,accepted.run.checkpointSha256);
  assert.equal(p.answers.version(p.task.id,p.version.id).route.modelId,first.modelId);
  const target=createLegacyProfile();t.after(target.cleanup);
  const archive=await exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'export'));
  const data=JSON.parse(fs.readFileSync(path.join(archive.directory,'work.json'),'utf8')).tasks[0];
  assert.deepEqual(data.checkpoints.map(c=>c.packet.id),[base.id,note.id,later.id]);assert.equal(data.continuations[0].route.modelId,second.modelId);
});

test('a large partial answer and wide range reopen intact and carry into the next handoff',async t=>{
  const p=await fixture(t);
  const text=Array.from({length:80},(_,i)=>`Source line ${i+1}: `+'a'.repeat(800)).join('\n');
  await p.work.replaceSource({taskId:p.task.id,expectedRevisionId:p.task.source.revisionId,clientIntentId:'new-source',
    selectionId:'new-pick',allowLocalPreparation:true,prepareOnAttach:true},file(text));
  await p.prepare();
  const input={...p.ask('large-answer'),lastLine:80};
  await assert.rejects(p.answers.begin({...input,lastLine:81}),/source line range/);
  const run=await p.answers.begin(input), markdown='Long result. '.repeat(1600)+' Late evidence [L80].';
  const budget={inputTokens:24000,contextTokens:65536,outputTokens:12000,loadedContextTokens:65536};
  const saved=await p.save(run,first,markdown,'length',budget);
  assert.equal(saved.qaStatus,'valid');assert.equal(saved.finishReason,'length');
  await p.db.close();await p.db.open();
  const reopened=p.answers.version(p.task.id,saved.id);
  assert.equal(reopened.markdown,markdown);assert.equal(reopened.finishReason,'length');
  assert.deepEqual(reopened.budget,budget);
  assert.equal(p.answers.state(p.task.id).versions[0].finishReason,'length');
  const {packet}=await p.cp.current(p.task.id);
  assert.equal(packet.output.markdown,markdown);assert.equal(packet.output.finishReason,'length');assert.equal(packet.source.lastLine,80);
  assert.deepEqual(packet.output.budget,budget);
  const next=await p.cp.begin(p.continueInput(packet,'large-handoff'),()=>second);
  const evidence=await p.evidence(next.run), controller=new AbortController();
  const {continueWorkFromCheckpoint}=require('../../dist/services/workHandoff');
  const manager={async workAnswer(_,messages){
    const payload=JSON.parse(messages[1].content);
    assert.equal(payload.priorOutput.finishReason,'length');assert.equal(payload.recentHistory[1].content,markdown);
    assert.equal(payload.sourceEvidence.length,80);assert.equal(payload.sourceEvidence[79].text,text.split('\n').at(-1));
    return {markdown:'Continuing from [L80].'};
  }};
  const output=await continueWorkFromCheckpoint(next.run.question,next.packet,evidence,next.route,
    {signal:controller.signal,assertLive(){}},()=>p.answers.allows(next.run),manager,next.run);
  assert.equal(output.check.status,'valid');
});

test('superseded source, changed physical bytes, a foreign owner and unrelated branch edits cannot authorize handoff',async t=>{
  const p=await fixture(t),annotation=await p.cp.annotate({taskId:p.task.id,checkpointId:p.current.packet.id,clientIntentId:'note',decision:'A fact about the former source',openQuestion:'What about old minutes?'});
  const old=annotation.packet;
  await assert.rejects(p.cp.get('wrong-task',old.id));assert.equal((await p.cp.current(p.task.id)).ready,true);
  const bytesPath=path.join(p.directory,'work-content',p.task.source.sha256),orig=fs.readFileSync(bytesPath);
  fs.writeFileSync(bytesPath,Buffer.alloc(orig.length,42));
  assert.equal((await p.cp.current(p.task.id)).ready,false);fs.writeFileSync(bytesPath,orig);
  const replaced=await p.work.replaceSource({taskId:p.task.id,expectedRevisionId:p.task.source.revisionId,clientIntentId:'change',selectionId:'new-pick',
    allowLocalPreparation:true,prepareOnAttach:true},file('New minutes\nBudget approved: 64 units.'));
  assert.equal((await p.cp.current(p.task.id)).ready,false);
  await p.prepare();const run=await p.answers.begin(p.ask('changed'));
  await p.save(run,first,'New approved amount is 64 [L2].');const next=(await p.cp.current(p.task.id)).packet;
  assert.equal(next.source.revisionId,replaced.source.revisionId);assert.deepEqual(next.decisions,[]);assert.equal(next.openQuestion,undefined);
  assert.equal((await p.cp.get(p.task.id,old.id)).packet.openQuestion,old.openQuestion);
  const disjoint=await p.answers.begin(p.ask('unrelated'));await p.answers.abandon(disjoint,'cancelled');
  assert.equal((await p.cp.current(p.task.id)).ready,false);
  await assert.rejects(p.cp.begin(p.continueInput(next,'reject'),()=>second),/branch/);
});

test('uncertain submission blocks retry until explicit reconciliation; only proven unanswered handoff tails can be skipped',async t=>{
  const p=await fixture(t),old=p.current.packet,firstIntent=p.continueInput(old,'unreachable');
  firstIntent.question='UNSENT OR UNACKNOWLEDGED PRIVATE ATTEMPT';
  const {run}=await p.cp.begin(firstIntent,()=>second);
  const lease=await p.ledger.start(run.sessionId,run.branchId,run.runId,{kind:'work-answer',signal:new AbortController().signal});await lease.claim();
  await assert.rejects(lease.effect({kind:'model',operation:'work.continue',destination:second.destination,external:true},async()=>{throw Error('Lost acknowledgement');}));
  await lease.finish('failed');
  const blocked=await p.cp.current(p.task.id);assert.equal(blocked.ready,false);assert.equal(blocked.livePending[0].state,'unknown');
  assert.deepEqual(blocked.packet.pendingEffects,[]);
  let calls=0;
  await assert.rejects(p.cp.begin(p.continueInput(old,'too-early',third),()=>{calls++;return third;}),/uncertain/);assert.equal(calls,0);
  const repeated=await p.cp.begin(firstIntent,()=>{throw Error('no retry');});assert.equal(repeated.run.duplicate,true);
  await p.db.close();await p.db.open();
  await p.ledger.reconcile(run.sessionId,run.branchId,run.runId,blocked.livePending[0].key,'no-effect');
  assert.equal((await p.cp.current(p.task.id)).ready,true);
  const note=await p.cp.annotate({taskId:p.task.id,checkpointId:old.id,clientIntentId:'after-incident',openQuestion:'What is the next step?'});
  const retried=await p.cp.begin(p.continueInput(note.packet,'user-chose-new-route',third),()=>third);
  assert.ok(retried.run.expectedRevision>retried.packet.prefix.branchRevision);
  assert.ok(!JSON.stringify(retried.packet).includes(firstIntent.question));
  await p.save(retried.run,third,'Confirmed on the new approved route [L2].');
  const last=(await p.cp.current(p.task.id)).packet;
  assert.equal(last.output.route.connectionId,third.connectionId);assert.equal(last.prefix.count,5);
  assert.equal(last.recent.length,2);assert.ok(!JSON.stringify(last.recent).includes(firstIntent.question));
});

test('a corrupt annotation cycle cannot establish a verified milestone for a continuation',async t=>{
  const p=await fixture(t),base=p.current.packet;
  const note=(await p.cp.annotate({taskId:p.task.id,checkpointId:base.id,clientIntentId:'cycle-note',decision:'Keep the source citation.'})).packet;
  const {run}=await p.cp.begin(p.continueInput(note,'abandoned'),()=>second);
  await p.answers.abandon(run,'cancelled');
  assert.equal((await p.cp.current(p.task.id)).ready,true);
  const counterfeit=JSON.stringify({...note,parentId:note.id});
  p.db.run('DROP TRIGGER work_checkpoint_content_immutable');
  p.db.run('UPDATE work_checkpoints SET parent_id=?,packet_json=?,packet_sha256=? WHERE id=?',[note.id,counterfeit,hash(counterfeit),note.id]);
  const all=p.db.all.bind(p.db);
  t.mock.method(p.db,'all',(sql,...args)=>{
    // Fail promptly rather than running a recursive query that would never end.
    if(sql.includes('WITH RECURSIVE lineage')) assert.doesNotMatch(sql,/\bUNION ALL\b/);
    return all(sql,...args);
  });
  const after=await p.cp.current(p.task.id);
  assert.equal(after.ready,false);
  assert.match(after.reason,/branch changed/);
});

test('historical P1.3 reconstruction uses exact accepted messages, rejects a contradictory answer and never invents a decision',async t=>{
  const p=await fixture(t);
  function dropCheckpointTables() {
    for(const table of ['work_checkpoint_continuations','work_checkpoint_annotations','work_checkpoint_heads','work_checkpoints']) p.db.run('DROP TABLE '+table);
  }
  dropCheckpointTables();await p.db.close();await p.db.open();
  const reconstructed=(await p.cp.current(p.task.id)).packet;
  assert.deepEqual(reconstructed.prefix,p.current.packet.prefix);assert.deepEqual(reconstructed.recent,p.current.packet.recent);
  assert.deepEqual(reconstructed.decisions,[]);assert.equal(reconstructed.openQuestion,undefined);
  const duplicate=(await p.cp.current(p.task.id)).packet;assert.equal(duplicate.id,reconstructed.id);
  dropCheckpointTables();
  p.db.run('DROP TRIGGER branch_message_content_is_immutable');
  p.db.run("UPDATE session_messages SET json=? WHERE id=?",[JSON.stringify({role:'assistant',content:'Different copy'}),reconstructed.prefix.lastMessageId]);
  await assert.rejects(p.cp.current(p.task.id),/differs/);
  assert.equal(p.db.get("SELECT 1 FROM sqlite_master WHERE name='work_checkpoints'"),undefined);
});

test('a failed checkpoint insert rolls back its answer, QA, and assistant message; failed disk publication can retry the same version only once',async t=>{
  const p=await fixture(t),task=p.task,run=await p.answers.begin(p.ask('next')),evidence=await p.evidence(run);
  const text='The new answer uses [L2].',check=checkWorkCitations(text,evidence);
  const execute=p.db.run.bind(p.db);
  const injected=t.mock.method(p.db,'run',(sql,params)=>{if (sql.startsWith('INSERT INTO work_checkpoints(')) throw Error('checkpoint save failure');return execute(sql,params);});
  await assert.rejects(p.answers.save(run,text,evidence,check),/checkpoint save failure/);injected.mock.restore();
  assert.equal(p.db.get('SELECT COUNT(*) n FROM work_answer_versions').n,1);assert.equal(p.db.get('SELECT COUNT(*) n FROM work_answer_checks').n,1);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM work_checkpoints').n,1);assert.equal(p.answers.state(task.id).headRevision,3);
  const disk=t.mock.method(p.db,'flush',async()=>{throw Error('Injected ENOSPC');});
  await assert.rejects(p.answers.save(run,text,evidence,check),/ENOSPC/);
  const unflushed=p.db.get('SELECT checkpoint_id FROM work_checkpoint_heads WHERE task_id=?',[task.id]).checkpoint_id;
  disk.mock.restore();
  const version=await p.answers.save(run,text,evidence,check);await p.answers.abandon(run,'cancelled');
  assert.equal(version.sequence,2);assert.equal((await p.cp.current(task.id)).packet.id,unflushed);
  await p.db.close();await p.db.open();
  assert.equal((await p.cp.current(task.id)).packet.output.versionId,version.id);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM work_checkpoints').n,2);
});

test('restart confirms only witnessed local artifact bytes; damaged proof and a separate unknown model submission remain unresolved',async t=>{
  const p=await fixture(t);
  const stored=p.db.get("SELECT key,value FROM meta WHERE key GLOB 'run-ledger:v1:*' AND json_extract(value,'$.runId')=?",[p.version.runId]);
  const entry=JSON.parse(stored.value);entry.state='running';delete entry.endedAt;
  // Reconstitute the two actual submission receipts just before their acknowledgements are saved.
  for (const e of entry.effects) {e.state='submitted';delete e.finishedAt;delete e.elapsedMs;}
  p.db.run('UPDATE meta SET value=? WHERE key=?',[JSON.stringify(entry),stored.key]);
  p.db.run("UPDATE branch_runs SET status='running',ended_at=NULL WHERE id=?",[p.version.runId]);
  await p.db.close();await p.db.open();
  const recovered=new RunLedger(p.db),cp=new WorkCheckpointStore(p.db,p.work,p.answers,recovered);
  await recovered.recover();
  const activity=()=>recovered.receipts(p.task.sessionId,p.task.branchId).find(r=>r.runId===p.version.runId);
  assert.ok(activity().effects.every(e=>e.state==='unknown'&&!e.reconciliation));
  p.db.run('DROP TRIGGER work_answer_version_immutable');
  p.db.run('UPDATE work_answer_versions SET markdown=? WHERE id=?',[p.version.markdown+'X',p.version.id]);
  await cp.recoverLocalArtifacts();
  assert.ok(activity().effects.every(e=>!e.reconciliation),'No proof was accepted from changed local Markdown.');
  p.db.run('UPDATE work_answer_versions SET markdown=? WHERE id=?',[p.version.markdown,p.version.id]);
  await cp.recoverLocalArtifacts();await cp.recoverLocalArtifacts();
  const local=activity().effects.find(e=>e.kind==='file'),remote=activity().effects.find(e=>e.kind==='model');
  assert.equal(local.state,'unknown');assert.equal(local.reconciliation.outcome,'confirmed');assert.equal(local.reconciliation.verifiedBy,'local-artifact');
  assert.equal(remote.reconciliation,undefined);assert.equal((await cp.current(p.task.id)).ready,false);
  await recovered.reconcile(p.task.sessionId,p.task.branchId,p.version.runId,remote.key,'confirmed');
  assert.equal((await cp.current(p.task.id)).ready,true);
});
