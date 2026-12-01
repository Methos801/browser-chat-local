'use strict';

// P0.4 · G5 · A05/A06. Only synthetic model replies, local marker tools, and private temporary profiles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { RunScheduler } = require('../dist/agent/runControl');
const { documentJob } = require('../dist/agent/documentWorker');
const { ToolsRegistry } = require('../dist/agent/registry');
const { skillTools } = require('../dist/agent/skills');
const { ScratchPad } = require('../dist/services/scratchPad');
const { AppDb } = require('../dist/store/db');
const { ConversationStore } = require('../dist/store/conversations');
const { RunLedger } = require('../dist/store/runLedger');
const { ConnectionManager } = require('../dist/store/connection');

const localA = 'http://localhost:41001/v1';
const localB = 'http://127.0.0.1:41002/v1';
const independent = 'https://remote.example.invalid/v1';

function latch() {
  return Promise.withResolvers();
}

function modelWire(t, chat) {
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://remote.example.invalid');
    if (url.pathname === '/api/tags') return Response.json({}, { status: 404 });
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'model' }] });
    assert.equal(url.pathname, '/v1/chat/completions');
    assert.equal(init.method, 'POST');
    return chat(JSON.parse(init.body));
  });
}

async function temporaryProfile(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'browser-chat-ledger-'));
  const filename = path.join(dir, 'profile.sqlite');
  const fixture = { dir, filename, db: await new AppDb(filename).open() };
  t.after(async () => {
    if (fixture.db?.isOpen) await fixture.db.close();
    const verified = fs.realpathSync(dir);
    assert.equal(path.dirname(verified), parent);
    assert.ok(path.basename(verified).startsWith('browser-chat-ledger-'));
    fs.rmSync(verified, { recursive: true });
  });
  return fixture;
}

function accept(history, sessionId, clientSendId) {
  const head = history.snapshot(sessionId);
  const intent = { branchId: head.branchId, expectedRevision: head.revision, clientSendId };
  const message = { role: 'user', content: 'Verify the fixture.' };
  return { intent, message, accepted: history.acceptTurn(sessionId, intent, message) };
}

function diskReceipt(filename, runId) {
  const sql = new DatabaseSync(filename, { readOnly: true });
  try {
    const rows = sql.prepare("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'").all();
    return rows.map(row => JSON.parse(row.value)).find(row => row.runId === runId);
  } finally { sql.close(); }
}

const externalMarker = {
  kind: 'connector', operation: 'echo', destination: 'https://connector.example.invalid/mock?token=private-fixture',
  external: true, key: 'marker-one',
};

// This branch runs in a separate Node process and exits from inside an in-flight synthetic operation.
// The parent reopens this physical database without giving the child a cleanup or completion callback.
async function leaveSubmitted(dir, sessionId) {
  const filename = path.join(dir, 'profile.sqlite');
  const db = await new AppDb(filename).open();
  const history = new ConversationStore(db);
  const { accepted, intent, message } = accept(history, sessionId, 'interrupted-fixture');
  fs.writeFileSync(path.join(dir, 'accepted.json'), JSON.stringify({ accepted, intent, message }));
  const ledger = new RunLedger(db);
  const control = await ledger.start(sessionId, accepted.branchId, accepted.runId, { signal: new AbortController().signal });
  await control.claim();
  await control.effect(externalMarker, async () => {
    assert.equal(diskReceipt(filename, accepted.runId).effects[0].state, 'submitted');
    fs.appendFileSync(path.join(dir, 'effects.txt'), 'one marker\n');
    process.exit(0);
  });
  throw Error('The intentional process exit was not reached');
}

if (process.argv[2] === '--leave-submitted') {
  leaveSubmitted(process.argv[3], process.argv[4]).catch(error => { console.error(error); process.exitCode = 1; });
  return;
}

test('shared hardware serializes model names and ports while an independent host continues after selected Stop', { timeout: 5000 }, async () => {
  const scheduler = new RunScheduler();
  const first = new AbortController();
  const waiting = new AbortController();
  const other = new AbortController();
  const starts = [];
  const localStarted = latch();
  const remoteStarted = latch();
  const releaseRemote = latch();
  const active = scheduler.schedule(localA, 'foreground', first.signal, async () => {
    starts.push('local first');
    localStarted.resolve();
    await new Promise((resolve, reject) => first.signal.addEventListener('abort', () => reject(first.signal.reason), { once: true }));
  });
  const stopped = assert.rejects(active);
  await localStarted.promise;
  const next = scheduler.schedule(localB, 'foreground', waiting.signal, async () => { starts.push('local second'); return 'next'; });
  const separate = scheduler.schedule(independent, 'foreground', other.signal, async () => {
    starts.push('independent');
    remoteStarted.resolve();
    await releaseRemote.promise;
    return 'independent finished';
  });
  await remoteStarted.promise;
  assert.deepEqual(starts, ['local first', 'independent']);
  first.abort(Error('Stop selected fixture run'));
  await stopped;
  assert.equal(await next, 'next');
  assert.equal(other.signal.aborted, false);
  releaseRemote.resolve();
  assert.equal(await separate, 'independent finished');
  assert.deepEqual(starts, ['local first', 'independent', 'local second']);
});

test('a queued Stop starts no handler and foreground precedes queued maintenance', { timeout: 5000 }, async () => {
  const scheduler = new RunScheduler();
  const current = new AbortController();
  const cancelled = new AbortController();
  const ongoing = latch();
  const activeStarted = latch();
  const order = [];
  const first = scheduler.schedule(localA, 'preparation', current.signal, async () => {
    order.push('active');
    activeStarted.resolve();
    await ongoing.promise;
  });
  await activeStarted.promise;
  const late = scheduler.schedule(localB, 'maintenance', current.signal, async () => { order.push('maintenance'); });
  const queued = scheduler.schedule(localB, 'dependency', cancelled.signal, async () => { order.push('cancelled'); });
  const blocked = assert.rejects(queued);
  const soon = scheduler.schedule(localB, 'foreground', current.signal, async () => { order.push('foreground'); });
  cancelled.abort(Error('Stopped in queue'));
  await blocked;
  assert.deepEqual(order, ['active']);
  ongoing.resolve();
  await Promise.all([first, late, soon]);
  assert.deepEqual(order, ['active', 'foreground', 'maintenance']);
});

test('background work leaves room for a foreground request on an independent capacity group', { timeout: 5000 }, async () => {
  const scheduler = new RunScheduler(2);
  const signal = new AbortController().signal;
  const order = [];
  const busy = latch();
  const entered = latch();
  const current = scheduler.schedule(localA, 'preparation', signal, async () => {
    order.push('preparation'); entered.resolve(); await busy.promise;
  });
  await entered.promise;
  const background = scheduler.schedule(independent, 'maintenance', signal, async () => { order.push('maintenance'); });
  const foreground = scheduler.schedule('https://second-provider.example.invalid/v1', 'foreground', signal, async () => { order.push('foreground'); });
  await foreground;
  assert.deepEqual(order, ['preparation', 'foreground']);
  busy.resolve();
  await Promise.all([current, background]);
  assert.deepEqual(order, ['preparation', 'foreground', 'maintenance']);
});

test('a process exit after submission leaves one unknown outcome across two reopens and duplicate client delivery', async t => {
  const fixture = await temporaryProfile(t);
  const session = new ConversationStore(fixture.db).create('fixture', 'model').id;
  await fixture.db.close();
  await promisify(execFile)(process.execPath, [__filename, '--leave-submitted', fixture.dir, session], { timeout: 20000 });
  const { accepted, intent, message } = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'accepted.json'), 'utf8'));
  assert.equal(diskReceipt(fixture.filename, accepted.runId).effects[0].state, 'submitted');
  for (let restart = 0; restart < 2; restart++) {
    fixture.db = await new AppDb(fixture.filename).open();
    const history = new ConversationStore(fixture.db);
    const ledger = new RunLedger(fixture.db);
    await ledger.recover();
    const rows = ledger.receipts(session, accepted.branchId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].runId, accepted.runId);
    assert.equal(rows[0].effects.length, 1);
    assert.equal(rows[0].effects[0].state, 'unknown');
    assert.ok(rows[0].effects[0].reason, 'Unknown remote work needs a visible reason');
    assert.equal(JSON.stringify(rows).includes('private-fixture'), false, 'Receipts must not leak destination credentials');
    assert.deepEqual(ledger.receipts('different-session'), []);
    const duplicate = history.acceptTurn(session, intent, message);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.runId, accepted.runId);
    assert.throws(() => history.appendForRun(session, accepted.branchId, accepted.runId, { role: 'assistant', content: 'Late answer' }));
    await fixture.db.close();
    assert.equal(diskReceipt(fixture.filename, accepted.runId).effects[0].state, 'unknown');
    assert.equal(fs.readFileSync(path.join(fixture.dir, 'effects.txt'), 'utf8'), 'one marker\n');
  }
  fixture.db = await new AppDb(fixture.filename).open();
  const ledger = new RunLedger(fixture.db);
  const recorded = ledger.receipts(session, accepted.branchId)[0].effects[0];
  await assert.rejects(ledger.reconcile('another-session', accepted.branchId, accepted.runId, recorded.key, 'confirmed'));
  await assert.rejects(ledger.reconcile(session, 'another-branch', accepted.runId, recorded.key, 'confirmed'));
  await ledger.reconcile(session, accepted.branchId, accepted.runId, recorded.key, 'confirmed');
  const verified = diskReceipt(fixture.filename, accepted.runId).effects[0];
  assert.deepEqual({ ...verified, reconciliation: undefined }, { ...recorded, reconciliation: undefined });
  assert.equal(verified.reconciliation.outcome, 'confirmed');
  assert.equal(verified.reconciliation.verifiedBy, 'user');
  assert.ok(Number.isFinite(Date.parse(verified.reconciliation.verifiedAt)));
  await ledger.reconcile(session, accepted.branchId, accepted.runId, recorded.key, 'confirmed');
  await assert.rejects(ledger.reconcile(session, accepted.branchId, accepted.runId, recorded.key, 'no-effect'));
  assert.deepEqual(diskReceipt(fixture.filename, accepted.runId).effects[0], verified);
  assert.equal(fs.readFileSync(path.join(fixture.dir, 'effects.txt'), 'utf8'), 'one marker\n');
});

test('one claimed run persists submission before a handler and enforces duplicate and budget limits', async t => {
  const { db, filename } = await temporaryProfile(t);
  const history = new ConversationStore(db);
  const session = history.create('fixture', 'model').id;
  const { accepted } = accept(history, session, 'budgeted-client');
  const ledger = new RunLedger(db);
  const control = await ledger.start(session, accepted.branchId, accepted.runId, { signal: new AbortController().signal, maxEffects: 1 });
  assert.equal(diskReceipt(filename, accepted.runId).state, 'queued');
  await control.claim();
  let starts = 0;
  const work = async () => {
    starts++;
    assert.equal(diskReceipt(filename, accepted.runId).effects[0].state, 'submitted');
    return 'accepted marker';
  };
  assert.equal(await control.effect(externalMarker, work), 'accepted marker');
  assert.equal(diskReceipt(filename, accepted.runId).effects[0].state, 'confirmed');
  await assert.rejects(async () => control.effect(externalMarker, work));
  await assert.rejects(async () => control.effect({ ...externalMarker, key: 'distinct-over-budget' }, work));
  assert.equal(starts, 1);
  await control.finish('completed');
  assert.equal(diskReceipt(filename, accepted.runId).effects.length, 1);
  assert.equal(ledger.receipts(session)[0].cost, 'unknown');
});

test('Stop selected and Stop all leave durable cancellation receipts without reviving queued work', async t => {
  const { db, filename } = await temporaryProfile(t);
  const history = new ConversationStore(db);
  const ledger = new RunLedger(db);
  async function create(clientSendId) {
    const session = history.create('fixture', 'model').id;
    const { accepted } = accept(history, session, clientSendId);
    const root = new AbortController();
    const control = await ledger.start(session, accepted.branchId, accepted.runId, { signal: root.signal });
    return { session, accepted, control, root };
  }
  // Main aborts each selected root and asks the ledger to cancel that session/branch/run tuple.
  async function stop(row) {
    row.root.abort(Error('Stop marker'));
    await ledger.cancel(row.session, row.accepted.branchId, row.accepted.runId);
  }
  const first = await create('stop_first');
  const second = await create('stop_second');
  const queued = await create('stop_queued');
  await first.control.claim();
  await second.control.claim();
  await stop(first);
  assert.equal(first.control.signal.aborted, true);
  assert.throws(() => first.control.assertLive());
  second.control.assertLive();
  assert.equal(second.control.signal.aborted, false);
  assert.equal(diskReceipt(filename, first.accepted.runId).state, 'cancelled');
  await Promise.all([stop(second), stop(queued)]);
  await assert.rejects(async () => queued.control.claim());
  for (const row of [first, second, queued]) {
    const record = diskReceipt(filename, row.accepted.runId);
    assert.equal(record.state, 'cancelled');
    assert.deepEqual(record.effects, []);
    assert.throws(() => row.control.assertLive());
  }
});

test('a failed provider response after a submission cannot silently trigger an inference retry', async t => {
  const { db, filename } = await temporaryProfile(t);
  let posts = 0;
  let runId;
  modelWire(t, () => {
    posts++;
    assert.equal(diskReceipt(filename, runId).effects.at(-1).state, 'submitted');
    return Response.json({ error: 'Synthetic temporary service failure after submission' }, { status: 503 });
  });
  const manager = new ConnectionManager({ db });
  const connected = await manager.connect({ name: 'Fixture', url: independent });
  assert.equal(connected.status, 'connected', connected.message);
  const history = new ConversationStore(db);
  const session = history.create(connected.connection.id, 'model').id;
  const { accepted, message } = accept(history, session, 'uncertain-inference');
  runId = accepted.runId;
  const control = await new RunLedger(db).start(session, accepted.branchId, runId, { signal: new AbortController().signal });
  await control.claim();
  await assert.rejects(manager.streamChat({ connectionId: connected.connection.id, conversationId: session, branchId: accepted.branchId,
    modelId: 'model', messages: [message], signal: control.signal, control }, () => {}));
  await control.finish('failed');
  assert.equal(posts, 1);
  assert.deepEqual(diskReceipt(filename, runId).effects.map(effect => effect.state), ['unknown']);
});

test('a selected Stop during an external submission keeps its unknown receipt after a late success', async t => {
  const { db, filename } = await temporaryProfile(t);
  const history = new ConversationStore(db);
  const session = history.create('fixture', 'model').id;
  const { accepted } = accept(history, session, 'late-remote');
  const ledger = new RunLedger(db);
  const control = await ledger.start(session, accepted.branchId, accepted.runId, { signal: new AbortController().signal });
  await control.claim();
  const started = latch();
  const release = latch();
  const acknowledged = latch();
  let submissions = 0;
  const pending = control.effect(externalMarker, async () => {
    submissions++;
    started.resolve();
    await release.promise;
    acknowledged.resolve();
    return 'Late synthetic acknowledgement';
  });
  const rejection = assert.rejects(pending);
  await started.promise;
  await ledger.cancel(session, accepted.branchId, accepted.runId);
  await rejection;
  const stopped = diskReceipt(filename, accepted.runId);
  assert.equal(stopped.state, 'cancelled');
  assert.equal(stopped.effects[0].state, 'unknown');
  release.resolve();
  await acknowledged.promise;
  await nextTurn();
  assert.deepEqual(diskReceipt(filename, accepted.runId), stopped);
  assert.throws(() => history.appendForRun(session, accepted.branchId, accepted.runId,
    { role: 'assistant', content: 'Late synthetic acknowledgement' }));
  assert.equal(submissions, 1);
});

test('an explicit unsupported-tools rejection allows one no-tools inference, with separate effect receipts', async t => {
  const { db, filename } = await temporaryProfile(t);
  const registry = new ToolsRegistry();
  registry.register({ name: 'fixture_echo', description: 'Echo fixture marker', parameters: { type: 'object' },
    handler: async () => assert.fail('Neither provider reply requested a tool') });
  const bodies = [];
  modelWire(t, body => {
    bodies.push(body);
    if (bodies.length === 1) return Response.json({ error: 'Tools are not supported on this model' }, { status: 400 });
    return Response.json({ choices: [{ message: { content: 'One actual answer.' } }],
      usage: { prompt_tokens: 17, completion_tokens: 4 } });
  });
  const manager = new ConnectionManager({ db, registry, authority: () => ({
    allows: name => name === 'fixture_echo', files: () => [], onFileCreated: () => assert.fail(),
  }) });
  const connected = await manager.connect({ name: 'Fixture', url: independent });
  assert.equal(connected.status, 'connected', connected.message);
  const history = new ConversationStore(db);
  const session = history.create(connected.connection.id, 'model').id;
  const { accepted, message } = accept(history, session, 'unsupported-tools');
  const lease = await new RunLedger(db).start(session, accepted.branchId, accepted.runId, { signal: new AbortController().signal });
  await lease.claim();
  const answer = await manager.streamChat({ conversationId: session, connectionId: connected.connection.id,
    modelId: 'model', branchId: accepted.branchId, messages: [message], toolNames: ['fixture_echo'], control: lease }, () => {});
  await lease.finish('completed');
  assert.equal(answer.content, 'One actual answer.');
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0].tools.length);
  assert.equal(bodies[1].tools, undefined);
  const effects = diskReceipt(filename, accepted.runId).effects;
  assert.deepEqual(effects.map(effect => effect.state), ['failed', 'confirmed']);
  assert.equal(new Set(effects.map(effect => effect.key)).size, 2);
  assert.deepEqual([effects[1].inputTokens, effects[1].outputTokens, effects[1].cost], [17, 4, 'unknown']);
});

for (const scenario of [
  { name: 'repeated ID within one batch', rounds: [[['first', 'A'], ['first', 'A']]], markers: [], reject: true },
  { name: 'same ID with new data in a later round', rounds: [[['first', 'A']], [['first', 'B']]], markers: ['A'], reject: true },
  { name: 'distinct IDs in separate rounds', rounds: [[['first', 'A']], [['second', 'B']]], markers: ['A', 'B'], reject: false },
]) {
  test('provider tool identity checks ' + scenario.name, async t => {
    const { db, filename } = await temporaryProfile(t);
    const registry = new ToolsRegistry();
    const markers = [];
    const name = 'fixture_echo';
    registry.register({ name, description: 'Record a harmless marker',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      handler: ({ text }, context) => context.control.effect({ ...externalMarker, key: undefined }, async () => {
        markers.push(text);
        return text;
      }) });
    let posts = 0;
    modelWire(t, () => {
      const calls = scenario.rounds[posts++];
      const message = calls ? { content: '', tool_calls: calls.map(([id, text]) => ({
        id, type: 'function', function: { name, arguments: JSON.stringify({ text }) },
      })) } : { content: 'Finished.' };
      return Response.json({ choices: [{ message }] });
    });
    const manager = new ConnectionManager({ db, registry, authority: () => ({
      allows: candidate => candidate === name, files: () => [], onFileCreated: () => assert.fail(),
    }) });
    const connected = await manager.connect({ name: 'Fixture', url: independent });
    assert.equal(connected.status, 'connected', connected.message);
    const history = new ConversationStore(db);
    const session = history.create(connected.connection.id, 'model').id;
    const { accepted, message } = accept(history, session, 'replayed-tool');
    const lease = await new RunLedger(db).start(session, accepted.branchId, accepted.runId, { signal: new AbortController().signal });
    await lease.claim();
    const work = manager.streamChat({ conversationId: session, connectionId: connected.connection.id,
      modelId: 'model', branchId: accepted.branchId, messages: [message], toolNames: [name], control: lease }, () => {});
    const outcome = await work.then(answer => ({ answer }), error => ({ error }));
    await lease.finish(outcome.error ? 'failed' : 'completed');
    assert.deepEqual(markers, scenario.markers);
    const effects = diskReceipt(filename, accepted.runId).effects.filter(effect => effect.kind === 'connector');
    assert.deepEqual(effects.map(effect => effect.state), scenario.markers.map(() => 'confirmed'));
    if (scenario.reject) assert.ok(outcome.error, 'The duplicate tool identity must be rejected.');
    else assert.equal(outcome.answer.content, 'Finished.');
  });
}

test('expired live authority prevents a delayed nested document from reaching scratch', { timeout: 8000 }, async t => {
  const { db, dir } = await temporaryProfile(t);
  const startRender = latch();
  const finishRender = latch();
  const scratch = new ScratchPad(dir);
  const registry = new ToolsRegistry();
  const parent = 'fixture_prepare_document';
  const signals = [];
  registry.register({ name: parent, description: 'Prepare a local marker document', parameters: { type: 'object' },
    handler: async (_args, context) => {
      signals.push(context.signal);
      return context.invoke('document_assemble', { name: 'late-marker.pdf', text: 'Synthetic marker' });
    } });
  for (const tool of skillTools(scratch, async () => {
    startRender.resolve();
    await finishRender.promise;
    return Buffer.from('Synthetic PDF fixture bytes');
  })) registry.register(tool);
  const posts = [];
  modelWire(t, body => {
    posts.push(body.model);
    return Response.json({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [
      { id: 'one', type: 'function', function: { name: parent, arguments: '{}' } },
    ] } }] });
  });
  let created = 0;
  const manager = new ConnectionManager({ db, registry, authority: () => ({
    allows: name => [parent, 'document_assemble'].includes(name), files: () => [], onFileCreated() { created++; },
  }) });
  const connected = await manager.connect({ name: 'Fixture only', url: independent });
  assert.equal(connected.status, 'connected', connected.message);
  const history = new ConversationStore(db);
  const session = history.create(connected.connection.id, 'model').id;
  const { accepted, message } = accept(history, session, 'late-file');
  const ledger = new RunLedger(db);
  const deadline = Date.now() + 60000;
  const control = await ledger.start(session, accepted.branchId, accepted.runId, {
    signal: new AbortController().signal, deadlineMs: deadline,
  });
  await control.claim();
  const output = manager.streamChat({ connectionId: connected.connection.id, conversationId: session,
    branchId: accepted.branchId, modelId: 'model', control, signal: control.signal,
    messages: [message], toolNames: [parent, 'document_assemble'],
  }, () => {});
  const rejection = assert.rejects(output);
  await startRender.promise;
  assert.ok(signals[0] instanceof AbortSignal);
  // The physical timer has not fired. The live lease must still recheck its deadline before publishing.
  t.mock.method(Date, 'now', () => deadline + 1);
  finishRender.resolve();
  await rejection;
  assert.equal(posts.length, 1);
  assert.equal(created, 0);
  assert.deepEqual(scratch.list(), []);
  assert.throws(() => control.assertLive());
  await control.finish('failed');
});

test('the document worker returns bounded text and terminates when its parent stops', { timeout: 15000 }, async t => {
  const signal = new AbortController().signal;
  const title = 'Worker fixture';
  const file = await documentJob({ kind: 'render', args: { name: 'sample.docx', text: title } }, signal);
  const parse = bytes => ({ kind: 'parse', name: file.name, mime: file.mime, bytes, offset: 0, maxChars: 6 });
  const section = await documentJob(parse(file.bytes.slice(0)), signal);
  assert.equal(section.text, title.slice(0, 6));
  assert.ok(section.total >= title.length);

  const terminate = t.mock.method(Worker.prototype, 'terminate');
  const parent = new AbortController();
  const work = documentJob(parse(file.bytes), parent.signal);
  assert.equal(file.bytes.byteLength, 0, 'The physical worker took ownership of the bytes.');
  parent.abort(Error('Stopped by fixture parent'));
  await assert.rejects(work, /Stopped by fixture parent/);
  assert.equal(terminate.mock.callCount(), 1);
});
