'use strict';

// P0.3 focused edge cases complement the independent migration/recovery acceptance suite.
const assert = require('node:assert/strict');
const test = require('node:test');
const initSqlJs = require('sql.js');
const { initializeBranches, validateBranches, recoverBranchRuns } = require('../dist/store/branchSchema');
const { ConversationStore } = require('../dist/store/conversations');
const { AppDb } = require('../dist/store/db');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

test('sparse v1 positions and unknown JSON bytes preserve order and stable identity', async () => {
  const SQL = await initSqlJs({locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm')});
  const db = new SQL.Database();
  try {
    db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE messages(conversation_id TEXT, position INTEGER, role TEXT, json TEXT, PRIMARY KEY(conversation_id,position));
      INSERT INTO conversations VALUES ('session:α','2020-01-01'),('empty','2020-01-02');`);
    const first = '{ "role":"user", "content":"seed", "future-field":{"x":0}, "escaped":"\\u0041" }';
    const last = '{ "role":"assistant", "content":"answer" }';
    db.run("INSERT INTO messages VALUES ('session:α',12,'assistant',?),('session:α',4,'user',?)", [last, first]);
    const transcript = () => db.exec("SELECT position,message_id,json FROM branch_transcript ORDER BY position")[0].values;
    initializeBranches(db);
    validateBranches(db);
    const original = transcript();
    assert.deepEqual(original.map(row => [row[0],row[2]]), [[0,first],[1,last]]);
    assert.equal(new Set(original.map(row => row[1])).size, 2);
    assert.deepEqual(db.exec('SELECT revision FROM branch_heads ORDER BY revision')[0].values, [[0],[2]]);
    initializeBranches(db);
    validateBranches(db);
    assert.deepEqual(transcript(), original);
    assert.throws(() => db.run("UPDATE session_messages SET json='{}'"));
    assert.throws(() => db.run("UPDATE branch_messages SET position=99 WHERE position=0"));
    assert.throws(() => db.run("UPDATE branch_heads SET revision=0 WHERE revision>0"));
    assert.equal(recoverBranchRuns(db), 0);
    db.run("UPDATE messages SET json='corrupt' WHERE position=4");
    assert.throws(() => validateBranches(db), /legacy message/);
  } finally { db.close(); }
});

test('untrusted user input has no write path to assistant/tool messages or host metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browserchat-branch-store-'));
  const db = await new AppDb(join(dir, 'profile.sqlite')).open();
  try {
    const store = new ConversationStore(db);
    const session = store.create('mock', 'mock').id;
    const s = store.snapshot(session);
    const intent = {branchId: s.branchId, expectedRevision: s.revision, clientSendId:'fixture'};
    const user = {role:'user',content:'Question'};
    for (const invalid of [{...intent, owner:'another'}, {...intent, expectedRevision:-1}, {...intent, forkAt:'absent'}])
      assert.throws(() => store.acceptTurn(session, invalid, user));
    for (const invalid of [{...user, toolCalls:[]}, {...user, role:'assistant'}, {...user, images:[{type:'image',data:'a',mimeType:'image/png',path:'file'}]}])
      assert.throws(() => store.acceptTurn(session, intent, invalid));
    assert.deepEqual(store.snapshot(session), s);
    const run = store.acceptTurn(session, intent, user);
    assert.throws(() => store.appendForRun(session, run.branchId, run.runId, user));
    assert.throws(() => store.append(session, {role:'assistant',content:'out of band'}));
    store.finishRun(session, run.branchId, run.runId, 'cancelled');
    store.replaceMessages(session, [user, {role:'assistant',content:'trusted fixture'}]);
    assert.throws(() => store.replaceMessages(session, [{role:'user',content:'overwrite'}]));
    const next = store.snapshot(session);
    const sibling = store.acceptTurn(session, {branchId:next.branchId,expectedRevision:next.revision,clientSendId:'fork',forkAt:next.messages[0].id},
      {role:'user',content:'Edited'});
    store.appendForRun(session, sibling.branchId, sibling.runId, {role:'assistant',content:'edited response'});
    const other = store.create('other', 'model').id;
    assert.deepEqual(store.findSubmission(session, 'fixture'), {branchId:run.branchId, runId:run.runId});
    assert.equal(store.findSubmission(other, 'fixture'), undefined);
    assert.equal(store.findSubmission(session, 'missing'), undefined);
    store.append(other, {role:'user',content:'Unrelated chat'});
    store.delete(session);
    for (const table of ['branch_runs','branch_tasks','branch_heads','branch_messages','session_messages'])
      assert.equal(db.get('SELECT COUNT(*) AS n FROM '+table+' WHERE session_id=?',[session]).n, 0);
    assert.deepEqual(store.load(other), [{role:'user',content:'Unrelated chat'}]);
  } finally { await db.close(); rmSync(dir, {recursive:true,force:true}); }
});
