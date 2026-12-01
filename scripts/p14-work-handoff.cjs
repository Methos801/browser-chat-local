'use strict';
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {test}=require('node:test');
const {AppDb}=require('../dist/store/db'),{ConversationStore}=require('../dist/store/conversations');
const {WorkStore}=require('../dist/store/work'),{WorkPreparationStore}=require('../dist/store/workPreparation');
const {WorkAnswerStore}=require('../dist/store/workAnswer'),{WorkCheckpointStore}=require('../dist/store/workCheckpoint');
const {RunLedger}=require('../dist/store/runLedger'),{prepareWorkSource}=require('../dist/services/sourcePreparation');
const {readWorkEvidence,checkWorkCitations}=require('../dist/services/workAnswer');
const {continueWorkFromCheckpoint}=require('../dist/services/workHandoff');
const {createLegacyProfile}=require('./fixtures/legacy-profile.cjs');
const sha=x=>createHash('sha256').update(x).digest('hex');
const old={connectionId:'prior',modelId:'first-model',protocol:'openai',destination:'http://localhost:1/old/chat/completions',accountGeneration:sha('original profile')};
const next={connectionId:'next',modelId:'second-model',protocol:'anthropic',destination:'http://localhost:2/new/messages',accountGeneration:sha('approved new profile')};
const range=r=>({projectId:r.projectId,taskId:r.taskId,sourceId:r.sourceId,revisionId:r.revisionId,firstLine:r.firstLine,lastLine:r.lastLine});
const question='What is still unknown, and where was that recorded?';
const openIssue='Who will confirm the outstanding date?';
const decision='Keep the vote and the scheduling issue distinct.';
const proposed='The earlier model suggests a Friday deadline.';
async function fixture(t){
  const p=createLegacyProfile(),db=await new AppDb(p.databasePath).open();
  t.after(async()=>{await db.close();p.cleanup();});
  const work=new WorkStore(db,p.directory,new ConversationStore(db)),prep=new WorkPreparationStore(db,work);
  const answers=new WorkAnswerStore(db,work),ledger=new RunLedger(db),cp=new WorkCheckpointStore(db,work,answers,ledger);
  const task=await work.create({objective:'Review a synthetic vote.',completionCriterion:'Cite the recorded decision and issue.',clientIntentId:'initial-typed',
    selectionId:'selected',allowLocalPreparation:true,prepareOnAttach:true,connectionId:old.connectionId,modelId:old.modelId,routeGeneration:old.accountGeneration},
    {name:'minutes.md',mimeType:'text/markdown',bytes:Buffer.from('DO-NOT-SEND SIBLING CONTENT\nThe committee approved 42 units.\nThe delivery date remains open.')},old);
  const j=await prep.next();
  const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=j;
  const parsed=await prepareWorkSource({projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256},{
    signal:new AbortController().signal,allows:()=>prep.allows(j),read:()=>work.readSource(projectId,taskId,sourceId,revisionId)});
  await prep.complete(j,parsed);
  const first=await answers.begin({taskId,branchId:task.branchId,expectedRevision:0,clientIntentId:'first-question',revisionId,
    routeGeneration:old.accountGeneration,question:'What was approved?',firstLine:2,lastLine:3});
  const priorLease=await ledger.start(first.sessionId,first.branchId,first.runId,{kind:'work-answer',signal:new AbortController().signal,isAuthorized:()=>answers.allows(first)});
  await priorLease.claim();
  const getEvidence=r=>readWorkEvidence(range(r),{allows:()=>answers.allows(r),read:q=>answers.prepared(q)});
  const evidence=await getEvidence(first);
  const markdown=await priorLease.effect({kind:'model',operation:'work.answer',destination:old.destination,external:true},
    async()=>'Approved 42 units [L2]. '+proposed);
  await priorLease.effect({kind:'file',operation:'work.saveMarkdown',destination:'local',external:false},
    ()=>answers.save(first,markdown,evidence,checkWorkCitations(markdown,evidence)));
  await priorLease.finish('completed');
  const original=await cp.current(taskId);
  const annotated=await cp.annotate({taskId,checkpointId:original.packet.id,clientIntentId:'save-notes',decision,openQuestion:openIssue});
  const approval={taskId,checkpointId:annotated.packet.id,clientIntentId:'one-followup',connectionId:next.connectionId,
    modelId:next.modelId,routeGeneration:next.accountGeneration,question};
  const {run,packet,route}=await cp.begin(approval,()=>next);
  return {run,packet,route,original:original.packet,answers,evidence:await getEvidence(run),markdown};
}

test('continuation carries only the approved range, user notes and exact recent exchange in their own roles',async t=>{
  const f=await fixture(t), controller=new AbortController();
  const control={signal:controller.signal,assertLive:()=>controller.signal.throwIfAborted()};
  let calls=0,allowed=true,cancelOnReturn=false;
  const manager={async workAnswer(route,messages,owner,allows,operation){
    calls++;assert.equal(operation,'work.continue');assert.deepEqual(route,next);assert.equal(owner,control);assert.equal(allows(),true);
    assert.deepEqual(messages.map(m=>m.role),['system','user']);
    const wire=JSON.parse(messages[1].content);
    assert.equal(wire.continueInstruction,question);assert.equal(wire.openQuestion,openIssue);assert.deepEqual(wire.userDecisions,[decision]);
    assert.deepEqual(wire.recentHistory,f.packet.recent);assert.equal(wire.recentHistory[1].content,f.markdown);assert.equal(wire.recentHistory[0].content,'What was approved?');
    assert.equal(wire.priorOutput.modelId,old.modelId);assert.equal(wire.priorOutput.sha256,sha(f.markdown));
    assert.deepEqual(wire.source.readUnitIds,['L2','L3']);assert.deepEqual(wire.sourceEvidence.map(l=>l.text),['The committee approved 42 units.','The delivery date remains open.']);
    assert.equal(wire.source.resultSha256,f.evidence.resultSha256);assert.equal(wire.checkpoint.historyCount,2);
    assert.deepEqual(wire.checkpoint.steps.map(s=>s.id),['prepare','answer','check']);
    assert.equal(messages[1].content.includes(old.accountGeneration),false);assert.equal(messages[1].content.includes(old.destination),false);
    assert.equal(messages[1].content.includes('DO-NOT-SEND'),false);assert.equal(messages[1].content.split(proposed).length-1,1);
    if(cancelOnReturn)controller.abort(Error('Stopped after dispatch'));
    return {markdown:'The delivery date is open [L3].'};
  }};
  const send=(packet=f.packet,run=f.run,route=f.route,q=question)=>continueWorkFromCheckpoint(q,packet,f.evidence,route,control,()=>allowed&&f.answers.allows(f.run),manager,run);
  for(const wrong of [()=>send(structuredClone(f.packet)),()=>send(f.original),()=>send(f.packet,{...f.run,checkpointSha256:'0'.repeat(64)}),
    ()=>send(f.packet,{...f.run,taskId:'wrong'}),()=>send(f.packet,{...f.run,firstLine:1}),()=>send(f.packet,f.run,old),
    ()=>send(f.packet,f.run,next,'Unapproved new question')])await assert.rejects(wrong);
  allowed=false;await assert.rejects(send());allowed=true;assert.equal(calls,0);
  const answer=await send();assert.equal(calls,1);assert.equal(answer.check.status,'valid');
  assert.equal(answer.check.support,'unassessed');
  cancelOnReturn=true;await assert.rejects(send(),/Stopped/);assert.equal(calls,2);
  assert.equal(f.packet.output.markdown,f.markdown);assert.deepEqual(f.packet.decisions,[decision]);
});
