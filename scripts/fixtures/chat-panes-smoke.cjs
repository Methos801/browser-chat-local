'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const {mkdirSync,renameSync,rmdirSync}=require('node:fs');
const path=require('node:path');
const {AppDb}=require('../../dist/store/db');
const {ChatPanes}=require('../../dist/store/chatPanes');
const {ConversationStore}=require('../../dist/store/conversations');
const {PaneWriter}=require('../../dist/chatPaneClient');
const {createLegacyProfile}=require('./legacy-profile.cjs');

const digest=data=>createHash('sha256').update(data).digest('hex');
const route=modelId=>({connectionId:'synthetic',modelId,protocol:'openai',destination:'http://127.0.0.1:8765/v1/chat/completions',accountGeneration:digest('fixture-only')});
async function fixture(t) {
  const p=createLegacyProfile(),db=await new AppDb(p.databasePath).open(),history=new ConversationStore(db),panes=new ChatPanes(db,history);
  const persist=async()=>{await db.flush();await db.close();await db.open();};
  t.after(async()=>{await db.close();p.cleanup();});
  return {...p,db,history,panes,persist};
}
const save=(panes,pane,patch)=>{
  const ack=panes.save({paneId:pane.id,sessionId:pane.sessionId,branchId:pane.branchId,expectedRevision:pane.revision,patch});
  return panes.get(ack.id);
};
const binary=(name,values)=>({name,type:'application/octet-stream',data:Uint8Array.from(values).buffer});

test('a failed branch bind or tab close leaves the original pane editable and retryable',async t=>{
  const {db,history,panes,databasePath,persist}=await fixture(t);
  const source=history.create('synthetic','A'),destination=history.create('synthetic','B');
  const original=save(panes,panes.open(source.id),{draft:'source draft'});
  const other=save(panes,panes.open(destination.id),{draft:'destination draft'});
  panes.close(other.id);
  const originalLayout=panes.state();
  const runWithDiskFailure=run=>{
    const backup=databasePath+'.fixture-backup';
    renameSync(databasePath,backup);
    mkdirSync(databasePath);
    try{assert.throws(run,/Invalid existing profile file/);}
    finally{rmdirSync(databasePath);renameSync(backup,databasePath);}
  };
  runWithDiskFailure(()=>panes.bind(original.id,destination.id));
  assert.deepEqual(panes.get(original.id),original);
  runWithDiskFailure(()=>panes.close(original.id));
  assert.deepEqual(panes.state(),originalLayout);
  const edited=save(panes,original,{draft:'source draft after failure'});
  const switched=panes.bind(edited.id,destination.id);
  assert.equal(switched.draft,'destination draft');
  const restored=panes.open(source.id);
  assert.equal(restored.draft,'source draft after failure');
  await persist();
  assert.deepEqual(panes.get(restored.id),restored);
  assert.deepEqual(panes.get(switched.id),switched);
});

test('failed atomic write recovers the latest draft and only exports once for concurrent revision acknowledgements',async t=>{
  const {db,history,panes,databasePath,persist}=await fixture(t);
  const source=history.create('synthetic','A'),destination=history.create('synthetic','B');
  const original=save(panes,panes.open(source.id),{attachments:[binary('retained.bin',[0,255,7])]});
  await db.flush();
  const get=panes.get.bind(panes);
  const saveChatPane=async update=>{
    const ack=panes.save(update);
    assert.deepEqual(Object.keys(ack).sort(),['branchId','id','revision','sessionId']);
    await db.flushScheduled();
    return ack;
  };
  const writer=new PaneWriter(original,{saveChatPane,getChatPaneRevision:async id=>panes.revision(id),bindChatPane:async(...args)=>panes.bind(...args)});
  const backup=databasePath+'.fixture-backup';
  renameSync(databasePath,backup);
  mkdirSync(databasePath);
  let failure;
  try{
    failure=await writer.patch({draft:'first edit',scrollTop:31}).catch(error=>error);
    assert.ok(failure instanceof Error);
    assert.equal(writer.saved.revision,original.revision);
    assert.equal(panes.revision(original.id).revision,original.revision+1);
  }finally{
    rmdirSync(databasePath);
    renameSync(backup,databasePath);
  }
  await writer.patch({draft:'kept latest edit'});
  await writer.bind(destination.id);
  assert.equal(writer.saved.draft,'');
  const restored=panes.open(source.id);
  assert.deepEqual([restored.draft,restored.scrollTop,restored.attachments],['kept latest edit',31,original.attachments]);
  await db.flush();

  let exports=0;
  const exportDb=db.db.export.bind(db.db);
  db.db.export=()=>{exports++;return exportDb();};
  panes.get=()=>{throw Error('Draft writes must never load full pane files.');};
  const update=(pane,patch)=>({paneId:pane.id,sessionId:pane.sessionId,branchId:pane.branchId,expectedRevision:pane.revision,patch});
  try{
    await Promise.all([saveChatPane(update(restored,{scrollTop:52})),saveChatPane(update(writer.saved,{draft:'other pane'}))]);
  }finally{panes.get=get;}
  assert.equal(exports,1);
  await persist();
  assert.equal(panes.get(restored.id).scrollTop,52);
  assert.deepEqual(panes.get(restored.id).attachments,original.attachments);
  assert.equal(panes.get(writer.saved.id).draft,'other pane');
});

test('pane drafts, ordered binary attachments, scope fences and focused split survive reopening without copying transcripts',async t=>{
  const {db,history,panes,persist,databasePath}=await fixture(t);
  const before=db.get('SELECT count(*) n FROM session_messages').n;
  let a=panes.openDraft();assert.equal(a.sessionId,null);
  const files=[binary('same.bin',[0,255,128,0]),binary('other.bin',[20,0,100])];
  a=save(panes,a,{draft:'unsubmitted A',attachments:files,scrollTop:42.5,route:route('A'),skillIds:['one'],tools:false,reasoning:true,status:'draft saved',error:'fixture'});
  assert.throws(()=>panes.close(a.id),/clear its text/);assert.deepEqual(panes.get(a.id),a);
  const session=history.create('synthetic','A');a=panes.bind(a.id,session.id);
  assert.equal(a.draft,'unsubmitted A');assert.deepEqual(a.attachments,files);
  const b=save(panes,panes.open(history.create('synthetic','B').id),{draft:'B only',attachments:[binary('same.bin',[64,99])],route:route('B'),scrollTop:7});
  panes.split(a.id);panes.select(a.id);
  assert.equal(panes.state().activePaneId,a.id);assert.equal(panes.state().splitPaneId,b.id);
  assert.equal(panes.state().panes.some(p=>'attachments' in p||'draft' in p),false);
  const third=panes.openDraft();assert.equal(panes.state().splitPaneId,b.id);
  panes.select(a.id);panes.close(third.id);assert.equal(panes.state().splitPaneId,b.id);
  assert.throws(()=>panes.save({paneId:a.id,sessionId:b.sessionId,branchId:a.branchId,expectedRevision:a.revision,patch:{draft:'foreign'}}),/changed/);
  assert.throws(()=>save(panes,{...a,revision:a.revision-1},{draft:'stale'}),/changed/);
  assert.throws(()=>save(panes,a,{attachments:[binary('../escape',[0])]}),/named draft/);
  assert.throws(()=>save(panes,a,{editTarget:'foreign'}),/user message/);
  assert.deepEqual(panes.get(a.id),a);assert.deepEqual(panes.get(b.id),b);
  await persist();assert.deepEqual(panes.get(a.id),a);assert.deepEqual(panes.get(b.id),b);
  assert.equal(panes.state().activePaneId,a.id);assert.equal(panes.state().splitPaneId,b.id);
  const physical=new DatabaseSync(databasePath,{readOnly:true});
  try {
    const stored=physical.prepare('SELECT bytes,sha256 FROM chat_pane_attachments a JOIN chat_panes p ON a.state_id=p.state_id WHERE p.id=? ORDER BY position').all(a.id);
    assert.deepEqual(stored.map(row=>[...row.bytes]),files.map(f=>[...new Uint8Array(f.data)]));
    for (const row of stored)assert.equal(row.sha256,digest(row.bytes));
  } finally {physical.close();}
  panes.close(a.id);assert.ok(history.get(a.sessionId));assert.throws(()=>panes.get(a.id),/closed/);
  const restored=panes.open(a.sessionId,a.branchId);assert.equal(restored.id,a.id);assert.deepEqual(restored.attachments,files);
  assert.equal(db.get('SELECT count(*) n FROM session_messages').n,before);
  history.delete(a.sessionId);assert.equal(panes.state().panes.some(p=>p.sessionId===a.sessionId),false);
  assert.deepEqual(panes.get(b.id),b);await persist();assert.equal(db.get('PRAGMA foreign_key_check'),undefined);
});

test('explicit branches keep complete tool exchange references; editing, scope-aware search and original answers remain independent',async t=>{
  const {history,db,panes,persist}=await fixture(t),session=history.create('fixture','M'),pane=panes.open(session.id);
  history.replaceMessages(session.id,[{role:'user',content:'original %_ fixture'},
    {role:'assistant',toolCalls:[{id:'id1',name:'local_read',arguments:'{}'},{id:'id2',name:'local_count',arguments:{}}]},
    {role:'tool',toolCallId:'id2',toolResult:'first result'},{role:'tool',toolCallId:'id1',content:'selected content'},
    {role:'assistant',content:'x'.repeat(27000)+' critical-needle at end'},{role:'user',content:'later user'},{role:'assistant',content:'later answer'}]);
  const source=history.snapshot(session.id),selected=source.messages[4],rowCount=db.get('SELECT count(*) n FROM session_messages').n;
  const fork=history.forkAfter(session.id,source.branchId,source.revision,selected.id,'same-fork');
  assert.deepEqual(fork.messages,source.messages.slice(0,5));assert.equal(fork.branches.find(b=>b.id===fork.branchId).forkKind,'after');
  assert.equal(db.get('SELECT count(*) n FROM session_messages').n,rowCount);assert.deepEqual(history.snapshot(session.id).messages,source.messages);
  assert.equal(history.forkAfter(session.id,source.branchId,source.revision,selected.id,'same-fork').branchId,fork.branchId);
  assert.throws(()=>history.forkAfter(session.id,source.branchId,source.revision,source.messages[0].id,'same-fork'),/another exchange/);
  assert.throws(()=>history.forkAfter(session.id,source.branchId,source.revision,source.messages[1].id,'incomplete'),/completed assistant/);
  assert.throws(()=>history.forkAfter(session.id,source.branchId,source.revision-1,selected.id,'stale'),/branch changed/);
  assert.equal(history.search('critical-needle').filter(h=>h.messageId===selected.id).length,2);
  assert.equal(history.search('%_ fixture').filter(h=>h.messageId).length,2);assert.ok(history.search('critical-needle').every(h=>h.snippet.includes('critical-needle')));
  const original=save(panes,pane,{draft:'original composer',attachments:[binary('own.bin',[1])],editTarget:source.messages[0].id});
  const child=panes.bind(original.id,session.id,fork.branchId);
  assert.equal(child.title,'original %_ fixture · Branch 1');
  assert.equal(child.id,original.id);assert.equal(child.draft,'');assert.equal(child.editTarget,null);assert.equal(child.attachmentCount,0);
  const again=panes.open(session.id,source.branchId);assert.notEqual(again.id,child.id);assert.deepEqual(again.attachments,original.attachments);
  const edit=history.acceptTurn(session.id,{branchId:fork.branchId,expectedRevision:fork.revision,clientSendId:'edit',forkAt:fork.messages[0].id},{role:'user',content:'edited'});
  history.appendForRun(session.id,edit.branchId,edit.runId,{role:'assistant',content:'other answer'});history.finishRun(session.id,edit.branchId,edit.runId,'completed');
  assert.equal(history.snapshot(session.id,edit.branchId).branches.find(b=>b.id===edit.branchId).forkKind,'edit');
  assert.equal(history.search('other answer').filter(h=>h.messageId).length,1);
  const other=history.create('fixture','M');history.replaceMessages(other.id,[{role:'user',content:'Work-secret-content'},{role:'assistant',content:'sensitive'}]);
  const foreign=history.snapshot(other.id);db.run("INSERT INTO branch_tasks VALUES (?,?,?,'work:v1',0,'active')",['work-secret',other.id,foreign.branchId]);
  assert.deepEqual(history.search('Work-secret'),[]);assert.throws(()=>panes.open(other.id),/own Chat/);
  assert.throws(()=>history.forkAfter(other.id,foreign.branchId,foreign.revision,foreign.messages[1].id,'work'),/Work/);
  assert.throws(()=>history.forkAfter(session.id,source.branchId,source.revision,foreign.messages[1].id,'other'),/selected branch/);
  await persist();assert.deepEqual(history.snapshot(session.id,fork.branchId).messages,fork.messages);
  assert.deepEqual(history.snapshot(session.id).messages,source.messages);
  history.delete(session.id);await persist();assert.equal(db.get('PRAGMA foreign_key_check'),undefined);
});

test('broadcast pins selected text and recipients only; result branches, causal IDs and one-time transport claims survive a process restart',async t=>{
  const {db,history,panes,persist,databasePath}=await fixture(t),source=history.create('synthetic','A');
  history.replaceMessages(source.id,[{role:'user',content:'private original transcript'}]);const origin=panes.open(source.id);
  save(panes,origin,{draft:'unsent private notes',attachments:[binary('private.bin',[1,2,3])]});
  const input={clientIntentId:'intent',prompt:'Compare.',context:'Selected evidence only.',recipients:[route('A'),route('B')]};
  const before=history.list().length,group=panes.broadcast(input);
  assert.equal(history.list().length,before+2);assert.equal(new Set(group.recipients.map(r=>r.clientSendId)).size,2);
  assert.equal(panes.state().activePaneId,origin.id);
  assert.ok(!JSON.stringify(group).includes('private'));
  assert.throws(()=>panes.broadcast({...input,prompt:'rewritten'}),/different input/);
  assert.throws(()=>panes.broadcast({...input,clientIntentId:'zero',recipients:[]}),/1–4/);
  assert.throws(()=>panes.broadcast({...input,clientIntentId:'duplicate',recipients:[route('A'),route('A')]}),/once/);
  assert.throws(()=>panes.broadcast({...input,clientIntentId:'smuggle',attachments:[]}),/explicit/);
  assert.throws(()=>panes.claimBroadcast(group.groupId,origin.id),/outside/);
  const [a,b]=group.recipients;
  for (const r of [a,b]) {
    assert.deepEqual(history.snapshot(r.sessionId,r.branchId).messages,[]);
    const pane=panes.get(r.paneId);assert.deepEqual(pane.route,r.route);assert.deepEqual(pane.attachments,[]);assert.equal(pane.tools,false);assert.deepEqual(pane.skillIds,[]);
  }
  // Exit a separate process immediately after the durable claim, before a transport or branch run exists.
  await db.close();
  const child=spawnSync(process.execPath,['-e',`
    const {AppDb}=require('./dist/store/db'),{ChatPanes}=require('./dist/store/chatPanes'),{ConversationStore}=require('./dist/store/conversations');
    (async()=>{const db=await new AppDb(process.argv[1]).open(),p=new ChatPanes(db,new ConversationStore(db));
      if(!p.claimBroadcast(process.argv[2],process.argv[3]))throw Error('Missing first claim');
      await db.flush();process.exit(37);})().catch(e=>{console.error(e);process.exit(1);});
  `,databasePath,group.groupId,a.paneId],{cwd:path.resolve(__dirname,'../..'),encoding:'utf8'});
  assert.equal(child.status,37,child.stderr);await db.open();
  assert.equal(panes.claimBroadcast(group.groupId,a.paneId),undefined);
  assert.deepEqual(panes.broadcast(input).recipients.map(r=>r.claimed),[true,false]);assert.equal(history.list().length,before+2);
  assert.equal(db.get("SELECT count(*) n FROM branch_runs WHERE session_id IN (?,?)",[a.sessionId,b.sessionId]).n,0);
  const changed=save(panes,panes.get(b.paneId),{route:route('other')});
  for(const destination of ['http://name:password@127.0.0.1:8765/v1/chat/completions','http://127.0.0.1:8765/path?key=hidden','http://localhost/path#anchor'])
    assert.throws(()=>save(panes,changed,{route:{...route('other'),destination}}),/reviewed provider endpoint/);
  assert.throws(()=>panes.claimBroadcast(group.groupId,b.paneId),/route changed/);save(panes,changed,{route:b.route});
  history.append(b.sessionId,{role:'user',content:'separate interaction'});assert.throws(()=>panes.claimBroadcast(group.groupId,b.paneId),/no longer empty/);
  assert.throws(()=>db.run("UPDATE chat_broadcast_recipients SET claimed_at=NULL WHERE pane_id=?",[a.paneId]),/cannot be reopened/);
  const solo=panes.broadcast({...input,clientIntentId:'solo',recipients:[route('one')]});assert.equal(solo.recipients.length,1);
  const single=solo.recipients[0];history.delete(single.sessionId);await persist();
  assert.equal(panes.broadcast({...input,clientIntentId:'solo',recipients:[route('one')]}).recipients[0].sessionId,single.sessionId);
  assert.throws(()=>panes.claimBroadcast(solo.groupId,single.paneId),/closed|unavailable/);
});
