'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { AppDb } = require('../../dist/store/db');
const { ConversationStore } = require('../../dist/store/conversations');
const { WorkStore } = require('../../dist/store/work');
const { WorkPreparationStore, queueCommittedEvent, recordCommittedAttachment } = require('../../dist/store/workPreparation');
const { exportRollback } = require('../../dist/store/profileRollback');
const { prepareWorkSource } = require('../../dist/services/sourcePreparation');
const { createLegacyProfile } = require('./legacy-profile.cjs');

const hash = value => createHash('sha256').update(value).digest('hex');
const route = {connectionId:'local',modelId:'m',protocol:'openai',destination:'http://localhost:1133',accountGeneration:hash('fixture account')};
const input = (key,changes={}) => ({clientIntentId:key,selectionId:'pick-'+key,objective:'Review the fixture',completionCriterion:'Name its selected lines.',
  connectionId:'local',modelId:'m',routeGeneration:route.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true,...changes});

async function fixture(t) {
  const p=createLegacyProfile(), db=await new AppDb(p.databasePath).open();
  const work=new WorkStore(db,p.directory,new ConversationStore(db));
  t.after(async()=>{await db.close();p.cleanup();});
  const store=new WorkPreparationStore(db,work);
  const create=(key,bytes='first line',changes)=>work.create(input(key,changes),{name:'source.md',mimeType:'text/markdown',bytes:Buffer.from(bytes)},route);
  return {...p,db,store,work,create};
}

async function parse(work,store,handle) {
  const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=handle;
  return prepareWorkSource({projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256},{
    signal:new AbortController().signal, allows:()=>store.allows(handle),
    read:()=>{const bytes=work.readSource(projectId,taskId,sourceId,revisionId);store.noteRead(handle,bytes.byteLength);return bytes;},
  });
}

test('only an explicit binding dispatches a new committed attachment and coalesces original event re-deliveries',async t=>{
  const {db,work,store,create}=await fixture(t);
  for(const [key,grant] of [['baseline',false],['grant-only',true]]) {
    const task=await create(key,'hello',{prepareOnAttach:undefined,allowLocalPreparation:grant});
    assert.deepEqual(await work.replay(input(key,{prepareOnAttach:false,allowLocalPreparation:grant})),task);
    assert.equal(store.get(task.id),undefined);
    if (grant) db.transaction(()=>recordCommittedAttachment(db,task.id,true));
    assert.equal(store.get(task.id),undefined);
  }
  await assert.rejects(create('forbidden','hello',{allowLocalPreparation:false}));
  assert.equal(db.get('SELECT COUNT(*) n FROM work_attachment_events').n,2);
  const [a,b]=await Promise.all([create('enabled'),create('enabled')]);
  assert.deepEqual(a,b);
  const queued=store.get(a.id);
  assert.equal(queued.state,'queued');
  assert.equal(queueCommittedEvent(db,'document-generated-attachment'),false);
  for(let i=0;i<12;i++) assert.equal(queueCommittedEvent(db,queued.eventId),false);
  assert.equal(db.get('SELECT COUNT(*) n FROM work_preparation_jobs').n,1);
  assert.equal(db.get('SELECT COUNT(*) n FROM work_preparation_attempts').n,0);
  assert.equal(await store.next().then(c=>c.taskId),a.id);
  assert.equal(await store.next(),undefined);
  await assert.rejects(store.cancel(''));
  await store.stopAll();
  assert.equal(store.get(a.id).state,'cancelled');
});

test('interleaved preparation preserves scoped lines and immutable local usage after export and relocation',async t=>{
  const p=await fixture(t), {db,work,store,create}=p;
  const secret='source fixture private text', bytes=Buffer.concat([Buffer.from(secret+'\r\n \n'),Buffer.from([0xff,10]),Buffer.from('last line')]);
  const a=await create('same-a',bytes), b=await create('same-b',bytes);
  const target=createLegacyProfile();t.after(target.cleanup);
  const exportBundle=()=>exportRollback(db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'rollback'));
  await assert.rejects(exportBundle(),/stop active/);
  const [x,y]=await Promise.all([store.next(),store.next()]);
  assert.equal(y,undefined);
  const other=x.taskId===a.id?b:a;
  const result=await parse(work,store,x);
  assert.equal(store.allows({...x,taskId:other.id}),false);
  await assert.rejects(store.complete(x,JSON.parse(JSON.stringify(result))),/belong/);
  await store.complete(x,result);
  const second=await store.next(), r=await parse(work,store,second);
  await assert.rejects(store.complete(second,result),/belong/);
  await store.complete(second,r);
  const v=store.get(x.taskId);
  assert.equal(v.state,'partial');assert.equal(v.reading,'partial');
  assert.deepEqual(v.coverage,{totalLines:4,extractedLines:2,blankLines:1,skippedLines:1});
  assert.deepEqual(v.skippedRanges,[{firstLine:3,lastLine:3,reason:'invalid-utf8'}]);
  assert.equal(v.receipt.bytesRead,bytes.length);assert.equal(v.receipt.modelCalls,0);assert.equal(v.receipt.externalRequests,0);
  assert.ok(!JSON.stringify(v).includes(secret));
  const raw=db.get('SELECT result_json FROM work_prepared_results WHERE job_id=?',[x.jobId]).result_json;
  assert.equal(hash(raw),v.receipt.resultSha256);assert.equal(JSON.parse(raw).units[0].text,secret);
  assert.throws(()=>db.run("UPDATE work_preparation_receipts SET bytes_read=0"),/immutable/);
  assert.throws(()=>db.run("UPDATE work_prepared_results SET result_json='{}'"),/immutable/);
  await store.revoke(x.taskId);
  assert.deepEqual(store.get(x.taskId),v);assert.equal(work.get(x.taskId).allowLocalPreparation,false);
  const exported=await exportBundle();
  const portable=JSON.parse(fs.readFileSync(path.join(exported.directory,'work.json'),'utf8'));
  assert.deepEqual(portable.tasks.find(task=>task.id===x.taskId).preparation,v);
  assert.ok(!JSON.stringify(portable).includes(secret));
  const copy=await new AppDb(path.join(exported.currentProfile,path.basename(p.databasePath))).open();
  try {assert.equal(copy.get('SELECT result_json FROM work_prepared_results WHERE job_id=?',[x.jobId]).result_json,raw);}
  finally {await copy.close();}
});

test('grant revocation, binding disable, source change and lease expiry fence a late result',async t=>{
  const {db,store,work,create}=await fixture(t);
  for(const action of ['revoke','disable','cancel','revision','lease']) {
    const bytes='fence '+action, task=await create(action,bytes), handle=await store.next(), result=await parse(work,store,handle);
    if(action==='revision') {
      const changed='revision-different';
      db.run('INSERT INTO work_revisions SELECT ?,source_id,sha256,size FROM work_revisions WHERE id=?',[changed,task.source.revisionId]);
      db.run('UPDATE work_sources SET selected_revision=? WHERE id=?',[changed,task.source.id]);
    } else if(action==='lease') db.run('UPDATE work_preparation_jobs SET lease_until=1 WHERE id=?',[handle.jobId]);
    else await store[action](task.id);
    assert.equal(store.allows(handle),false);
    await assert.rejects(store.complete(handle,result));
    const view=store.get(task.id);
    const expected=action==='cancel'||action==='disable'?'cancelled':'denied';
    if (action==='revision') assert.equal(view,undefined,'A replacement with no job must not inherit the previous revision receipt.');
    else {assert.equal(view.state,expected);assert.equal(view.receipt.bytesRead,bytes.length);}
    assert.deepEqual(db.get('SELECT state,bytes_read FROM work_preparation_receipts WHERE job_id=?',[handle.jobId]),{state:expected,bytes_read:bytes.length});
    assert.equal(queueCommittedEvent(db,handle.eventId),false);
    assert.equal(db.get('SELECT COUNT(*) n FROM work_prepared_results').n,0);
    assert.equal(await store.next(),undefined);
  }
});

test('restart reclaims one deterministic attempt, fences abandoned handles and stops after a second interruption',async t=>{
  const {db,work,store,create}=await fixture(t);
  const task=await create('crash','raw bytes'), first=await store.next();
  await parse(work,store,first);
  await db.close();await db.open();
  const other=new WorkPreparationStore(db,work);
  await other.recover();await other.recover();
  const second=await other.next();
  assert.equal(second.jobId,first.jobId);assert.equal(second.generation,first.generation+1);
  assert.equal(second.attempt,2);assert.equal(other.allows(first),false);assert.equal(store.allows(first),false);
  const result=await parse(work,other,second);await other.complete(second,result);
  assert.equal(other.get(task.id).receipt.bytesRead,first.size*2);
  assert.deepEqual(db.all('SELECT state,bytes_read FROM work_preparation_attempts WHERE job_id=? ORDER BY generation',[first.jobId]),
    [{state:'interrupted',bytes_read:first.size},{state:'success',bytes_read:first.size}]);
  const abandoned=await create('twice');
  const once=await other.next();assert.equal(once.taskId,abandoned.id);
  const next=new WorkPreparationStore(db,work);await next.recover();assert.equal((await next.next()).attempt,2);
  const last=new WorkPreparationStore(db,work);await last.recover();
  assert.equal(await last.next(),undefined);assert.equal(last.get(abandoned.id).state,'failed');
  assert.equal(last.get(abandoned.id).receipt.bytesRead,0);
});

test('unreadable, blank and empty sources retain distinct coverage; a terminal flush failure cannot replace evidence',async t=>{
  const {db,work,store,create}=await fixture(t);
  for(const [key,bytes,reading] of [['blank','\n \n','blank'],['unreadable',Buffer.from([255,10,0]),'unreadable'],['empty','','empty']]) {
    const task=await create(key,bytes);
    const handle=await store.next(), result=await parse(work,store,handle);
    if(key==='empty') {
      const fault=t.mock.method(db,'flush',async()=>{throw Error('Injected ENOSPC');});
      await assert.rejects(store.complete(handle,result),/ENOSPC/);
      await store.fail(handle,'failed','Untrusted raw text');
      fault.mock.restore();await db.flush();
    } else await store.complete(handle,result);
    const view=store.get(task.id);assert.equal(view.reading,reading);
    assert.equal(view.state,key==='unreadable'?'partial':'success');
    assert.equal(db.get('SELECT COUNT(*) n FROM work_preparation_receipts WHERE job_id=?',[handle.jobId]).n,1);
  }
});

test('a previous Work profile keeps its original intent hash and grants without retroactive attachment events',async t=>{
  const {db,create,work}=await fixture(t);
  const settings={prepareOnAttach:undefined}, old=await create('prior','unprocessed',settings), request=input('prior',settings);
  assert.equal(db.get('SELECT request_hash FROM work_assignments WHERE id=?',[old.id]).request_hash,
    hash(JSON.stringify([request.selectionId,request.connectionId,request.modelId,request.routeGeneration,request.objective,request.completionCriterion,true])));
  // The six P1.2 tables are the only storage additions. Retain all P1.1 records, including the grant and on-disk source bytes.
  for(const name of ['work_prepared_results','work_preparation_receipts','work_preparation_attempts','work_preparation_jobs','work_preparation_bindings','work_attachment_events']) {
    db.run('DROP TABLE '+name);
  }
  await db.close();await db.open();
  const store=new WorkPreparationStore(db,work);
  await store.recover();
  assert.equal(await store.next(),undefined);assert.equal(store.get(old.id),undefined);
  assert.deepEqual(await work.replay(request),old);
  await create('new','new selected source');
  assert.equal(db.get('SELECT COUNT(*) n FROM work_attachment_events WHERE task_id=?',[old.id]).n,0);
  const next=await store.next();assert.notEqual(next.taskId,old.id);
  await store.revoke(old.id);
  assert.equal(work.get(old.id).allowLocalPreparation,false);
});

test('a failed claim write cannot start the parser, and a foreign producer, causal child or changed pin cannot authorize it',async t=>{
  const {db,store,work,create}=await fixture(t), task=await create('reserve');
  const fault=t.mock.method(db,'flush',async()=>{throw Error('Injected ENOSPC');});
  await assert.rejects(store.next(),/ENOSPC/);fault.mock.restore();
  assert.equal(db.get('SELECT COUNT(*) n FROM work_prepared_results').n,0);
  const reopened=new WorkPreparationStore(db,work);await reopened.recover();
  const handle=await reopened.next();assert.equal(handle.attempt,2);
  await reopened.fail(handle,'failed','untrusted payload from path/secret');
  assert.ok(!store.get(task.id).reason.includes('secret'));
  for (const mode of ['producer','parent','digest','known-error']) {
    const task=await create(mode);
    if (mode==='known-error') {
      const c=await store.next();await store.fail(c,'failed','Local preparation timed out.');
      assert.equal(store.get(task.id).reason,'Local preparation timed out.');
      continue;
    }
    if (mode==='producer') db.run("UPDATE work_attachment_events SET producer='module' WHERE task_id=?",[task.id]);
    if (mode==='parent') db.run("UPDATE work_attachment_events SET parent_event_id='worker-output' WHERE task_id=?",[task.id]);
    if (mode==='digest') db.run("UPDATE work_preparation_bindings SET module_digest=? WHERE task_id=?",[hash('different parser'),task.id]);
    assert.equal(await store.next(),undefined);assert.equal(store.get(task.id).state,'denied');
    assert.equal(store.get(task.id).receipt.bytesRead,0);
  }
});
