'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const {AppDb}=require('../../dist/store/db');
const {ConversationStore}=require('../../dist/store/conversations');
const {ChatPanes}=require('../../dist/store/chatPanes');
const {ChatBranchRoutes}=require('../../dist/store/chatBranchRoutes');
const {RoleComparisons}=require('../../dist/services/roleComparisons');

const digest=s=>createHash('sha256').update(s).digest('hex');
const route=modelId=>({connectionId:'fixture',modelId,protocol:'openai',destination:'http://127.0.0.1:8765/v1/chat/completions',accountGeneration:digest('synthetic')});
const pin=(role='reviewer')=>({role,route:route('local'),version:1,permittedData:role==='reviewer'?['user-text','model-output','source-excerpts']:['user-text','source-excerpts'],
  limits:{maxInputBytes:65536,maxOutputTokens:1024,timeoutMs:30000}});
const wrong='The report gives the total as 13.';
const evidence='Report §2 states that the total is 12.';
async function fixture(t){
  const profile=createLegacyProfile(),db=await new AppDb(profile.databasePath,{saveDelayMs:30000}).open();
  const history=new ConversationStore(db),panes=new ChatPanes(db,history),routes=new ChatBranchRoutes(db),reviews=new RoleComparisons(db,panes);
  t.after(async()=>{await db.close();profile.cleanup();});
  function submit(sessionId,branchId,activeRoute,requestId,question,answer,actual){
    const snapshot=history.snapshot(sessionId,branchId);
    const run=history.acceptTurn(sessionId,{branchId:snapshot.branchId,expectedRevision:snapshot.revision,clientSendId:requestId},{role:'user',content:question});
    routes.bindRun(sessionId,run.branchId,run.runId,activeRoute);
    if(actual)routes.noteReportedModel(sessionId,run.branchId,run.runId,actual);
    history.appendForRun(sessionId,run.branchId,run.runId,{role:'assistant',content:answer});history.finishRun(sessionId,run.branchId,run.runId,'completed');
    const next=history.snapshot(sessionId,run.branchId);
    return {sessionId,branchId:run.branchId,messageId:next.messages.at(-1).id,expectedRevision:next.revision,runId:run.runId};
  }
  function createAnswer(answer=wrong){
    const r=route('lead'),session=history.create(r.connectionId,r.modelId);
    return submit(session.id,undefined,r,'lead','Unrelated private user message',answer,'reported-lead');
  }
  function input(scope,key){
    const {sessionId,branchId,messageId,expectedRevision}=scope;
    return {sessionId,branchId,messageId,expectedRevision,clientIntentId:key,roleVersion:1,route:route('local'),question:'What conflicts with the evidence?',evidence};
  }
  async function reopen(){await db.close();await db.open();}
  return {profile,db,history,panes,routes,reviews,submit,createAnswer,input,reopen};
}

test('selected review and worker finding use distinct grants, immutable input, per-run identity, local notes and idempotent ownership',async t=>{
  const {profile,db,history,reviews,createAnswer,input,reopen}=await fixture(t),scope=createAnswer(),request=input(scope,'first');
  const panel=()=>reviews.review(scope.sessionId,scope.branchId,scope.messageId);
  assert.deepEqual(panel().lead,{messageId:scope.messageId,text:wrong,runId:scope.runId,requestedRoute:route('lead'),reportedModel:'reported-lead'});
  const issued=pin();const accepted=await reviews.begin(request,()=>issued);
  assert.equal(accepted.duplicate,false);assert.equal(accepted.view.pin,issued);assert.ok(reviews.allows(accepted.view));
  assert.ok(!JSON.stringify(accepted.view).includes('Unrelated private'));
  assert.equal((await reviews.begin({...request,role:'reviewer'},()=>assert.fail('replay consulted live model'))).duplicate,true);
  await assert.rejects(reviews.begin({...request,role:'worker'},()=>pin('worker')),/different bundle/);
  await assert.rejects(reviews.begin({...request,clientIntentId:'concurrent'},()=>issued),/already active/);
  for(const change of [{answer:'other'},{expectedRevision:0},{evidence:'other'},{pin:{...issued,version:99}}])
    assert.equal(reviews.allows({...accepted.view,...change}),false);
  await assert.rejects(reviews.save(accepted.view,{text:'Do not trust malformed identity.',reportedModel:'bad\nidentity'}),/unavailable/);
  const result={text:'The report gives 12. The lead gave 13.'},saved=await reviews.save(accepted.view,result);
  assert.equal(saved.verification,'unverified');assert.equal(saved.reportedModel,undefined);
  assert.deepEqual(await reviews.save(accepted.view,result),saved);
  await assert.rejects(reviews.save(accepted.view,{text:'Different observation'}),/immutable/);
  const note={sessionId:scope.sessionId,branchId:scope.branchId,runId:saved.runId,clientIntentId:'note',evidenceQuote:'the total is 12',reason:'Both asserted quantities cannot describe the same total.'};
  const recorded=await reviews.reviewConflict(note);assert.equal(recorded.notes[0].author,'user');assert.equal(recorded.notes[0].state,'unresolved');
  assert.deepEqual((await reviews.reviewConflict(note)).notes,recorded.notes);
  await assert.rejects(reviews.reviewConflict({...note,reason:'different'}),/different observation/);
  await assert.rejects(reviews.reviewConflict({...note,clientIntentId:'other-note',evidenceQuote:'not in report'}),/Quote part/);
  await assert.rejects(reviews.begin({...request,clientIntentId:'grant'},()=>({...issued,permittedData:['user-text','source-excerpts']})),/permitted data/);
  const workerRequest={...request,clientIntentId:'worker',role:'worker'};
  const workerPin=pin('worker');
  workerPin.limits.maxInputBytes=Buffer.byteLength(request.question+request.evidence);
  await assert.rejects(reviews.begin(workerRequest,()=>issued),/approved role/);
  await assert.rejects(reviews.begin({...workerRequest,exportTo:'invalid'},()=>workerPin),/Choose a review/);
  const finding=await reviews.begin(workerRequest,()=>workerPin);
  assert.equal(finding.view.pin.role,'worker');
  await reviews.save(finding.view,{text:'The evidence states 12.',reportedModel:'reported-local'});
  assert.equal(panel().reviews[0].reportedModel,'reported-local');
  assert.equal(history.snapshot(scope.sessionId,scope.branchId).messages.length,2);
  await reopen();assert.equal(panel().total,2);assert.deepEqual(panel().reviews[1].notes,recorded.notes);
  const physical=new DatabaseSync(profile.databasePath,{readOnly:true});
  try {
    const rows=physical.prepare('SELECT answer_hash,evidence,question,state,pin FROM role_reviews ORDER BY rowid').all();
    assert.deepEqual(rows.map(r=>[r.answer_hash,r.evidence,r.question,r.state]),[0,1].map(()=>[digest(wrong),evidence,request.question,'completed']));
    assert.deepEqual(rows.map(r=>JSON.parse(r.pin).role),['reviewer','worker']);
  }finally{physical.close();}
  history.delete(scope.sessionId);assert.equal(db.get('SELECT count(*) n FROM role_reviews').n,0);assert.equal(db.get('SELECT count(*) n FROM role_conflict_notes').n,0);
});

test('stale or foreign Chat/Work scopes, spend limits, disk write failure and recovery preserve each exact accepted intent',async t=>{
  const {db,history,reviews,createAnswer,input,reopen}=await fixture(t),scope=createAnswer(),foreign=createAnswer(),first=input(scope,'first');
  await assert.rejects(reviews.begin({...first,messageId:foreign.messageId},()=>pin()),/completed text/);
  await assert.rejects(reviews.begin({...first,expectedRevision:0},()=>pin()),/branch changed/);
  await assert.rejects(reviews.begin(first,()=>({...pin(),limits:{...pin().limits,maxInputBytes:10}})),/input budget/);
  await assert.rejects(reviews.begin(first,()=>({...pin(),route:route('other')})),/approved role/);
  const workReview=input(foreign,'work');
  db.run("INSERT INTO branch_tasks VALUES(?,?,?,'work:v1',0,'active')",['synthetic-task',foreign.sessionId,foreign.branchId]);
  await assert.rejects(reviews.begin(workReview,()=>pin()),/Chat branch/);
  const firstRun=await reviews.begin(first,()=>pin());
  await reviews.stop(firstRun.view,'cancelled');await reviews.stop(firstRun.view,'failed');
  await assert.rejects(reviews.save(firstRun.view,{text:'late result'}),/unavailable/);
  const replay=await reviews.begin(first,()=>assert.fail('replayed after cancellation'));assert.equal(replay.view.state,'cancelled');
  const next=await reviews.begin({...first,clientIntentId:'disconnected'},()=>pin());
  await reopen();await reviews.recover();await reviews.recover();
  assert.equal((await reviews.begin({...first,clientIntentId:'disconnected'},()=>assert.fail('retried unknown request'))).view.state,'interrupted');
  await assert.rejects(reviews.save(next.view,{text:'after restart'}),/unavailable/);
  const moved=await reviews.begin({...first,clientIntentId:'late'},()=>pin());
  history.append(scope.sessionId,{role:'user',content:'moved branch head'});assert.equal(reviews.allows(moved.view),false);
  await assert.rejects(reviews.save(moved.view,{text:'late'}),/unavailable/);await reviews.stop(moved.view,'failed');
  const latest={...first,clientIntentId:'disk',expectedRevision:history.snapshot(scope.sessionId,scope.branchId).revision};
  const active=await reviews.begin(latest,()=>pin()),write=db.flush.bind(db);
  db.flush=async()=>{throw new Error('fixture ENOSPC');};
  try{await assert.rejects(reviews.save(active.view,{text:'Exactly one local result'}),/ENOSPC/);}
  finally{db.flush=write;}
  assert.equal((await reviews.save(active.view,{text:'Exactly one local result'})).state,'completed');
  await reopen();assert.equal(reviews.review(scope.sessionId,scope.branchId,scope.messageId).total,4);
  assert.equal(db.get("SELECT count(*) n FROM role_reviews WHERE critique='Exactly one local result'").n,1);
});

test('original broadcast recipients stay attributed after follow-up; shared falsehood, actual differences, absent responses and explicit conflict retain their scope',async t=>{
  const {history,panes,reviews,submit,createAnswer,reopen}=await fixture(t);
  function broadcast(key,models){return panes.broadcast({clientIntentId:key,prompt:'What total?',context:evidence,recipients:models.map(route)});}
  function answer(g,r,body,actual){
    assert.ok(panes.claimBroadcast(g.groupId,r.paneId));
    return submit(r.sessionId,r.branchId,r.route,r.clientSendId,g.prompt+'\n\nSelected context:\n'+g.context,body,actual);
  }
  const group=broadcast('shared',['A','B']),[a,b]=group.recipients,compare=()=>reviews.comparison(b.sessionId,b.branchId);
  assert.equal(compare().wording,'insufficient');assert.ok(compare().recipients.every(r=>r.state==='unsubmitted'));
  const first=answer(group,a,wrong,'reported-A');answer(group,b,wrong);
  submit(a.sessionId,a.branchId,a.route,'unrelated-followup','Unrelated follow-up','A corrected subsequent answer.','reported-later');
  const same=compare();assert.equal(same.wording,'identical');assert.equal(same.verification,'unverified');assert.deepEqual(same.differences,[]);
  assert.deepEqual(same.recipients.map(r=>r.answer),[wrong,wrong]);assert.deepEqual(same.recipients.map(r=>r.reportedModel),['reported-A',undefined]);
  assert.equal(same.recipients[0].runId,first.runId);assert.equal(same.recipients[0].messageId,first.messageId);assert.equal(same.recipients[0].answerSha256,digest(wrong));
  const note={sessionId:b.sessionId,branchId:b.branchId,groupDigest:group.digest,evidenceQuote:'the total is 12',reason:'Both answers substituted 13.',clientIntentId:'human'};
  const noted=await reviews.conflict(note);assert.equal(noted.notes.length,1);assert.equal(noted.notes[0].state,'unresolved');
  assert.equal((await reviews.conflict({...note,sessionId:a.sessionId,branchId:a.branchId})).notes[0].id,noted.notes[0].id);
  assert.equal(noted.verification,'unverified');await assert.rejects(reviews.conflict({...note,groupDigest:'wrong digest'}),/changed/);
  const nongroup=createAnswer();assert.equal(reviews.comparison(nongroup.sessionId,nongroup.branchId),undefined);
  await assert.rejects(reviews.conflict({...note,sessionId:nongroup.sessionId,branchId:nongroup.branchId}),/changed/);
  const diff=broadcast('different',['C','D']),prefix='same\n'+'x'.repeat(34000)+'\n';
  answer(diff,diff.recipients[0],prefix+'12 units');answer(diff,diff.recipients[1],prefix+'13 units');
  const changed=reviews.comparison(diff.recipients[0].sessionId,diff.recipients[0].branchId);
  assert.equal(changed.wording,'different');assert.deepEqual(changed.recipients.map(r=>r.truncated),[true,true]);
  assert.equal(changed.differences[0].line,3);assert.match(changed.differences[0].baselineExcerpt,/12 units/);assert.match(changed.differences[0].comparedExcerpt,/13 units/);
  const solo=broadcast('single',['E']),s=solo.recipients[0];answer(solo,s,'One result');assert.equal(reviews.comparison(s.sessionId,s.branchId).wording,'insufficient');
  await reopen();assert.deepEqual(compare(),noted);
  history.delete(a.sessionId);assert.equal(compare().recipients[0].state,'unavailable');assert.equal(compare().recipients[1].answer,wrong);
});
