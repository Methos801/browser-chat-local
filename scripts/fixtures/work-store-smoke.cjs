'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { AppDb } = require('../../dist/store/db');
const { ConversationStore } = require('../../dist/store/conversations');
const { WorkStore } = require('../../dist/store/work');
const { exportRollback } = require('../../dist/store/profileRollback');
const { createLegacyProfile } = require('./legacy-profile.cjs');

const hash = raw => createHash('sha256').update(raw).digest('hex');
const file = {name:'.notes.md',mimeType:'text/markdown',bytes:Buffer.from('Meeting fixture\n')};
const route = {connectionId:'local',modelId:'fixture',protocol:'openai',destination:'http://localhost:5049/v1/chat/completions',accountGeneration:hash('pinned account')};
const input = (key,extras={}) => ({clientIntentId:key,selectionId:'selection-'+key,objective:'Review café meeting notes',
  completionCriterion:'State the recorded decision with a citation.',connectionId:route.connectionId,modelId:route.modelId,
  routeGeneration:route.accountGeneration,allowLocalPreparation:true,...extras});
const read = (work,t) => work.readSource(t.projectId,t.id,t.source.id,t.source.revisionId);

async function fixture(t) {
  const p=createLegacyProfile();
  const db=await new AppDb(p.databasePath).open();
  const history=new ConversationStore(db);
  t.after(async()=>{await db.close();p.cleanup();});
  return {...p,db,history,work:new WorkStore(db,p.directory,history)};
}

test('one intent creates one local assignment, independent source access and no Chat capability',async t=>{
  const p=await fixture(t), {work,db,history}=p;
  const before=history.list().map(c=>c.id);
  assert.deepEqual(work.list(),[]);
  assert.equal(fs.existsSync(path.join(p.directory,'work-content')),false);
  const args=input('first');
  const [first,repeated]=await Promise.all([work.create(args,file,route),work.create(args,file,route)]);
  assert.deepEqual(first,repeated);
  assert.deepEqual(await work.replay(args),first);
  assert.deepEqual(first.route,route);
  assert.equal(first.source.name,'.notes.md');
  assert.deepEqual(read(work,first),file.bytes);
  await assert.rejects(work.replay({...args,completionCriterion:'Different instruction'}));
  await assert.rejects(work.create(input('second',{selectionId:args.selectionId}),file,route));
  await assert.rejects(work.create(input('other'),file,{...route,accountGeneration:hash('changed endpoint')}));
  const second=await work.create(input('independent'),file,route);
  const denied=await work.create(input('no-preparation',{allowLocalPreparation:false}),{...file,name:'different.txt',mimeType:'text/plain',bytes:Buffer.alloc(0)},route);
  assert.equal(denied.preparationGrant,undefined);
  assert.notEqual(first.projectId,second.projectId);
  assert.notEqual(first.source.id,second.source.id);
  assert.notEqual(first.source.revisionId,second.source.revisionId);
  assert.equal(first.source.sha256,second.source.sha256);
  assert.throws(()=>work.readSource(first.projectId,first.id,second.source.id,second.source.revisionId));
  assert.throws(()=>work.readSource(second.projectId,first.id,first.source.id,first.source.revisionId));
  assert.throws(()=>read(work,denied));
  assert.deepEqual(fs.readdirSync(path.join(p.directory,'work-content')).sort(),[hash(file.bytes),hash(Buffer.alloc(0))].sort());
  assert.deepEqual(history.list().map(c=>c.id),before);
  assert.equal(history.get(first.sessionId),undefined);
  assert.throws(()=>history.snapshot(first.sessionId));
  assert.throws(()=>history.load(first.sessionId));
  assert.throws(()=>history.rename(first.sessionId,'unauthorized'));
  assert.throws(()=>history.delete(first.sessionId));
  assert.throws(()=>history.append(first.sessionId,{role:'user',content:'unauthorized'}));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM branch_runs').n,0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM work_projects').n,3);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM branch_tasks WHERE controller_id='work:v1'").n,3);
  await db.close();await db.open();
  const reopened=new WorkStore(db,p.directory,history);
  assert.deepEqual(reopened.get(first.id),first);
  assert.deepEqual(read(reopened,first),file.bytes);
  assert.deepEqual(await reopened.replay(args),first);
});

test('offline assignment remains scoped and binds one explicit route across reopen',async t=>{
  const p=await fixture(t), {work,db,history}=p;
  const args=input('offline'); delete args.connectionId; delete args.modelId; delete args.routeGeneration;
  const task=await work.create(args,file,null);
  assert.equal(task.route,null);
  assert.deepEqual(read(work,task),file.bytes);
  assert.deepEqual(await work.replay(args),task);
  await assert.rejects(work.replay({...args,connectionId:route.connectionId}),/Invalid Work assignment/);
  await db.close(); await db.open();
  const reopened=new WorkStore(db,p.directory,history);
  assert.equal(reopened.get(task.id).route,null);
  await assert.rejects(reopened.setRoute(task.id,route,()=>{throw Error("binding failed");}),/binding failed/);
  assert.equal(reopened.get(task.id).route,null);
  assert.deepEqual(db.get('SELECT connection_id,model_id FROM conversations WHERE id=?',[task.sessionId]),{connection_id:"",model_id:""});
  const assigned=await reopened.setRoute(task.id,route);
  assert.deepEqual(assigned.route,route);
  assert.equal(assigned.sessionId,task.sessionId);
  assert.equal(assigned.branchId,task.branchId);
  assert.deepEqual(await reopened.setRoute(task.id,route),assigned);
  await assert.rejects(reopened.setRoute(task.id,{...route,modelId:'different'}),/already has an answer route/);
  assert.deepEqual((await reopened.replay(args)).route,route);
  await db.close(); await db.open();
  assert.deepEqual(new WorkStore(db,p.directory,history).get(task.id),assigned);
  assert.deepEqual(db.get('SELECT connection_id,model_id FROM conversations WHERE id=?',[task.sessionId]),{connection_id:route.connectionId,model_id:route.modelId});
});

test('bad names, excess bytes, tampering and links cannot select unrelated content',async t=>{
  const p=await fixture(t), {work}=p;
  for(const name of ['../sibling.md','a\\b.txt','.md','a.pdf','confusing\u202E.md']) {
    await assert.rejects(work.create(input(name),{...file,name},route));
  }
  await assert.rejects(work.create(input('oversize'),{...file,bytes:Buffer.alloc(25*1024*1024+1)},route));
  const task=await work.create(input('valid'),file,route);
  const blob=path.join(p.directory,'work-content',task.source.sha256), external=path.join(p.directory,'scratch','foreign.txt');
  fs.writeFileSync(blob,Buffer.alloc(file.bytes.length,42));
  assert.throws(()=>read(work,task),/differ/);
  await assert.rejects(work.create(input('same-digest'),file,route));
  fs.unlinkSync(blob);
  fs.writeFileSync(external,file.bytes);
  fs.linkSync(external,blob);
  assert.throws(()=>read(work,task),/regular/);
  assert.deepEqual(fs.readFileSync(external),file.bytes);
  assert.equal(work.list().length,1);
});

test('a failed metadata flush retries the existing identity and startup reclaims only journal-owned orphan content',async t=>{
  const p=await fixture(t), {db,history,work}=p;
  const fault=t.mock.method(db,'flush',async()=>{throw Error('Injected ENOSPC');});
  const args=input('disk-full');
  await assert.rejects(work.create(args,file,route),/ENOSPC/);
  fault.mock.restore();
  const repaired=await work.replay(args);
  assert.ok(repaired);
  assert.deepEqual(await work.create(args,file,route),repaired);
  const root=path.join(p.directory,'work-content'), orphan=Buffer.from('uncommitted'),digest=hash(orphan);
  fs.writeFileSync(path.join(root,digest),orphan);
  fs.writeFileSync(path.join(root,'.pending-'+digest),digest);
  fs.writeFileSync(path.join(root,'unrelated.txt'),'unchanged');
  await db.close();await db.open();
  const reopened=new WorkStore(db,p.directory,history);
  assert.equal(fs.existsSync(path.join(root,digest)),false);
  assert.equal(fs.existsSync(path.join(root,'.pending-'+digest)),false);
  assert.equal(fs.readFileSync(path.join(root,'unrelated.txt'),'utf8'),'unchanged');
  assert.deepEqual(read(reopened,repaired),file.bytes);
});

test('rollback preserves scoped Work sources and portable assignments; v1 and unknown artifacts remain isolated',async t=>{
  const p=await fixture(t), target=createLegacyProfile();
  t.after(target.cleanup);
  const a=await p.work.create(input('a'),file,route);
  const b=await p.work.create(input('b',{allowLocalPreparation:false}),file,route);
  const unselected=hash('untracked');
  fs.writeFileSync(path.join(p.directory,'work-content',unselected),'untracked');
  const exported=await exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'bundle'));
  const portable=JSON.parse(fs.readFileSync(path.join(exported.directory,'work.json'),'utf8'));
  assert.equal(portable.tasks.length,2);
  assert.equal(portable.tasks.find(t=>t.id===a.id).source.path,'current-v2/work-content/'+a.source.sha256);
  assert.deepEqual(fs.readdirSync(path.join(exported.currentProfile,'work-content')),[a.source.sha256]);
  assert.equal(fs.existsSync(path.join(exported.legacyProfile,'work-content')),false);
  const moved=await new AppDb(path.join(exported.currentProfile,'browser-chat.sqlite')).open();
  try{
    const restored=new WorkStore(moved,exported.currentProfile,new ConversationStore(moved));
    assert.deepEqual(restored.get(a.id),a);
    assert.deepEqual(read(restored,a),file.bytes);
    assert.throws(()=>read(restored,b));
  }finally{await moved.close();}
  fs.writeFileSync(path.join(p.directory,'work-content',a.source.sha256),Buffer.alloc(file.bytes.length));
  await assert.rejects(exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'tampered')),/checksum/);
});

test('explicit raw recovery retains candidate Work bytes and labels a damaged revision',async t=>{
  const p=await fixture(t), out=createLegacyProfile();t.after(out.cleanup);
  const task=await p.work.create(input('recovery'),file,route);
  await p.db.close();
  const altered=Buffer.alloc(file.bytes.length,53), digest=task.source.sha256;
  fs.writeFileSync(path.join(p.directory,'work-content',digest),altered);
  fs.writeFileSync(p.databasePath,'damaged database');
  const failure=await p.db.open().then(()=>assert.fail('Expected recovery'),error=>error);
  const dest=path.join(out.directory,'recovery');failure.exportTo(dest);
  assert.deepEqual(fs.readFileSync(path.join(dest,'work-content',digest)),altered);
  const inventory=JSON.parse(fs.readFileSync(path.join(dest,fs.readdirSync(dest).find(name=>name.startsWith('recovery-inventory-'))),'utf8'));
  assert.equal(inventory.unverifiedWorkObjects[0].expectedSha256,digest);
  assert.equal(inventory.unverifiedWorkObjects[0].observedSha256,hash(altered));
});


test('larger captures survive creation, replacement, reopening and physical export',async t=>{
  const p=await fixture(t),target=createLegacyProfile();t.after(target.cleanup);
  const large={name:'large.md',mimeType:'text/markdown',bytes:Buffer.alloc(25*1024*1024,65)};
  const created=await p.work.create(input('large-created'),large,route);
  assert.deepEqual(read(p.work,created),large.bytes);
  const initial=await p.work.create(input('large-replacement'),file,route);
  const replaced=await p.work.replaceSource({taskId:initial.id,expectedRevisionId:initial.source.revisionId,selectionId:'large',clientIntentId:'large-replace',allowLocalPreparation:true,prepareOnAttach:false},large);
  assert.deepEqual(read(p.work,replaced),large.bytes);
  await p.db.close();await p.db.open();
  assert.deepEqual(read(p.work,p.work.get(initial.id)),large.bytes);
  const bundle=await exportRollback(p.db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'bundle-large'));
  assert.deepEqual(fs.readFileSync(path.join(bundle.currentProfile,'work-content',replaced.source.sha256)),large.bytes);
});
