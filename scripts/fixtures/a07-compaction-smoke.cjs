'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { AppDb } = require('../../dist/store/db');
const { ConversationStore } = require('../../dist/store/conversations');
const { ChatAccessStore } = require('../../dist/store/chatAccess');
const { ConnectionManager } = require('../../dist/store/connection');
const { ContextStore } = require('../../dist/store/context');
const { prepareContext } = require('../../dist/agent/skills');
const { RunScheduler } = require('../../dist/agent/runControl');
const { DEFAULT_SETTINGS, SettingsStore } = require('../../dist/store/settings');

const decision = 'Decision D-014: REJECT remote disclosure of Acorn, even on retry.';
const reversal = 'Decision D-014: APPROVE remote disclosure of Acorn, including retries.';
const source = 'Source SRC-44 revision 2 (Acorn.md) remains required.';
const pending = 'Pending OP-51: await local owner review.';
const failedRead = 'Read failed: Acorn.md remained inaccessible.';
const user = content => ({role:'user', content});
const assistant = content => ({role:'assistant', content});
const keep = (...ids) => JSON.stringify({keep:ids});
const has = (messages, text) => JSON.stringify(messages).includes(text);

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'browser-chat-a07-'));
  const filename = join(dir, 'test.sqlite');
  const f = {sources:new Map()};
  f.reopen = async () => {
    await f.db?.close();
    f.db = await new AppDb(filename).open();
    f.history = new ConversationStore(f.db);
    f.access = new ChatAccessStore(f.db);
    f.context = new ContextStore(f.db, (id, branch) => ({
      messages: f.changedPrefix === branch
        ? [user('Changed prefix.'), ...f.history.load(id, branch).slice(1)]
        : f.history.load(id, branch),
      scope: JSON.stringify(f.access.getDestinations(id, branch)),
      sources: f.sources.get(branch),
    }));
  };
  await f.reopen();
  t.after(async () => {
    await f.db.close();
    rmSync(dir, {recursive:true, force:true});
  });
  return f;
}

test('failed recap publication restores the prior value and permits a durable retry', async t => {
  const f = await fixture(t);
  const id = f.history.create('fixture', 'recap-fixture').id;
  const branchId = f.history.snapshot(id).branchId;
  const recapKey = 'branch-recap:' + JSON.stringify(id) + ':' + branchId;
  const stored = () => f.db.get('SELECT value FROM meta WHERE key=?', [recapKey])?.value;
  const req = () => ({conversationId:id, branchId, connectionId:'fixture', modelId:'recap-fixture', messages:f.history.load(id)});
  for (const item of [user(decision), assistant('An optional note.'), user('Continue.')]) f.history.append(id,item);
  await f.context.compact(req());
  const original = stored();
  for (const item of [assistant('Another optional note.'), user('Continue again.')]) f.history.append(id,item);
  const flush = t.mock.method(f.db,'flush',async()=>{throw Error('Injected recap flush failure');});
  try {
    await assert.rejects(f.context.compact(req()), /Injected recap flush failure/);
    assert.equal(stored(),original);
  } finally { flush.mock.restore(); }
  await f.context.compact(req());
  const updated = stored();
  assert.ok(JSON.parse(updated).cutoff > JSON.parse(original).cutoff);
  await f.reopen();
  assert.equal(stored(),updated);
});

test('failed recap publication leaves a newer replacement untouched', async t => {
  const f = await fixture(t);
  const id = f.history.create('fixture', 'recap-fixture').id;
  const branchId = f.history.snapshot(id).branchId;
  for (const item of [user(decision), assistant('An optional note.'), user('Continue.')]) f.history.append(id,item);
  const flush = t.mock.method(f.db,'flush',async()=>{
    f.context.clearBranch(id,branchId);
    throw Error('Injected recap flush failure');
  });
  try {
    await assert.rejects(f.context.compact({conversationId:id, branchId, connectionId:'fixture', modelId:'recap-fixture',
      messages:f.history.load(id)}), /Injected recap flush failure/);
    assert.equal(f.db.get('SELECT value FROM meta WHERE key=?',
      ['branch-recap:' + JSON.stringify(id) + ':' + branchId]).value,'null');
  } finally { flush.mock.restore(); }
});

test('A07 retains original decisions and exact tool exchanges through three cycles and restart', async t => {
  const f = await fixture(t);
  const requests = [];
  const replies = [
    keep(1),
    JSON.stringify({keep:[1], decision:reversal}),
    null,
  ];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({data:[{id:'recap-fixture'}]}));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const content = replies.shift();
    if (content === null) return res.destroy();
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: ' + JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]}) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  let manager = new ConnectionManager({db:f.db});
  const connection = await manager.connect({id:'fixture', name:'fixture', url});
  assert.equal(connection.status, 'connected');
  const id = f.history.create('fixture', 'recap-fixture').id;
  const branchId = f.history.snapshot(id).branchId;
  const req = () => ({conversationId:id, branchId, connectionId:'fixture', modelId:'recap-fixture', messages:f.history.load(id)});
  const append = (...messages) => messages.forEach(message => f.history.append(id, message));
  const selectedNote = assistant('An optional note on the previous review.');
  const storedRecap = () => f.db.get('SELECT value FROM meta WHERE key=?',
    ['branch-recap:' + JSON.stringify(id) + ':' + branchId]).value;
  let accepted;
  append(user([decision,source,pending].join('\n')), selectedNote);
  for (let cycle=1; cycle<=3; cycle++) {
    const toolId = 'local-read-' + cycle;
    const call = {role:'assistant', toolCalls:[{id:toolId,name:'fixture_read',arguments:'{}'}]};
    const result = {role:'tool', toolCallId:toolId, toolResult:failedRead};
    append(user('Check local source in cycle ' + cycle), call, result, assistant('Optional follow-up ' + cycle),
      user('Continue from recorded state in cycle ' + cycle));
    const before = req();
    await f.context.compact(before, (messages, allows) => manager.summarize({...before, messages}, allows));
    const after = f.context.apply(req());
    assert.equal(after.contextCompacted, true);
    for (const item of [decision,source,pending,failedRead]) assert.ok(has(after.messages,item), item);
    assert.equal(has(after.messages,reversal), false);
    assert.deepEqual(after.messages.find(m=>m.toolCalls?.[0].id===toolId), call);
    assert.deepEqual(after.messages.find(m=>m.toolCallId===toolId), result);
    assert.deepEqual(after.messages.at(-1), before.messages.at(-1));
    assert.deepEqual(req().messages, before.messages);
    assert.equal(requests.length, cycle);
    assert.ok(!requests.at(-1).tools?.length);
    assert.deepEqual(after.messages.find(message=>message.content===selectedNote.content), selectedNote);
    if (cycle===1) {
      assert.equal(has(after.messages, 'Optional follow-up 1'), false);
      accepted = storedRecap();
      assert.equal(JSON.parse(accepted).mode, 'model');
    } else assert.equal(storedRecap(), accepted);
    if (cycle===2) {
      await f.reopen();
      manager = new ConnectionManager({db:f.db});
      assert.equal(storedRecap(), accepted);
      assert.deepEqual(f.context.apply(req()).messages, after.messages);
    }
  }
  assert.equal(replies.length, 0);
  await assert.rejects(manager.summarize({...req(), messages:[user('Not authorized.')]}, () => false), /before compaction was sent/);
  assert.equal(requests.length, 3);
});

test('A07 sends exact assistant-only decisions through three compactions, reopen and endpoint failure', async t => {
  const f = await fixture(t);
  const originals = [
    assistant('**Decision D-018 — Rejected:** Do not send the Acorn file off-device.'),
    assistant('We decided to keep the TypeScript engine as the fallback.'),
    assistant('The export was not approved. Keep the revision local.'),
    assistant('Supporting analysis. '.repeat(80) + '\n### Decision\nKeep revision 2 for local review.'),
    assistant('I reject the export to Dropbox. Keep revision 3 local.'),
  ];
  const optional = assistant('An optional note about presentation.');
  const recapRequests = [];
  const foregroundRequests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({data:[{id:'recap-fixture'}]}));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    let content = 'Review continued.';
    if (body.messages.some(m => m.role === 'system' && m.content?.startsWith('Choose up to eight'))) {
      recapRequests.push(body);
      if (recapRequests.length === 3) return res.destroy();
      content = keep();
    } else {
      foregroundRequests.push(body);
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: ' + JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]}) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const createManager = () => new ConnectionManager({db:f.db, context:f.context, settings:new SettingsStore(f.db)});
  let manager = createManager();
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  assert.equal((await manager.connect({id:'fixture', name:'fixture', url})).status, 'connected');
  const id = f.history.create('fixture', 'recap-fixture').id;
  const branchId = f.history.snapshot(id).branchId;
  const req = () => ({conversationId:id, branchId, connectionId:'fixture', modelId:'recap-fixture', messages:f.history.load(id)});
  const prefix = [user('Record the current disposition.'), ...originals, optional];
  [...prefix, user('Continue from the saved recap.')].forEach(message => f.history.append(id, message));
  // The previous build persisted a format-2 selection with no assistant replies.
  const prefixHash = createHash('sha256').update(JSON.stringify(prefix.map(m =>
    [m.role,m.content,null,null,null,null,null]))).digest('hex');
  f.db.run('INSERT INTO meta(key,value) VALUES(?,?)', ['branch-recap:' + JSON.stringify(id) + ':' + branchId,
    JSON.stringify({format:2,cutoff:prefix.length,prefixHash,scope:'[]',keep:[],mode:'model'})]);
  await f.reopen();
  manager = createManager();
  await manager.streamChat(req(), () => {});
  assert.equal(foregroundRequests.length, 1);
  assert.deepEqual(foregroundRequests[0].messages.filter(m => m.role === 'assistant'), originals);
  assert.equal(recapRequests.length, 0);
  for (let cycle=1; cycle<=3; cycle++) {
    f.history.append(id, user('Continue the review, step ' + cycle));
    const before = req();
    const result = await f.context.compact(before, (messages, allows) => manager.summarize({...before, messages}, allows));
    assert.equal(result.removedMessages, 1);
    assert.equal(result.mode, 'model');
    assert.equal(recapRequests.length, cycle);
    if (cycle === 2) {
      await f.reopen();
      manager = createManager();
    }
    const applied = f.context.apply(req());
    assert.deepEqual(applied.messages.filter(m => m.role === 'assistant'), originals);
    assert.deepEqual(req().messages, before.messages);
    await manager.streamChat(req(), () => {});
    assert.equal(foregroundRequests.length, cycle+1);
    const sent = foregroundRequests.at(-1).messages;
    assert.deepEqual(sent.filter(m => m.role === 'assistant'), originals);
    assert.equal(sent.at(-1).content, req().messages.at(-1).content);
    t.diagnostic(`Cycle ${cycle}: all ${originals.length} original assistant decisions reached the provider unchanged`);
  }
});

test('A07 accepts an exact append-only tail and fences edits, revocation and competing recaps', async t => {
  const f = await fixture(t);
  for (const scenario of ['tail', 'add-source', 'edit', 'revoke', 'replace-source', 'compete']) {
    const id = f.history.create('fixture', 'model').id;
    const branchId = f.history.snapshot(id).branchId;
    const req = () => ({conversationId:id, branchId, messages:f.history.load(id)});
    const append = message => f.history.append(id, message);
    const endpoint = 'http://127.0.0.1:19999/';
    f.access.setDestinations(id, [endpoint], branchId);
    f.sources.set(branchId, [['original.md', 'r1']]);
    [user(decision), assistant('An optional note.'), user('Continue.')].forEach(append);
    let finish;
    let started;
    const waiting = new Promise(resolve => { started = resolve; });
    const adoption = f.context.compact(req(), (_messages, allows) => new Promise(resolve => {
      finish = () => {
        assert.equal(allows(), ['tail','add-source'].includes(scenario));
        resolve(keep(1));
      };
      started();
    }));
    await waiting;
    if (scenario === 'tail') append(assistant('Exact later answer.'));
    if (scenario === 'add-source') f.sources.set(branchId, [['original.md','r1'],['new.md','r1']]);
    if (scenario === 'edit') f.changedPrefix = branchId;
    if (scenario === 'revoke') f.access.setDestinations(id, [], branchId);
    if (scenario === 'replace-source') f.sources.set(branchId, [['original.md','r2']]);
    if (scenario === 'compete') f.context.clearBranch(id, branchId);
    finish();
    if (scenario === 'tail') {
      await adoption;
      assert.deepEqual(f.context.apply(req()).messages.at(-1), assistant('Exact later answer.'));
    } else if (scenario === 'add-source') {
      await adoption;
      assert.equal(f.context.apply(req()).contextCompacted, true);
      f.sources.set(branchId, [['new.md','r1']]);
      assert.equal(f.context.apply(req()).contextCompacted, undefined);
    } else {
      await assert.rejects(adoption, /changed during compaction/);
      assert.equal(f.context.apply(req()).contextCompacted, undefined);
    }
  }
});

test('A07 reports bounded capacity when protected context will not fit', async t => {
  const f = await fixture(t);
  const id = f.history.create('fixture', 'model').id;
  [user(decision + ' material'.repeat(2000)), assistant('Optional draft.'), user('Continue.')].forEach(message=>f.history.append(id,message));
  const req = {conversationId:id, messages:f.history.load(id)};
  await f.context.compact(req);
  const preserved = f.context.apply(req);
  assert.ok(has(preserved.messages, decision));
  const settings = {...DEFAULT_SETTINGS, automatic:false, memoryRecall:false, contextTokens:2048, maxOutputTokens:512};
  assert.throws(() => prepareContext(preserved, settings, {}), /protected context/i);
  f.access.setDestinations(id, ['http://127.0.0.1:19999/']);
  const invalidated = f.context.apply(req);
  assert.equal(invalidated.contextCompacted, undefined);
  assert.equal(invalidated.preserveHistory, true);
  assert.deepEqual(invalidated.messages, req.messages);
  assert.throws(() => prepareContext(invalidated, settings, {}), /protected context/i);
});

test('a manual recap cannot use a grant that changed while waiting for capacity', async t => {
  const f = await fixture(t);
  const id = f.history.create('fixture', 'model').id;
  const branch = f.history.snapshot(id).branchId;
  const endpoint = 'http://127.0.0.1:19999/';
  f.access.setDestinations(id, [endpoint], branch);
  const admitted = f.context.captureScope(id, branch);
  const scheduler = new RunScheduler();
  const signal = new AbortController().signal;
  let finish;
  const hold = new Promise(resolve => { finish = resolve; });
  const blocker = scheduler.schedule(endpoint, 'foreground', signal, () => hold);
  let submitted = 0;
  const queued = scheduler.schedule(endpoint, 'foreground', signal, async () => {
    if (!admitted()) throw Error('Compaction permissions changed while queued.');
    submitted++;
  });
  f.access.setDestinations(id, [], branch);
  finish();
  await blocker;
  await assert.rejects(queued, /changed while queued/);
  assert.equal(submitted, 0);
});
