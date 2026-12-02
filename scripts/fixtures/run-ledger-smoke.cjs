'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { AppDb } = require('../../dist/store/db');
const { ConversationStore } = require('../../dist/store/conversations');
const { RunLedger } = require('../../dist/store/runLedger');
const { EffectCompletedError, EffectNotStarted } = require('../../dist/agent/runControl');

async function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent,'browser-chat-ledger-unit-'));
  const filename = path.join(root,'fixture.sqlite');
  const db = await new AppDb(filename).open();
  t.after(async () => {
    await db.close();
    const actual = fs.realpathSync(root);
    assert.equal(path.dirname(actual),parent);
    assert.ok(path.basename(actual).startsWith('browser-chat-ledger-unit-'));
    fs.rmSync(actual,{recursive:true});
  });
  const history = new ConversationStore(db);
  const ledger = new RunLedger(db);
  const session = history.create('fixture','model').id;
  const branch = history.snapshot(session).branchId;
  function start(id,options = {}) {
    const snapshot = history.snapshot(session,branch);
    const turn = history.acceptTurn(session,{branchId:branch,expectedRevision:snapshot.revision,clientSendId:id},{role:'user',content:'Fixture turn'});
    return ledger.start(session,branch,turn.runId,{signal:new AbortController().signal,...options});
  }
  function physical() {
    const copy = new DatabaseSync(filename,{readOnly:true});
    try { return copy.prepare("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'").all().map(row=>JSON.parse(row.value)); }
    finally {copy.close();}
  }
  return {db,filename,ledger,history,session,branch,start,physical};
}
const action = {kind:'connector',operation:'echo',destination:'https://connector.example.invalid/path?secret=hidden',external:true};

test('a queued cancel is durable, duplicate terminal finish is harmless, and deleted sessions lose their receipts',async t=>{
  const f=await fixture(t);
  const lease=await f.start('queued');
  assert.equal(f.physical()[0].state,'queued');
  await f.ledger.cancel(f.session,f.branch,lease.runId);
  assert.equal(f.physical()[0].state,'cancelled');
  await assert.rejects(lease.claim());
  await lease.finish('completed');
  assert.equal(f.ledger.receipts(f.session)[0].state,'cancelled');
  assert.throws(()=>f.history.appendForRun(f.session,f.branch,lease.runId,{role:'assistant',content:'late'}));
  f.db.transaction(()=>{f.ledger.dropSession(f.session);f.history.delete(f.session);});
  await f.db.flush();
  assert.deepEqual(f.physical(),[]);
});

test('Stop keeps its reason if it wins after the wall-clock deadline',async t=>{
  const f=await fixture(t),parent=new AbortController(),deadlineMs=Date.now()+60000;
  const lease=await f.start('stop-wins',{signal:parent.signal,deadlineMs});
  const clock=t.mock.method(Date,'now',()=>deadlineMs+1);
  try{
    parent.abort(Error('Run stopped.'));
    await f.ledger.cancel(f.session,f.branch,lease.runId);
    const row=f.physical()[0];
    assert.equal(row.state,'cancelled');
    assert.equal(row.reason,'Run stopped.');
  }finally{clock.mock.restore();}
});

test('concurrent reservations share one budget; duplicate keys and unacknowledged effects cannot repeat',async t=>{
  const f=await fixture(t);
  const lease=await f.start('parallel',{maxEffects:2,maxConcurrent:1});
  await lease.claim();
  const signal=Promise.withResolvers(), pending=Promise.withResolvers();
  let starts=0;
  const first=lease.effect({...action,key:'first'},async()=>{
    starts++;
    assert.equal(f.physical()[0].effects[0].state,'submitted');
    signal.resolve();
    return pending.promise;
  });
  await signal.promise;
  await assert.rejects(lease.effect({...action,key:'second'},async()=>starts++));
  await assert.rejects(lease.effect({...action,key:'first'},async()=>starts++));
  pending.resolve('ok');
  assert.equal(await first,'ok');
  await assert.rejects(lease.effect({...action,key:'second'},async()=>{starts++;throw Error('socket closed');}));
  await assert.rejects(lease.effect({...action,key:'third'},async()=>starts++));
  await assert.rejects(lease.finish('completed'));
  await lease.finish('failed');
  const row=f.ledger.receipts(f.session)[0];
  assert.equal(starts,2);
  assert.deepEqual(row.effects.map(x=>x.state),['confirmed','unknown']);
  assert.equal(row.effects[0].destination,'https://connector.example.invalid');
  assert.equal(JSON.stringify(row).includes('hidden'),false);
  assert.equal(row.cost,'unknown');
});

test('revocation between persisted submission and start prevents the call; startup reconciles prepared work',async t=>{
  const f=await fixture(t);
  const lease=await f.start('revocation');
  await lease.claim();
  let authorized=true,started=false;
  const flush=f.db.flush.bind(f.db);
  const gate=t.mock.method(f.db,'flush',async()=>{
    await flush();
    if(f.physical()[0].effects.at(-1)?.state==='submitted') authorized=false;
  });
  await assert.rejects(lease.effect({...action,authorize:()=>authorized},async()=>{started=true;}));
  gate.mock.restore();
  assert.equal(started,false);
  assert.equal(f.physical()[0].effects[0].state,'failed');

  // The copied DB represents a crash at the first on-disk effect boundary.
  const copy=path.join(path.dirname(f.filename),'prepared.sqlite');
  let captured=false;
  const checkpoint=t.mock.method(f.db,'flush',async()=>{
    await flush();
    if(!captured && f.physical()[0].effects.at(-1)?.state==='prepared'){
      captured=true;
      fs.copyFileSync(f.filename,copy,fs.constants.COPYFILE_EXCL);
    }
  });
  await lease.effect({...action,key:'prepared-copy'},async()=>'complete on original');
  checkpoint.mock.restore();
  assert.equal(captured,true);
  const reopened=await new AppDb(copy).open();
  try{
    const recovered=new RunLedger(reopened);
    await recovered.recover();
    const record=recovered.receipts(f.session)[0];
    assert.equal(record.state,'interrupted');
    assert.equal(record.effects.at(-1).state,'failed');
    assert.equal(record.effects.at(-1).submittedAt,undefined);
  }finally{await reopened.close();}
  await lease.finish('completed');
});

test('an ignored cancellation returns promptly and keeps a later remote acknowledgement from replacing unknown',async t=>{
  const f=await fixture(t),parent=new AbortController();
  const lease=await f.start('late',{signal:parent.signal});
  await lease.claim();
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const wait=lease.effect(action,async()=>{entered.resolve();return pending.promise;});
  await entered.promise;
  parent.abort(Error('Fixture cancel'));
  await assert.rejects(wait);
  await lease.finish('completed');
  pending.resolve('late provider success');
  await new Promise(resolve=>setImmediate(resolve));
  const row=f.physical()[0];
  assert.equal(row.state,'cancelled');
  assert.equal(row.effects[0].state,'unknown');
});

test('compaction owns its original branch revision and classified acknowledgements retain actual usage',async t=>{
  const f=await fixture(t);
  const lease=await f.ledger.start(f.session,f.branch,'recap-fixture',{kind:'compaction',signal:new AbortController().signal});
  await lease.claim();
  await assert.rejects(lease.effect(action,async()=>{throw new EffectNotStarted('Rejected');}));
  await assert.rejects(lease.effect({...action,usage:()=>({inputTokens:10,outputTokens:1,outputBytes:0})},async()=>{
    throw new EffectCompletedError('No answer');
  }));
  const entries=f.ledger.receipts(f.session)[0].effects;
  assert.deepEqual(entries.map(item=>item.state),['failed','confirmed']);
  assert.equal(entries[1].inputTokens,10);
  assert.equal(entries[1].outputBytes,0);
  f.history.append(f.session,{role:'user',content:'Changed source'});
  assert.throws(()=>lease.assertLive());
  await assert.rejects(lease.finish('completed'));
  await lease.finish('failed');
  assert.equal(f.db.all('SELECT id FROM branch_runs').length,0);
});

test('an acknowledgement after grant revocation is recorded while its result is withheld',async t=>{
  const f=await fixture(t),lease=await f.start('post-call-revoke');
  await lease.claim();
  const entered=Promise.withResolvers(),transport=Promise.withResolvers();
  let approved=true;
  const result=lease.effect({...action,authorize:()=>approved},async()=>{entered.resolve();return transport.promise;});
  await entered.promise;
  approved=false;
  transport.resolve('completed remotely');
  await assert.rejects(result,/Authorization changed/);
  assert.equal(f.physical()[0].effects[0].state,'confirmed');
  await lease.finish('failed');
});

test('a failed intent flush fences subsequent starts, including a different logical key',async t=>{
  const f=await fixture(t),lease=await f.start('disk-full');
  await lease.claim();
  let calls=0;
  const flush=t.mock.method(f.db,'flush',async()=>{throw Error('Injected ENOSPC');});
  await assert.rejects(lease.effect(action,async()=>calls++),/persist/);
  flush.mock.restore();
  await assert.rejects(lease.effect({...action,key:'different'},async()=>calls++),/persist/);
  await lease.finish('failed');
  assert.equal(calls,0);
  assert.equal(f.physical()[0].effects[0].state,'failed');
});

test('user verification of an unknown effect is scoped, immutable, idempotent and never resubmits',async t=>{
  for(const outcome of ['confirmed','no-effect']){
    const f=await fixture(t), lease=await f.start('user-verification');
    await lease.claim();
    let starts=0;
    await assert.rejects(lease.effect(action,async()=>{starts++;throw Error('Lost acknowledgement');}));
    const before=f.physical()[0].effects[0];
    await assert.rejects(f.ledger.reconcile(f.session,f.branch,lease.runId,before.key,outcome));
    await lease.finish('failed');
    await assert.rejects(f.ledger.reconcile('other',f.branch,lease.runId,before.key,outcome));
    await assert.rejects(f.ledger.reconcile(f.session,'other',lease.runId,before.key,outcome));
    await f.ledger.reconcile(f.session,f.branch,lease.runId,before.key,outcome);
    const first=f.physical()[0].effects[0];
    const {reconciliation,...original}=first;
    assert.deepEqual(original,before);
    assert.equal(reconciliation.verifiedBy,'user');
    assert.equal(reconciliation.outcome,outcome);
    assert.ok(Number.isFinite(Date.parse(reconciliation.verifiedAt)));
    await f.ledger.reconcile(f.session,f.branch,lease.runId,before.key,outcome);
    await assert.rejects(f.ledger.reconcile(f.session,f.branch,lease.runId,before.key,outcome==='confirmed'?'no-effect':'confirmed'));
    assert.deepEqual(f.physical()[0].effects[0],first);
    assert.equal(starts,1);
  }
});
