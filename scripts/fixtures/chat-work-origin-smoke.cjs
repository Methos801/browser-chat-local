'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto'),{isDeepStrictEqual}=require('node:util');
const {AppDb}=require('../../dist/store/db'),{ConversationStore}=require('../../dist/store/conversations');
const {WorkStore}=require('../../dist/store/work'),{ChatAccessStore}=require('../../dist/store/chatAccess');
const {WorkSelections}=require('../../dist/services/workSelection'),{exportRollback}=require('../../dist/store/profileRollback');
const {ScratchPad}=require('../../dist/services/scratchPad');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const hash=data=>createHash('sha256').update(data).digest('hex');
const route={connectionId:'fixture',modelId:'local-test',protocol:'openai',destination:'http://localhost:8787',accountGeneration:hash('fixture route')};

test('one selected Chat document and a historical branch locator survive replay, reopen and verified rollback without copying the transcript',async t=>{
  const p=createLegacyProfile(),out=createLegacyProfile();t.after(()=>{out.cleanup();p.cleanup();});
  const db=await new AppDb(p.databasePath).open();t.after(()=>db.close());
  const history=new ConversationStore(db),access=new ChatAccessStore(db),pick=new WorkSelections(),work=new WorkStore(db,p.directory,history);
  const scratch=new ScratchPad(p.directory);
  const session=history.create(route.connectionId,route.modelId);
  history.replaceMessages(session.id,[{role:'user',content:'Private conversation body.'},{role:'assistant',content:'Private original response.'}]);
  const original=history.snapshot(session.id);
  const child=history.forkAfter(session.id,original.branchId,original.revision,original.messages[1].id,'fork');
  const origin={sessionId:session.id,branchId:child.branchId,revision:child.revision,headMessageId:child.messages[1].id};
  const root={...origin,branchId:original.branchId};
  const file='selected.md',other='other-branch.md',bytes=Buffer.from('One explicitly selected file.\r\n');
  const location=path.join(p.directory,'scratch',file);
  fs.writeFileSync(location,bytes);fs.writeFileSync(path.join(p.directory,'scratch',other),'Private sibling source.');
  access.claimFile(session.id,file,child.branchId);access.claimFile(session.id,other,original.branchId);
  function select(reference=scratch.list([file])[0]) {
    assert.deepEqual(access.files(session.id,child.branchId),[file]);
    const captured=scratch.captureSource(reference);
    return pick.captureSource(1,captured,submitted=>isDeepStrictEqual(submitted,origin)&&access.files(session.id,child.branchId).includes(file)&&
      isDeepStrictEqual(scratch.list([file])[0],reference));
  }
  // Keep the displayed path, name, MIME, length and modification time identical across the replacement.
  const fixed=new Date('2025-01-01T00:00:00.000Z');
  fs.utimesSync(location,fixed,fixed);
  const offered=scratch.list([file])[0],captured=select(offered);
  const displaced=path.join(p.directory,'scratch','moved-version.md');
  fs.renameSync(location,displaced);fs.writeFileSync(location,Buffer.alloc(bytes.length,65));fs.utimesSync(location,fixed,fixed);
  const replacement=scratch.list([file])[0];
  assert.deepEqual({...offered,revision:replacement.revision},replacement);assert.notEqual(offered.revision,replacement.revision);
  assert.throws(()=>select(offered),/revision changed/);
  assert.throws(()=>pick.consume(1,captured.selectionId,origin),/permission|changed/);
  fs.unlinkSync(location);fs.renameSync(displaced,location);
  const foreign=select();assert.throws(()=>pick.consume(1,foreign.selectionId,root),/originating branch/);
  const revoked=select();access.forgetFile(session.id,file,child.branchId);
  assert.throws(()=>pick.consume(1,revoked.selectionId,origin),/permission/);
  access.claimFile(session.id,file,child.branchId);
  const selected=select(),source=pick.consume(1,selected.selectionId,origin);
  const input={clientIntentId:'linked',selectionId:selected.selectionId,objective:'Review the selected file.',completionCriterion:'Preserve its original bytes.',
    connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration,allowLocalPreparation:false,chatOrigin:origin};
  const task=await work.create(input,source,route);
  assert.deepEqual(task.chatOrigin,origin);assert.equal(task.source.sha256,hash(bytes));assert.equal(task.allowLocalPreparation,false);
  assert.deepEqual(work.list().map(t=>t.id),[task.id]);
  assert.deepEqual(db.all('SELECT role FROM branch_transcript WHERE session_id=?',[task.sessionId]),[]);
  assert.doesNotMatch(JSON.stringify(task),/Private original response|Private sibling source/);
  assert.throws(()=>work.readSource(task.projectId,task.id,task.source.id,task.source.revisionId),/outside the approved local preparation scope/);
  assert.deepEqual(await work.replay(input),task);
  await assert.rejects(work.replay({...input,chatOrigin:root}),/creation|intent|different|another/i);
  const stale=select();
  const turn=history.acceptTurn(session.id,{branchId:child.branchId,expectedRevision:child.revision,clientSendId:'advance'},{role:'user',content:'A later exchange.'});
  history.appendForRun(session.id,child.branchId,turn.runId,{role:'assistant',content:'Later result.'});history.finishRun(session.id,child.branchId,turn.runId,'completed');
  await assert.rejects(work.create({...input,clientIntentId:'stale',selectionId:stale.selectionId},pick.consume(1,stale.selectionId,origin),route),/originating Chat changed/);
  assert.deepEqual(await work.replay(input),task);assert.equal(work.list().length,1);
  const plainInput={...input,clientIntentId:'plain',selectionId:'independent-native-selection'};delete plainInput.chatOrigin;
  const plain=await work.create(plainInput,source,route);assert.equal(plain.chatOrigin,undefined);
  await db.close();await db.open();assert.deepEqual(work.get(task.id).chatOrigin,origin);assert.deepEqual(await work.replay(input),task);
  const bundle=await exportRollback(db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(out.directory,'export'));
  const portable=JSON.parse(fs.readFileSync(path.join(bundle.directory,'work.json'),'utf8')).tasks.find(row=>row.id===task.id);
  assert.deepEqual(portable.chatOrigin,origin);assert.deepEqual(fs.readFileSync(path.join(bundle.directory,portable.source.path)),bytes);
  assert.doesNotMatch(JSON.stringify(portable),/Private conversation body|Private original response|Private sibling source/);
  const copy=await new AppDb(path.join(bundle.currentProfile,path.basename(p.databasePath))).open();
  try {
    const restored=new WorkStore(copy,bundle.currentProfile,new ConversationStore(copy)).get(task.id);
    assert.deepEqual(restored.chatOrigin,origin);assert.equal(restored.source.sha256,hash(bytes));
  } finally {await copy.close();}
});
