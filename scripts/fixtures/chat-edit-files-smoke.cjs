'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {AppDb}=require('../../dist/store/db'),{ConversationStore}=require('../../dist/store/conversations');
const {ChatAccessStore}=require('../../dist/store/chatAccess'),{ScratchPad}=require('../../dist/services/scratchPad');
const {ChatEditFileStore,prepareEditFiles}=require('../../dist/services/chatEditFiles');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const file=(name,text)=>({name,type:'text/markdown',data:new TextEncoder().encode(text).buffer});
const signal=()=>new AbortController().signal;

test('edited attachments remain private to the accepted fork through stale submissions, partial publication, restart and identical retries',async t=>{
  const profile=createLegacyProfile(),db=await new AppDb(profile.databasePath).open();
  t.after(async()=>{await db.close();profile.cleanup();});
  const history=new ConversationStore(db),scratch=new ScratchPad(path.dirname(profile.databasePath)),access=new ChatAccessStore(db);
  const session=history.create('local','model').id,root=history.snapshot(session).branchId;
  const original=history.acceptTurn(session,{branchId:root,expectedRevision:0,clientSendId:randomUUID()},{role:'user',content:'Old question'});
  history.appendForRun(session,root,original.runId,{role:'assistant',content:'Old answer'});history.finishRun(session,root,original.runId,'completed');
  const head=history.snapshot(session),intent={branchId:root,expectedRevision:head.revision,forkAt:head.messages[0].id,clientSendId:randomUUID()};
  const before=scratch.list().map(f=>f.name).sort();
  const input={excerptLimit:7,files:[file('edited.md','private full source A'),file('more.md','second new source')]};
  const prepared=await prepareEditFiles(input,intent,signal());
  assert.ok(prepared.suffix.includes('private'));assert.ok(prepared.suffix.includes('second '));assert.ok(!prepared.suffix.includes('source A'));
  assert.deepEqual(scratch.list().map(f=>f.name).sort(),before,'preparation wrote nothing to either branch');
  await assert.rejects(prepareEditFiles(input,{...intent,forkAt:undefined},signal()));
  await assert.rejects(prepareEditFiles(input,intent,AbortSignal.abort()));
  const store=new ChatEditFileStore(db,scratch,access);
  const accept=(packet,event=intent)=>{
    let run;
    db.transaction(()=>{run=history.acceptTurn(session,event,{role:'user',content:'New question'+packet.suffix});store.record(run,packet);});
    return run;
  };
  assert.throws(()=>accept(prepared,{...intent,expectedRevision:99}),/changed/);
  assert.deepEqual(access.files(session,root),[]);
  const run=accept(prepared);assert.notEqual(run.branchId,root);
  assert.deepEqual(history.load(session,root).map(m=>m.content),['Old question','Old answer']);
  assert.deepEqual(access.files(session,run.branchId),[]);
  const save=scratch.save.bind(scratch);
  let writes=0;
  scratch.save=(...args)=>{writes++;const result=save(...args);if(writes===1)throw Error('fixture interruption after file publication');return result;};
  assert.throws(()=>store.publish(run.runId),/fixture interruption/);
  assert.deepEqual(access.files(session,root),[]);assert.deepEqual(access.files(session,run.branchId),[]);
  await db.close();await db.open();
  const resumed=new ChatEditFileStore(db,scratch,access);resumed.recover();
  const owned=access.files(session,run.branchId);
  assert.equal(owned.length,2);assert.equal(writes,2,'each physical file was published once, including across restart');
  for(const [stem,body] of [['edited','private full source A'],['more','second new source']]){
    assert.equal(scratch.read(owned.find(f=>f.startsWith(stem+'_'))).toString(),body);
  }
  assert.deepEqual(access.files(session,root),[]);
  assert.ok(history.load(session,run.branchId).at(-1).content.includes('private'));
  assert.equal(accept(prepared).duplicate,true);resumed.publish(run.runId);assert.equal(writes,2);
  const different=await prepareEditFiles({...input,files:[file('edited.md','private full source B'),input.files[1]]},intent,signal());
  assert.equal(different.suffix,prepared.suffix);assert.throws(()=>accept(different),/different set of attachments/);
  assert.throws(()=>resumed.record({...run,duplicate:true}),/different set of attachments/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM chat_edit_file_pending').n,0);
  history.delete(session);assert.equal(db.get('SELECT COUNT(*) AS n FROM chat_edit_file_receipts').n,0);
});
