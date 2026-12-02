'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const initSqlJs = require('sql.js');
const { createLegacyProfile, verifyLegacyProfile } = require('./legacy-profile.cjs');
const { AppDb } = require('../../dist/store/db');
const { initializeBranches } = require('../../dist/store/branchSchema');
const { ConversationStore } = require('../../dist/store/conversations');
const { ChatAccessStore } = require('../../dist/store/chatAccess');
const { rollbackAvailability, exportRollback } = require('../../dist/store/profileRollback');

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = filename => JSON.parse(fs.readFileSync(filename,'utf8'));
function profile(t) { const p=createLegacyProfile(); t.after(p.cleanup); return p; }
async function active(t, options = {}) {
  const p=profile(t), cfg=options.mcpConfigPath??path.join(p.directory,'mcp.config.json');
  const db=await new AppDb(p.databasePath,options).open();
  t.after(async()=>{if(db.isOpen)await db.close();});
  return {...p,cfg,db,status:()=>rollbackAvailability(db,p.databasePath,cfg),exportTo:dest=>exportRollback(db,p.databasePath,cfg,dest)};
}
function snapshot(p) {
  const store=p.databasePath+'.migration-v2';
  const marker=path.join(store,'state.json');
  const info=json(marker);
  return {store,marker,info,backup:path.join(store,info.id,'profile')};
}

test('matched copies preserve changed chats, scoped artifact bytes, original card paths, and work added after export',async t=>{
  const p=await active(t), out=profile(t);
  assert.deepEqual(await p.status(),{available:true});
  const conversation=new ConversationStore(p.db), access=new ChatAccessStore(p.db);
  const session=conversation.create('connection-local','m').id;
  const card={role:'assistant',content:'Use the file.',toolCalls:[{id:'card',name:'document_assemble',arguments:'{}'}]};
  const location=path.join(p.directory,'scratch','draft.md');
  const result={role:'tool',toolCallId:'card',content:JSON.stringify({name:'draft.md',path:location})};
  conversation.append(session,{role:'user',content:'New export request'});
  conversation.append(session,card);
  conversation.append(session,result);
  fs.writeFileSync(location,'scoped output\n');
  access.claimFile(session,'draft.md');
  access.claimFile(session,'missing.md');
  await p.db.flush();
  const before=fs.readFileSync(p.databasePath);
  const exported=await p.exportTo(path.join(out.directory,'bundle'));
  assert.deepEqual(fs.readFileSync(p.databasePath),before);
  verifyLegacyProfile(exported.legacyProfile);
  assert.deepEqual(fs.readFileSync(path.join(exported.currentProfile,'browser-chat.sqlite')),before);
  const index=json(path.join(exported.directory,'artifacts.json'));
  const output=index.artifacts.find(f=>f.name==='draft.md');
  assert.equal(output.scope,'session');
  assert.equal(output.sessionId,session);
  assert.equal(output.branchId,conversation.snapshot(session).branchId);
  assert.equal(output.changeSinceSnapshot,'added');
  assert.equal(digest(fs.readFileSync(path.join(exported.directory,output.path))),output.sha256);
  assert.ok(index.unresolved.some(item=>item.kind==='missing-file' && item.name==='missing.md'));
  const history=json(path.join(exported.directory,'conversations.json'));
  const added=history.sessions.find(s=>s.id===session);
  assert.equal(added.origin,'post-upgrade');
  assert.deepEqual(added.branches[0].messages.map(m=>m.message),conversation.load(session));
  assert.deepEqual(added.branches[0].messages.at(-1).message,result);
  const handoff=fs.readFileSync(exported.handoffPath,'utf8');
  assert.match(handoff,/Files & outputs/);
  assert.match(handoff,/new profile folder or a different OS account/i);
  assert.match(handoff,/Reconnect account/);
  const manifest=json(path.join(exported.directory,'manifest.json'));
  for(const file of manifest.portable) assert.equal(digest(fs.readFileSync(path.join(exported.directory,file.name))),file.sha256);
  assert.equal(fs.existsSync(path.join(exported.directory,'INCOMPLETE.txt')),false);
  conversation.append(session,{role:'user',content:'Later change'});
  await p.db.flush();
  assert.equal(conversation.load(session).at(-1).content,'Later change');
  assert.deepEqual(fs.readFileSync(path.join(exported.currentProfile,'browser-chat.sqlite')),before);
  const companion=await new AppDb(path.join(exported.currentProfile,'browser-chat.sqlite')).open();
  try {assert.deepEqual(new ConversationStore(companion).load(session).at(-1),result);} finally {await companion.close();}
});

test('portable artifacts identify the owning fork, including files missing from disk',async t=>{
  const p=await active(t), out=profile(t);
  const conversation=new ConversationStore(p.db), access=new ChatAccessStore(p.db);
  const session=conversation.create('connection-local','m').id;
  conversation.append(session,{role:'user',content:'Start a branch'});
  conversation.append(session,{role:'assistant',content:'Branch from here'});
  const root=conversation.snapshot(session);
  const fork=conversation.forkAfter(session,root.branchId,root.revision,root.messages.at(-1).id,'rollback-fork');
  fs.writeFileSync(path.join(p.directory,'scratch','fork-only.md'),'fork-specific output');
  access.claimFile(session,'fork-only.md',fork.branchId);
  access.claimFile(session,'fork-missing.md',fork.branchId);
  assert.deepEqual(access.files(session,root.branchId),[]);
  await p.db.flush();
  const exported=await p.exportTo(path.join(out.directory,'bundle'));
  const index=json(path.join(exported.directory,'artifacts.json'));
  const file=index.artifacts.find(row=>row.name==='fork-only.md');
  assert.deepEqual([file.sessionId,file.branchId],[session,fork.branchId]);
  const missing=index.unresolved.find(row=>row.kind==='missing-file' && row.name==='fork-missing.md');
  assert.deepEqual([missing.sessionId,missing.branchId],[session,fork.branchId]);
});

test('a missing, changed, or entirely foreign migration snapshot cannot be exported',async t=>{
  const p=await active(t),foreign=await active(t),out=profile(t);
  const own=snapshot(p), other=snapshot(foreign);
  const dest=path.join(out.directory,'blocked');
  const current=fs.readFileSync(p.databasePath);
  const artifact=path.join(own.backup,'scratch','minutes.md');
  const bytes=fs.readFileSync(artifact), changed=Buffer.from(bytes);changed[0]^=1;
  fs.writeFileSync(artifact,changed);
  assert.equal((await p.status()).available,false);
  await assert.rejects(p.exportTo(dest));
  fs.writeFileSync(artifact,bytes);
  fs.renameSync(own.store,own.store+'-retained');
  assert.equal((await p.status()).available,false);
  fs.cpSync(other.store,own.store,{recursive:true,errorOnExist:true,force:false});
  assert.match((await p.status()).reason,/does not match/);
  await assert.rejects(p.exportTo(dest));
  assert.equal(fs.existsSync(dest),false);
  assert.deepEqual(fs.readFileSync(p.databasePath),current);
});

test('pending accepted edits are installable from the exported v2 without forcing a write to the active file',async t=>{
  const p=await active(t,{saveDelayMs:60_000}),out=profile(t);
  const before=fs.readFileSync(p.databasePath);
  const history=new ConversationStore(p.db), id=history.create('c','model').id;
  history.append(id,{role:'user',content:'Waiting for ordinary save'});
  const result=await p.exportTo(path.join(out.directory,'pending'));
  assert.deepEqual(fs.readFileSync(p.databasePath),before);
  const exported=await new AppDb(path.join(result.currentProfile,'browser-chat.sqlite')).open();
  try {assert.equal(new ConversationStore(exported).load(id)[0].content,'Waiting for ordinary save');}
  finally {await exported.close();}
  await p.db.flush();
});

test('exclusive destination bounds, external references, and partial failure preserve both sources',async t=>{
  const patches=profile(t),external=path.join(patches.directory,'intentionally-unavailable.json');
  const p=await active(t,{mcpConfigPath:external}),out=profile(t), current=fs.readFileSync(p.databasePath);
  const nested=path.join(p.directory,'scratch','nested');
  await assert.rejects(p.exportTo(nested));
  await assert.rejects(p.exportTo(out.directory));
  await assert.rejects(exportRollback(p.db,patches.databasePath,external,path.join(out.directory,'mismatch')));
  const destination=path.join(out.directory,'incomplete');
  const real=fs.fsyncSync;
  let seen=0;
  const fault=t.mock.method(fs,'fsyncSync',fd=>{
    if(fs.existsSync(path.join(destination,'current-v2')) && ++seen===1)throw Object.assign(Error('Injected disk full'),{code:'ENOSPC'});
    return real(fd);
  });
  try {await assert.rejects(p.exportTo(destination),/incomplete/);} finally {fault.mock.restore();}
  assert.ok(fs.existsSync(path.join(destination,'INCOMPLETE.txt')));
  assert.equal(fs.existsSync(path.join(destination,'manifest.json')),false);
  assert.deepEqual(fs.readFileSync(p.databasePath),current);
  assert.equal(fs.existsSync(external),false);
  const ok=await p.exportTo(path.join(out.directory,'recovered'));
  const manifest=json(path.join(ok.directory,'manifest.json'));
  assert.equal(manifest.legacy.configuration.external,external);
  assert.equal(manifest.current.configuration.external,external);
  assert.equal(fs.existsSync(path.join(ok.legacyProfile,'mcp.config.json')),false);
  assert.equal(fs.existsSync(path.join(ok.currentProfile,'mcp.config.json')),false);
  const alias=path.join(out.directory,'linked');
  fs.symlinkSync(p.directory,alias,process.platform==='win32'?'junction':'dir');
  try {await assert.rejects(p.exportTo(path.join(alias,'export')));} finally {fs.unlinkSync(alias);}
  assert.equal(fs.existsSync(path.join(p.directory,'export')),false);
});

test('a manifest publication failure leaves the incomplete marker throughout the final rename',async t=>{
  const p=await active(t),out=profile(t),destination=path.join(out.directory,'publication');
  const pending=path.join(destination,'manifest.pending.json'),complete=path.join(destination,'manifest.json');
  const marker=path.join(destination,'INCOMPLETE.txt'),rename=fs.renameSync;
  let markerAtPublication;
  const fault=t.mock.method(fs,'renameSync',(from,to)=>{
    if(from===pending && to===complete){
      markerAtPublication=fs.existsSync(marker);
      throw Error('Injected manifest publication failure');
    }
    return rename(from,to);
  });
  try {await assert.rejects(p.exportTo(destination),/Injected manifest publication failure/);}
  finally {fault.mock.restore();}
  assert.equal(markerAtPublication,true);
  assert.ok(fs.existsSync(marker));
  assert.ok(fs.existsSync(pending));
  assert.equal(fs.existsSync(complete),false);
});

test('a pre-binding v2 requires the unchanged staged bytes and companion hashes; new profiles report no snapshot',async t=>{
  const p=await active(t), dest=profile(t), snap=snapshot(p);
  await p.db.close();
  const SQL=await initSqlJs({locateFile:()=>require.resolve('sql.js/dist/sql-wasm.wasm')});
  const v2=new SQL.Database(fs.readFileSync(path.join(snap.backup,'browser-chat.sqlite')));
  try {
    v2.run('BEGIN IMMEDIATE');
    initializeBranches(v2);
    v2.run("UPDATE meta SET value='2' WHERE key='schema_version'");
    v2.run('COMMIT');
    const bytes=v2.export();
    fs.writeFileSync(p.databasePath,bytes);
    fs.writeFileSync(snap.marker,JSON.stringify({...snap.info,stagedHash:digest(bytes)}));
  }finally{v2.close();}
  await p.db.open();
  assert.deepEqual(await p.status(),{available:true});
  await p.exportTo(path.join(dest.directory,'unbound-match'));
  new ConversationStore(p.db).create('conn','new-model');await p.db.flush();
  assert.match((await p.status()).reason,/verify the original v1 backup manually/);
  await assert.rejects(p.exportTo(path.join(dest.directory,'unbound-edited')));
  const freshPath=path.join(dest.directory,'fresh.sqlite'),fresh=await new AppDb(freshPath).open();
  try {
    const status=await rollbackAvailability(fresh,freshPath,path.join(dest.directory,'mcp.config.json'));
    assert.equal(status.available,false);
    assert.match(status.reason,/snapshot is unavailable/);
  } finally {await fresh.close();}
});
